/**
 * Wasm studio tests (Phase 2).
 *
 * The old studio hardcoded runtime info, invented benchmark numbers,
 * and returned `success: true` for a deploy it never applied. These
 * tests pin the replacement contract: runtime classes come from a
 * live `kubectl get runtimeclasses` listing, catalog status comes
 * from live Deployment reads, and deploy verifies the RuntimeClass,
 * verifies the module image is in the local registry, applies via
 * `kubectl apply -f -`, waits on `rollout status`, and re-reads the
 * Deployment before reporting success — or reports failure. No-cluster
 * is ClusterUnavailableError, never a fabricated record. No test
 * asserts on a fabricated value: every number/name asserted here is
 * either a stub input or derived from one.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  deployWasmMicroservice,
  getWasmCatalog,
  inspectWasmRuntimes,
  wasmImageFor,
  WASM_IMAGE_REGISTRY,
  type WasmDeps,
} from '../wasm.js';
import { ClusterUnavailableError } from '../errors.js';
import type { CommandWaitResult } from '../executor.js';
import { parseYaml } from '../yaml.js';

function okResult(stdout = ''): CommandWaitResult {
  return { code: 0, status: 'completed', logs: [], stdout, stderr: '', taskId: 'task_test' };
}

function failResult(stderr: string, code = 1): CommandWaitResult {
  return { code, status: 'failed', logs: [], stdout: '', stderr, taskId: 'task_test' };
}

type RunCall = { command: string; args: string[]; input?: string | Buffer };

/** A recording `run` stub: `handle` decides the canned result per call. */
function stubRun(handle: (call: RunCall) => CommandWaitResult): {
  calls: RunCall[];
  run: NonNullable<WasmDeps['run']>;
} {
  const calls: RunCall[] = [];
  const run: NonNullable<WasmDeps['run']> = async (command, args, options) => {
    const call: RunCall = { command, args, input: options.input };
    calls.push(call);
    return handle(call);
  };
  return { calls, run };
}

const RUNTIMECLASSES_JSON = JSON.stringify({
  items: [
    { metadata: { name: 'wasmtime-spin-v2' } },
    { metadata: { name: 'wasmedge' } },
    { metadata: { name: 'crun-wasm' } },
  ],
});

const DEPLOYMENTS_JSON = JSON.stringify({
  items: [
    { metadata: { name: 'wasm-rust-kv' }, status: { availableReplicas: 1 } },
    { metadata: { name: 'wasm-go-resizer' }, status: { availableReplicas: 0 } },
  ],
});

const DEPLOYMENT_READY_JSON = JSON.stringify({
  metadata: { name: 'wasm-rust-kv' },
  status: { availableReplicas: 1 },
});

/** Deps for a cluster that is up, with RuntimeClasses installed. */
function clusterUp(overrides: Partial<WasmDeps> = {}): WasmDeps {
  return { probeCluster: async () => true, ...overrides };
}

/** Run stub answering the read calls the wasm studio makes. */
function readStub(): { calls: RunCall[]; run: NonNullable<WasmDeps['run']> } {
  return stubRun((call) => {
    if (call.args[0] === 'get' && call.args[1] === 'runtimeclasses') {
      return okResult(RUNTIMECLASSES_JSON);
    }
    if (call.args[0] === 'get' && call.args[1] === 'deployments') {
      return okResult(DEPLOYMENTS_JSON);
    }
    return failResult('unexpected call in read stub');
  });
}

/** Run stub answering every call the success-path deploy makes. */
function deploySuccessStub(): { calls: RunCall[]; run: NonNullable<WasmDeps['run']> } {
  return stubRun((call) => {
    if (call.args[0] === 'get' && call.args[1] === 'runtimeclasses') {
      return okResult(RUNTIMECLASSES_JSON);
    }
    if (call.args[0] === 'apply') {
      return okResult('deployment.apps/wasm-rust-kv created\nservice/wasm-rust-kv created');
    }
    if (call.args[0] === 'rollout' && call.args[1] === 'status') {
      return okResult('deployment "wasm-rust-kv" successfully rolled out');
    }
    if (call.args[0] === 'get' && call.args[1] === 'deployment') {
      return okResult(DEPLOYMENT_READY_JSON);
    }
    return failResult(`unexpected call: ${call.args.join(' ')}`);
  });
}

function parseAllDocuments(manifest: string): Array<Record<string, unknown>> {
  return manifest
    .split('---\n')
    .filter((doc) => doc.trim().length > 0)
    .map((doc) => parseYaml<Record<string, unknown>>(doc));
}

describe('inspectWasmRuntimes', () => {
  it('returns the live RuntimeClass listing and supported:true', async () => {
    const { calls, run } = readStub();
    const info = await inspectWasmRuntimes(clusterUp({ run }));
    assert.deepEqual(info.activeRuntimeClasses, ['wasmtime-spin-v2', 'wasmedge', 'crun-wasm']);
    assert.equal(info.supported, true);
    assert.deepEqual(
      calls.map((c) => [c.command, ...c.args]),
      [['kubectl', 'get', 'runtimeclasses', '-o', 'json']]
    );
  });

  it('returns supported:false with no RuntimeClasses', async () => {
    const { run } = stubRun((call) => {
      if (call.args[1] === 'runtimeclasses') return okResult(JSON.stringify({ items: [] }));
      return failResult('unexpected call');
    });
    const info = await inspectWasmRuntimes(clusterUp({ run }));
    assert.equal(info.supported, false);
    assert.deepEqual(info.activeRuntimeClasses, []);
  });

  it('returns supported:false when the RuntimeClass CRD does not exist', async () => {
    const { run } = stubRun(() =>
      failResult(
        'the server could not find the requested resource (get runtimeclasses.node.k8s.io)',
        1
      )
    );
    const info = await inspectWasmRuntimes(clusterUp({ run }));
    assert.equal(info.supported, false);
    assert.deepEqual(info.activeRuntimeClasses, []);
  });

  it('reports engine version and node shim as unknown, never hardcoded', async () => {
    const { run } = readStub();
    const info = await inspectWasmRuntimes(clusterUp({ run }));
    // RuntimeClass objects carry a handler name, not an engine version,
    // and no shim flag — both stay unknown rather than invented.
    assert.equal(info.engineVersion, '');
    assert.equal(info.nodeShimInstalled, false);
  });

  it('throws ClusterUnavailableError with no cluster and makes no kubectl call', async () => {
    const { calls, run } = readStub();
    await assert.rejects(
      inspectWasmRuntimes({ probeCluster: async () => false, run }),
      ClusterUnavailableError
    );
    assert.equal(calls.length, 0);
  });

  it('maps a kubectl connection failure to ClusterUnavailableError', async () => {
    const { run } = stubRun(() =>
      failResult('The connection to the server 10.0.0.1:6443 was refused')
    );
    await assert.rejects(
      inspectWasmRuntimes(clusterUp({ run })),
      ClusterUnavailableError
    );
  });
});

describe('getWasmCatalog', () => {
  it('derives status from live Deployment reads', async () => {
    const { calls, run } = readStub();
    const catalog = await getWasmCatalog(clusterUp({ run }));
    assert.equal(catalog.length, 3);
    const byId = new Map(catalog.map((s) => [s.id, s]));
    // Available replica present in the stubbed list.
    assert.equal(byId.get('wasm-rust-kv')?.status, 'Deployed');
    // Present with 0 available replicas.
    assert.equal(byId.get('wasm-go-resizer')?.status, 'Idle');
    // No Deployment at all.
    assert.equal(byId.get('wasm-auth-filter')?.status, 'Available');
    assert.deepEqual(
      calls.map((c) => [c.command, ...c.args]),
      [['kubectl', 'get', 'deployments', '-o', 'json', '-A']]
    );
  });

  it('throws ClusterUnavailableError with no cluster', async () => {
    await assert.rejects(
      getWasmCatalog({ probeCluster: async () => false }),
      ClusterUnavailableError
    );
  });
});

describe('deployWasmMicroservice', () => {
  it('returns success:false for an unknown service without probing the cluster', async () => {
    let probes = 0;
    const result = await deployWasmMicroservice('no-such-service', 'default', {
      probeCluster: async () => {
        probes += 1;
        return true;
      },
    });
    assert.equal(result.success, false);
    assert.equal(result.manifest, '');
    assert.match(result.message, /not found/);
    assert.equal(probes, 0);
  });

  it('throws ClusterUnavailableError with no cluster (known service)', async () => {
    await assert.rejects(
      deployWasmMicroservice('wasm-rust-kv', 'default', {
        probeCluster: async () => false,
      }),
      ClusterUnavailableError
    );
  });

  it('refuses when the RuntimeClass is not installed and never applies', async () => {
    const { calls, run } = stubRun((call) => {
      if (call.args[1] === 'runtimeclasses') {
        return okResult(JSON.stringify({ items: [{ metadata: { name: 'wasmedge' } }] }));
      }
      return failResult('must not be called');
    });
    const result = await deployWasmMicroservice(
      'wasm-rust-kv',
      'default',
      clusterUp({ run, imageTagExists: async () => true })
    );
    assert.equal(result.success, false);
    assert.equal(result.manifest, '');
    assert.match(result.message, /RuntimeClass "wasmtime-spin-v2".*not installed/);
    assert.equal(calls.some((c) => c.args[0] === 'apply'), false);
  });

  it('refuses when the module image is not in the local registry and never applies', async () => {
    const { calls, run } = deploySuccessStub();
    const result = await deployWasmMicroservice(
      'wasm-rust-kv',
      'default',
      clusterUp({ run, imageTagExists: async () => false })
    );
    assert.equal(result.success, false);
    assert.equal(result.manifest, '');
    assert.match(result.message, /No resolvable image/);
    assert.match(result.message, /localhost:5001\/wasm\/wasm-rust-kv:v1\.0\.0/);
    assert.equal(calls.some((c) => c.args[0] === 'apply'), false);
  });

  it('applies via stdin, waits on rollout status, and verifies by re-read', async () => {
    const { calls, run } = deploySuccessStub();
    const result = await deployWasmMicroservice(
      'wasm-rust-kv',
      'default',
      clusterUp({ run, imageTagExists: async () => true })
    );
    assert.equal(result.success, true);
    assert.match(result.message, /verified Available/);

    const apply = calls.find((c) => c.args[0] === 'apply');
    assert.ok(apply);
    assert.deepEqual([apply.command, ...apply.args], ['kubectl', 'apply', '-f', '-']);
    assert.equal(typeof apply.input, 'string');
    assert.equal(apply.input, result.manifest);

    const rollout = calls.find((c) => c.args[0] === 'rollout');
    assert.deepEqual(
      [rollout?.command, ...(rollout?.args ?? [])],
      ['kubectl', 'rollout', 'status', 'deployment/wasm-rust-kv', '-n', 'default', '--timeout=120s']
    );

    const reread = calls.filter((c) => c.args[0] === 'get' && c.args[1] === 'deployment');
    assert.equal(reread.length, 1);
    assert.deepEqual([reread[0].command, ...reread[0].args], [
      'kubectl',
      'get',
      'deployment',
      'wasm-rust-kv',
      '-n',
      'default',
      '-o',
      'json',
    ]);
  });

  it('builds the manifest against the real local registry, not localhost:5000', async () => {
    assert.equal(WASM_IMAGE_REGISTRY, 'localhost:5001');
    assert.equal(wasmImageFor('wasm-rust-kv'), 'localhost:5001/wasm/wasm-rust-kv:v1.0.0');
    const { run } = deploySuccessStub();
    const result = await deployWasmMicroservice(
      'wasm-rust-kv',
      'default',
      clusterUp({ run, imageTagExists: async () => true })
    );
    assert.equal(result.success, true);
    const docs = parseAllDocuments(result.manifest);
    assert.equal(docs.length, 2);
    assert.equal(docs[0].kind, 'Deployment');
    assert.equal(docs[1].kind, 'Service');
    const deployment = docs[0];
    const spec = deployment.spec as Record<string, unknown>;
    const template = spec.template as Record<string, unknown>;
    const podSpec = template.spec as Record<string, unknown>;
    assert.equal(podSpec.runtimeClassName, 'wasmtime-spin-v2');
    const containers = podSpec.containers as Array<Record<string, unknown>>;
    assert.equal(containers[0].image, 'localhost:5001/wasm/wasm-rust-kv:v1.0.0');
    assert.equal(result.manifest.includes('localhost:5000'), false);
  });

  it('a newline-bearing namespace cannot inject YAML fields', async () => {
    const evil = 'evil\ninjected-field: pwned';
    const { run } = deploySuccessStub();
    const result = await deployWasmMicroservice(
      'wasm-rust-kv',
      evil,
      clusterUp({ run, imageTagExists: async () => true })
    );
    assert.equal(result.success, true);
    const docs = parseAllDocuments(result.manifest);
    for (const doc of docs) {
      assert.equal('injected-field' in doc, false);
      assert.equal((doc.metadata as Record<string, unknown>).namespace, evil);
    }
  });

  it('throws when kubectl apply fails instead of reporting success', async () => {
    const { run } = stubRun((call) => {
      if (call.args[1] === 'runtimeclasses') return okResult(RUNTIMECLASSES_JSON);
      if (call.args[0] === 'apply') return failResult('error: unable to recognize "STDIN"');
      return failResult('unexpected call');
    });
    await assert.rejects(
      deployWasmMicroservice(
        'wasm-rust-kv',
        'default',
        clusterUp({ run, imageTagExists: async () => true })
      ),
      /kubectl apply wasm wasm-rust-kv failed/
    );
  });

  it('throws when rollout status fails instead of reporting success', async () => {
    const { run } = stubRun((call) => {
      if (call.args[1] === 'runtimeclasses') return okResult(RUNTIMECLASSES_JSON);
      if (call.args[0] === 'apply') return okResult('deployment.apps/wasm-rust-kv created');
      if (call.args[0] === 'rollout') return failResult('error: deployment "wasm-rust-kv" exceeded its progress deadline');
      return failResult('unexpected call');
    });
    await assert.rejects(
      deployWasmMicroservice(
        'wasm-rust-kv',
        'default',
        clusterUp({ run, imageTagExists: async () => true })
      ),
      /kubectl rollout status/
    );
  });

  it('throws when the Deployment never becomes Available after rollout status', async () => {
    const { run } = stubRun((call) => {
      if (call.args[1] === 'runtimeclasses') return okResult(RUNTIMECLASSES_JSON);
      if (call.args[0] === 'apply') return okResult('deployment.apps/wasm-rust-kv created');
      if (call.args[0] === 'rollout') return okResult('deployment "wasm-rust-kv" successfully rolled out');
      if (call.args[0] === 'get' && call.args[1] === 'deployment') {
        return okResult(
          JSON.stringify({
            metadata: { name: 'wasm-rust-kv' },
            status: { availableReplicas: 0 },
          })
        );
      }
      return failResult('unexpected call');
    });
    await assert.rejects(
      deployWasmMicroservice(
        'wasm-rust-kv',
        'default',
        clusterUp({ run, imageTagExists: async () => true })
      ),
      /did not become Available/
    );
  });

  it('maps a kubectl connection failure during apply to ClusterUnavailableError', async () => {
    const { run } = stubRun((call) => {
      if (call.args[1] === 'runtimeclasses') return okResult(RUNTIMECLASSES_JSON);
      if (call.args[0] === 'apply') {
        return failResult('The connection to the server 10.0.0.1:6443 was refused');
      }
      return failResult('unexpected call');
    });
    await assert.rejects(
      deployWasmMicroservice(
        'wasm-rust-kv',
        'default',
        clusterUp({ run, imageTagExists: async () => true })
      ),
      ClusterUnavailableError
    );
  });
});
