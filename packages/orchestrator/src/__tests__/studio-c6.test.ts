import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseYaml } from '../yaml.js';
import { buildStrictMtlsManifest } from '../mesh.js';
import { deployWasmMicroservice, type WasmDeps } from '../wasm.js';
import type { CommandWaitResult } from '../executor.js';

/** Batch C, C6: manifests are built as objects and serialized, so values cannot break out of the YAML structure. */

/**
 * Phase 2: a wasm deploy is a real cluster operation now, so the
 * manifest-shape tests run it against stubbed deps (cluster up,
 * RuntimeClass installed, image in the registry, apply + list poll
 * succeeding) instead of the old no-cluster fabricated success.
 * The stub answers the readiness list with the Deployment Available
 * in the namespace the test deploys to.
 */
function wasmDeployDeps(namespace: string): WasmDeps {
  const ok = (stdout = ''): CommandWaitResult => ({
    code: 0,
    status: 'completed',
    logs: [],
    stdout,
    stderr: '',
    taskId: 'task_test',
  });
  const run: NonNullable<WasmDeps['run']> = async (_command, args) => {
    if (args[0] === 'get' && args[1] === 'runtimeclasses') {
      return ok(
        JSON.stringify({
          items: [{ metadata: { name: 'wasmtime-spin-v2' } }, { metadata: { name: 'wasmedge' } }],
        })
      );
    }
    if (args[0] === 'apply') return ok('deployment.apps/wasm-rust-kv created');
    if (args[0] === 'get' && args[1] === 'deployments') {
      return ok(
        JSON.stringify({
          items: [
            {
              metadata: { name: 'wasm-rust-kv', namespace },
              status: { availableReplicas: 1 },
            },
          ],
        })
      );
    }
    throw new Error(`unexpected kubectl call in wasm stub: ${args.join(' ')}`);
  };
  return { probeCluster: async () => true, run, imageTagExists: async () => true };
}

function parseAllDocuments(manifest: string): Array<Record<string, unknown>> {
  return manifest
    .split('---\n')
    .filter((doc) => doc.trim().length > 0)
    .map((doc) => parseYaml<Record<string, unknown>>(doc));
}

describe('manifests as objects (C6)', () => {
  // The mesh C6 property is pinned on the pure manifest builder:
  // enforceStrictMtls now requires a cluster (it applies the policy
  // and verifies by re-reading it), so the manifest-shape assertions
  // live here while apply/verify behavior is covered in mesh.test.ts.
  it('mesh: strict-mTLS policy parses back with the namespace as a value, not a field', async () => {
    const manifest = buildStrictMtlsManifest('payments');
    const doc = parseYaml<Record<string, unknown>>(manifest);
    assert.equal(doc.kind, 'CiliumClusterwideNetworkPolicy');
    const metadata = doc.metadata as Record<string, unknown>;
    assert.equal(metadata.name, 'strict-mtls-payments');
    const spec = doc.spec as Record<string, unknown>;
    const selector = spec.endpointSelector as Record<string, unknown>;
    const matchLabels = selector.matchLabels as Record<string, unknown>;
    // The dotted key survives the serializer as one quoted key.
    assert.equal(matchLabels['k8s:io.kubernetes.pod.namespace'], 'payments');
  });

  it('mesh: a newline-bearing namespace cannot inject YAML fields', async () => {
    const evil = 'evil\ninjected-field: pwned';
    const manifest = buildStrictMtlsManifest(evil);
    const doc = parseYaml<Record<string, unknown>>(manifest);
    assert.equal('injected-field' in doc, false);
    const spec = doc.spec as Record<string, unknown>;
    const selector = spec.endpointSelector as Record<string, unknown>;
    const matchLabels = selector.matchLabels as Record<string, unknown>;
    assert.equal(matchLabels['k8s:io.kubernetes.pod.namespace'], evil);
  });

  it('wasm: Deployment + Service manifests parse back as two documents', async () => {
    const result = await deployWasmMicroservice('wasm-rust-kv', 'default', wasmDeployDeps('default'));
    assert.equal(result.success, true);
    const docs = parseAllDocuments(result.manifest);
    assert.equal(docs.length, 2);
    assert.equal(docs[0]?.kind, 'Deployment');
    assert.equal(docs[1]?.kind, 'Service');
    const deployment = docs[0];
    const spec = deployment.spec as Record<string, unknown>;
    const template = spec.template as Record<string, unknown>;
    const podSpec = template.spec as Record<string, unknown>;
    assert.equal(podSpec.runtimeClassName, 'wasmtime-spin-v2');
    const containers = podSpec.containers as Array<Record<string, unknown>>;
    assert.equal(containers[0]?.image, 'localhost:5001/wasm/wasm-rust-kv:v1.0.0');
  });

  it('wasm: a newline-bearing namespace cannot inject YAML fields', async () => {
    const evil = 'evil\ninjected-field: pwned';
    const result = await deployWasmMicroservice('wasm-rust-kv', evil, wasmDeployDeps(evil));
    const docs = parseAllDocuments(result.manifest);
    for (const doc of docs) {
      assert.equal('injected-field' in doc, false);
      assert.equal((doc.metadata as Record<string, unknown>).namespace, evil);
    }
  });
});
