/**
 * WasmEdge runtime install (wasm follow-up): the wasm studio's
 * catalog deploys wasm-auth-filter against RuntimeClass `wasmedge`,
 * which only exists once the wasmedge-v1 Shim is installed. These
 * are static contract tests — there is no cluster in this sandbox —
 * pinning the install to the live-verified release and tying the
 * vendored Shim to the name the studio expects:
 *
 * - runwasi containerd-shim-wasmedge v0.6.1 (latest release,
 *   verified 2026-12-06: published 2026-06-12; both artifact
 *   sha256s verified locally against the downloaded tarballs)
 * - Shim CR named `wasmedge-v1` (the binary the runwasi tarball
 *   contains — the RCM downloader copies
 *   `/tmp/containerd-shim-<shim-name>` out of the tarball, so any
 *   other Shim name fails the install), RuntimeClass `wasmedge`
 *   (the studio name) with handler `wasmedge-v1` (the containerd
 *   runtime name RCM registers for containerd-shim-wasmedge-v1)
 * - no separate ArgoCD app: runtime-class-manager is the shared
 *   install — its chart + init dir carry both Shims
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

import { APP_CATALOG } from '../registry.js';
import {
  deployWasmMicroservice,
  getWasmCatalog,
  WASM_IMAGE_REGISTRY,
  type WasmDeps,
} from '../wasm.js';
import type { CommandWaitResult } from '../executor.js';
import { parseYaml, parseYamlDocuments } from '../yaml.js';
import { must } from './helpers.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..', '..', '..', '..');

type YamlDoc = Record<string, unknown>;

function readDoc(rel: string): YamlDoc {
  return parseYaml<YamlDoc>(fs.readFileSync(path.join(repoRoot, rel), 'utf-8'));
}

function obj(v: unknown): YamlDoc {
  return (v ?? {}) as YamlDoc;
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

function okResult(stdout = ''): CommandWaitResult {
  return { code: 0, status: 'completed', logs: [], stdout, stderr: '', taskId: 'task_test' };
}

type RunCall = { command: string; args: string[]; input?: string | Buffer };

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

describe('WasmEdge runtime install (wasm follow-up)', () => {
  it('registers wasmedge in the catalog, depending on runtime-class-manager, with no second chart', () => {
    const wasmedge = APP_CATALOG.find((a) => a.id === 'wasmedge');
    assert.ok(wasmedge, 'wasmedge must be in APP_CATALOG');
    assert.equal(wasmedge.enablerVar, 'THIS_WASMEDGE_ENABLED');
    assert.equal(wasmedge.initPath, 'init/runtime-class-manager');
    // No argoPath on purpose: runtime-class-manager is the shared
    // install — its chart + init dir carry both Shims, so a second
    // ArgoCD app for the same chart would fight over the same
    // resources.
    assert.equal(wasmedge.argoPath, undefined);
    assert.deepEqual(wasmedge.dependencies, ['runtime-class-manager']);
    assert.ok(
      fs.existsSync(path.join(repoRoot, wasmedge.initPath, 'wasmedge-v1-shim.yaml')),
      'wasmedge Shim CR must exist in the shared init dir'
    );
    assert.ok(
      fs.existsSync(path.join(repoRoot, 'src/wasmedge.sh')),
      'wasmedge installer script must exist'
    );

    const rcm = APP_CATALOG.find((a) => a.id === 'runtime-class-manager');
    assert.ok(rcm, 'runtime-class-manager must still be in APP_CATALOG');
    assert.equal(rcm.argoPath, 'argo/runtime-class-manager');
  });

  it('vendors the v0.6.1 Shim that creates RuntimeClass wasmedge (handler wasmedge-v1)', () => {
    const docs = parseYamlDocuments<YamlDoc>(
      fs.readFileSync(
        path.join(repoRoot, 'init/runtime-class-manager/wasmedge-v1-shim.yaml'),
        'utf-8'
      )
    );
    assert.equal(docs.length, 1, 'Shim file must hold exactly one document');
    const doc = docs[0] as YamlDoc;
    assert.equal(doc.kind, 'Shim');
    // The Shim name is NOT the RuntimeClass name: the RCM downloader
    // copies /tmp/containerd-shim-<shim-name> out of the tarball,
    // and the runwasi tarball contains containerd-shim-wasmedge-v1.
    assert.equal(str(obj(doc.metadata).name), 'wasmedge-v1');
    const spec = obj(doc.spec);
    assert.equal(str(obj(spec.nodeSelector).wasmedge), 'true');
    const runtimeClass = obj(spec.runtimeClass);
    assert.equal(str(runtimeClass.name), 'wasmedge');
    assert.equal(str(runtimeClass.handler), 'wasmedge-v1');
    // runwasi's default cgroup driver is cgroupfs; k3s runs
    // containerd with the systemd driver — same option as spin-v2.
    assert.equal(str(obj(spec.containerdRuntimeOptions).SystemdCgroup), 'true');
    assert.equal(str(obj(spec.rolloutStrategy).type), 'recreate');
    const platforms = spec.fetchStrategy as { platforms?: Array<YamlDoc> } | undefined;
    const list = obj(platforms).platforms as Array<YamlDoc> | undefined;
    assert.ok(Array.isArray(list) && list.length === 2, 'Shim must pin one artifact per arch');
    const byArch = new Map(list.map((p) => [str(p.arch), p]));
    const x86 = byArch.get('x86_64');
    const arm = byArch.get('aarch64');
    assert.ok(x86, 'Shim must pin the x86_64 artifact');
    assert.ok(arm, 'Shim must pin the aarch64 artifact');
    for (const platform of [x86, arm]) {
      assert.match(
        str(platform.location),
        /containerd\/runwasi\/releases\/download\/containerd-shim-wasmedge%2Fv0\.6\.1\/containerd-shim-wasmedge-(x86_64|aarch64)-linux-musl\.tar\.gz/,
        'shim artifact must be the runwasi v0.6.1 release'
      );
    }
    // Both pins verified locally 2026-12-06 against the release's
    // SHA256SUMS and the downloaded tarballs.
    assert.equal(
      str(x86.sha256),
      '99f7f56c64a0524ea1ec3922cd095b108825a513d0212db75a5dfb08ba196cce'
    );
    assert.equal(
      str(arm.sha256),
      '4a0fbd8323d401ec9ff30e3d666c6b83d278070a9c26490f616b23a97f1bc546'
    );
  });

  it('the studio catalog deploys wasm-auth-filter against the RuntimeClass the Shim creates', async () => {
    const { run } = stubRun((call) => {
      if (call.args[0] === 'get' && call.args[1] === 'deployments') {
        return okResult(JSON.stringify({ items: [] }));
      }
      throw new Error(`unexpected call: ${call.args.join(' ')}`);
    });
    const catalog = await getWasmCatalog({
      probeCluster: async () => true,
      run,
    });
    const authFilter = catalog.find((s) => s.id === 'wasm-auth-filter');
    assert.ok(authFilter, 'wasm-auth-filter must be in the catalog');
    assert.equal(authFilter.runtimeClass, 'wasmedge');
    // …and that is exactly the RuntimeClass name the Shim creates.
    const shim = readDoc('init/runtime-class-manager/wasmedge-v1-shim.yaml');
    assert.equal(
      str(obj(obj(shim.spec).runtimeClass).name),
      authFilter.runtimeClass,
      'Shim runtimeClass.name must be the name the studio deploys against'
    );
  });

  it('deploys wasm-auth-filter once only RuntimeClass wasmedge is installed', async () => {
    const { calls, run } = stubRun((call) => {
      if (call.args[0] === 'get' && call.args[1] === 'runtimeclasses') {
        return okResult(JSON.stringify({ items: [{ metadata: { name: 'wasmedge' } }] }));
      }
      if (call.args[0] === 'apply') {
        return okResult('deployment.apps/wasm-auth-filter created\nservice/wasm-auth-filter created');
      }
      if (call.args[0] === 'get' && call.args[1] === 'deployments') {
        return okResult(
          JSON.stringify({
            items: [
              {
                metadata: { name: 'wasm-auth-filter', namespace: 'default' },
                status: { availableReplicas: 1 },
              },
            ],
          })
        );
      }
      throw new Error(`unexpected call: ${call.args.join(' ')}`);
    });
    const result = await deployWasmMicroservice('wasm-auth-filter', 'default', {
      probeCluster: async () => true,
      run,
      imageTagExists: async () => true,
    });
    assert.equal(result.success, true);
    assert.match(result.message, /verified Available/);
    const apply = calls.find((c) => c.args[0] === 'apply');
    assert.ok(apply, 'deploy must apply a manifest');
    assert.equal(typeof apply.input, 'string');
    const docs = (apply.input as string)
      .split('---\n')
      .filter((d) => d.trim().length > 0)
      .map((d) => parseYaml<YamlDoc>(d));
    const deployment = docs.find((d) => d.kind === 'Deployment');
    assert.ok(deployment, 'manifest must contain a Deployment');
    const podSpec = obj(obj(obj(obj(deployment.spec).template).spec));
    assert.equal(str(podSpec.runtimeClassName), 'wasmedge');
    const containers = podSpec.containers as Array<YamlDoc>;
    assert.equal(containers.length, 1);
    assert.equal(
      str(must(containers[0]).image),
      `${WASM_IMAGE_REGISTRY}/wasm/wasm-auth-filter:v1.0.0`
    );
    // The manifest command is the spin runtime entrypoint `/` — the module
    // ships in the image's OCI wasm layer, so `/${id}.wasm` was inert.
    assert.deepEqual(containers[0]?.command, ['/']);
  });

  it('installer scripts apply the Shim and label nodes wasmedge=true', () => {
    const wasmedgeSh = fs.readFileSync(path.join(repoRoot, 'src/wasmedge.sh'), 'utf-8');
    assert.ok(
      wasmedgeSh.includes('kubectl apply -f "${this_cwd}/init/runtime-class-manager/wasmedge-v1-shim.yaml"'),
      'wasmedge.sh must apply the wasmedge-v1 Shim CR'
    );
    assert.ok(
      wasmedgeSh.includes('kubectl label node --all wasmedge=true'),
      'wasmedge.sh must label nodes wasmedge=true (the Shim nodeSelector)'
    );
    // runtime-class-manager.sh applies the whole init dir (both
    // Shims) and must label for both nodeSelectors.
    const rcmSh = fs.readFileSync(
      path.join(repoRoot, 'src/runtime-class-manager.sh'),
      'utf-8'
    );
    assert.ok(
      rcmSh.includes('kubectl label node --all spin=true'),
      'runtime-class-manager.sh must still label nodes spin=true'
    );
    assert.ok(
      rcmSh.includes('kubectl label node --all wasmedge=true'),
      'runtime-class-manager.sh must label nodes wasmedge=true (it applies the wasmedge Shim too)'
    );
    assert.ok(
      rcmSh.indexOf('initializer') < rcmSh.indexOf('kubectl label node --all wasmedge=true'),
      'runtime-class-manager.sh must apply init manifests before labelling'
    );
  });

  it('enables the wasmedge runtime in example.env.enabler', () => {
    const enabler = fs.readFileSync(path.join(repoRoot, 'src/example.env.enabler'), 'utf-8');
    assert.match(enabler, /^THIS_WASMEDGE_ENABLED=true$/m);
  });
});
