/**
 * wasm-hello example module tests (wasm follow-up).
 *
 * PR #163 left "no example module" as the remaining step: the
 * studio's deploy path refused every catalog service because no
 * module image existed in the local registry. `wasm/hello/` is the
 * first real module source for that path. These tests pin the
 * wiring between the module on disk and the studio contract in
 * `wasm.ts` — without a cluster, without building the module:
 *
 * - the module source exists and is the stock Spin 2.7.0
 *   `http-rust` template shape (manifest version 2, wasip1 build
 *   — the template's `wasm32-wasi` target no longer ships in
 *   current Rust toolchains), with the SDK pinned exactly;
 * - the build script pins the Spin CLI release + sha256 per arch,
 *   pushes with `--insecure` (the kind registry is plain HTTP),
 *   and targets exactly the image the studio looks up;
 * - the catalog entry for `wasm-hello` matches the module (id,
 *   language, RuntimeClass, port), and the studio's deploy path
 *   succeeds for it end to end against stubbed cluster/registry
 *   state — the same stubs `wasm.test.ts` uses for wasm-rust-kv.
 *
 * Deliberately NOT asserted here: the pod manifest's
 * `command: ["/wasm-hello.wasm"]`. For a `spin registry push`
 * image that value is inert, not load-bearing — the shim loads
 * the module from the image's OCI wasm layer whenever wasm layers
 * are present (runwasi `containerd-shim-wasm` `entrypoint()`; the
 * shim's own example uses `command: ["/"]`). Pinning the command
 * value as a correctness property would enshrine a misunderstanding.
 * Whether the studio should say `["/"]` instead is a follow-up
 * decision; see wasm/hello/spin.toml.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  deployWasmMicroservice,
  getWasmCatalog,
  wasmImageFor,
  WASM_IMAGE_REGISTRY,
  type WasmDeps,
} from '../wasm.js';
import type { CommandWaitResult } from '../executor.js';
import { parseYaml } from '../yaml.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..', '..', '..', '..');
const helloDir = path.join(repoRoot, 'wasm', 'hello');

function read(rel: string): string {
  return fs.readFileSync(path.join(helloDir, rel), 'utf-8');
}

function okResult(stdout = ''): CommandWaitResult {
  return { code: 0, status: 'completed', logs: [], stdout, stderr: '', taskId: 'task_test' };
}

function failResult(stderr: string, code = 1): CommandWaitResult {
  return { code, status: 'failed', logs: [], stdout: '', stderr, taskId: 'task_test' };
}

type RunCall = { command: string; args: string[]; input?: string | Buffer };

const RUNTIMECLASSES_JSON = JSON.stringify({
  items: [{ metadata: { name: 'wasmtime-spin-v2' } }],
});

/** The stubbed cluster already runs wasm-hello (Available), so the
 * deploy poll sees it on the first list — the same shape
 * `wasm.test.ts` uses for wasm-rust-kv. */
const DEPLOYMENTS_JSON = JSON.stringify({
  items: [
    { metadata: { name: 'wasm-hello', namespace: 'default' }, status: { availableReplicas: 1 } },
  ],
});

function clusterUp(overrides: Partial<WasmDeps> = {}): WasmDeps {
  return { probeCluster: async () => true, ...overrides };
}

/** Run stub for the catalog read: no Deployment for wasm-hello. */
function catalogStub(): { run: NonNullable<WasmDeps['run']> } {
  return {
    run: async (_command, args) => {
      if (args[0] === 'get' && args[1] === 'runtimeclasses') {
        return okResult(RUNTIMECLASSES_JSON);
      }
      if (args[0] === 'get' && args[1] === 'deployments') {
        return okResult(JSON.stringify({ items: [] }));
      }
      return failResult(`unexpected call: ${args.join(' ')}`);
    },
  };
}

function deploySuccessStub(): { calls: RunCall[]; run: NonNullable<WasmDeps['run']> } {
  const calls: RunCall[] = [];
  const run: NonNullable<WasmDeps['run']> = async (command, args, options) => {
    calls.push({ command, args, input: options.input });
    if (args[0] === 'get' && args[1] === 'runtimeclasses') {
      return okResult(RUNTIMECLASSES_JSON);
    }
    if (args[0] === 'apply') {
      return okResult('deployment.apps/wasm-hello created\nservice/wasm-hello created');
    }
    if (args[0] === 'get' && args[1] === 'deployments') {
      return okResult(DEPLOYMENTS_JSON);
    }
    return failResult(`unexpected call: ${args.join(' ')}`);
  };
  return { calls, run };
}

function parseAllDocuments(manifest: string): Array<Record<string, unknown>> {
  return manifest
    .split('---\n')
    .filter((doc) => doc.trim().length > 0)
    .map((doc) => parseYaml<Record<string, unknown>>(doc));
}

describe('wasm-hello module source', () => {
  it('is a Spin 2.7.0 http-rust app targeting wasm32-wasip1', () => {
    const spinToml = read('spin.toml');
    assert.match(spinToml, /^spin_manifest_version = 2$/m);
    assert.match(spinToml, /^\[application\]$/m);
    assert.match(spinToml, /^name = "wasm-hello"$/m);
    assert.match(spinToml, /^\[\[trigger\.http\]\]$/m);
    assert.match(spinToml, /^route = "\/\.\.\."$/m);
    assert.match(spinToml, /^component = "wasm-hello"$/m);
    assert.match(spinToml, /^\[component\.wasm-hello\]$/m);
    // The 2.7.0 template builds for wasm32-wasi; current Rust
    // toolchains no longer ship that target (renamed to
    // wasm32-wasip1 in Rust 1.84). The source path and the build
    // command must agree on wasip1.
    assert.match(
      spinToml,
      /^source = "target\/wasm32-wasip1\/release\/wasm_hello\.wasm"$/m
    );
    assert.match(
      spinToml,
      /^command = "cargo build --target wasm32-wasip1 --release"$/m
    );
    // The header comment mentions the old target name; the build
    // config itself must not use it anywhere. (Note the trailing
    // space: `--target wasm32-wasip1` contains `--target wasm32-wasi`
    // as a prefix, so only a space- or quote-terminated match proves
    // the old target is gone.)
    assert.equal(spinToml.includes('target/wasm32-wasi/'), false);
    assert.equal(spinToml.includes('--target wasm32-wasi '), false);

    const cargoToml = read('Cargo.toml');
    assert.match(cargoToml, /^name = "wasm-hello"$/m);
    assert.match(cargoToml, /^crate-type = \["cdylib"\]$/m);
    // Exact pin: Dependabot bumped spin-sdk 3.0.1 -> 3.1.1
    // (PR #176; spin-sdk 3.x is the SDK line for Spin CLI 2.x,
    // majors are decoupled upstream). Pinned exactly, not a
    // caret range.
    assert.match(cargoToml, /^spin-sdk = "=3\.1\.1"$/m);

    const libRs = read('src/lib.rs');
    assert.match(libRs, /#\[http_component\]/);
    assert.match(libRs, /fn handle_wasm_hello/);
    assert.match(libRs, /Hello from wasm-hello/);
  });

  it('build script pins the Spin CLI release + checksums and the studio image', () => {
    const buildSh = read('build.sh');
    assert.match(buildSh, /^SPIN_VERSION="2\.7\.0"$/m);
    // Hashes from the release's own checksums-v2.7.0.txt, both
    // cross-checked by downloading the tarballs.
    assert.match(
      buildSh,
      /^SPIN_SHA256_AMD64="9d49b1adebd042ed8e02e354390ee07bf52fedbf0d517f0411bbb16a6c609e90"$/m
    );
    assert.match(
      buildSh,
      /^SPIN_SHA256_ARM64="30a56088611b7a81b5cd0bb020c014a98897e3a35f0b10873123e2125a9d9742"$/m
    );
    assert.match(buildSh, /sha256sum -c/);
    assert.match(buildSh, /^IMAGE="localhost:5001\/wasm\/wasm-hello:v1\.0\.0"$/m);
    // The kind registry is plain HTTP: Spin's --insecure selects
    // the HTTP protocol (2.7.0 crates/oci/src/client.rs).
    assert.match(buildSh, /spin registry push --insecure "\$\{IMAGE\}"/);
    // After pushing, verify the tag on the same endpoint the
    // studio queries before deploying.
    assert.match(buildSh, /v2\/wasm\/\$\{MODULE_ID\}\/tags\/list/);
    assert.ok(
      (fs.statSync(path.join(helloDir, 'build.sh')).mode & 0o111) !== 0,
      'build.sh must be executable'
    );

    const readme = read('README.md');
    assert.match(readme, /localhost:5001\/wasm\/wasm-hello:v1\.0\.0/);
  });
});

describe('wasm-hello catalog entry and deploy path', () => {
  it('is in the catalog with the studio runtime class, port, and image', async () => {
    assert.equal(WASM_IMAGE_REGISTRY, 'localhost:5001');
    assert.equal(wasmImageFor('wasm-hello'), 'localhost:5001/wasm/wasm-hello:v1.0.0');
    const { run } = catalogStub();
    const catalog = await getWasmCatalog(clusterUp({ run }));
    const hello = catalog.find((s) => s.id === 'wasm-hello');
    assert.ok(hello, 'wasm-hello must be in the catalog');
    assert.equal(hello.language, 'Rust');
    assert.equal(hello.runtimeClass, 'wasmtime-spin-v2');
    assert.deepEqual(hello.ports, [8083]);
    assert.match(hello.sampleRequest, /localhost:8083/);
    // No Deployment in the stubbed cluster: Available, not Deployed.
    assert.equal(hello.status, 'Available');
  });

  it('deploys through the studio path once the image is in the registry', async () => {
    const { calls, run } = deploySuccessStub();
    const result = await deployWasmMicroservice(
      'wasm-hello',
      'default',
      clusterUp({ run, imageTagExists: async () => true })
    );
    assert.equal(result.success, true);
    assert.match(result.message, /verified Available/);
    assert.equal(result.manifest.includes('localhost:5000'), false);

    const apply = calls.find((c) => c.args[0] === 'apply');
    assert.ok(apply);
    assert.deepEqual([apply.command, ...apply.args], ['kubectl', 'apply', '-f', '-']);
    assert.equal(apply.input, result.manifest);

    const docs = parseAllDocuments(result.manifest);
    assert.equal(docs.length, 2);
    assert.equal(docs[0]?.kind, 'Deployment');
    assert.equal(docs[1]?.kind, 'Service');
    const spec = docs[0].spec as Record<string, unknown>;
    const template = spec.template as Record<string, unknown>;
    const podSpec = template.spec as Record<string, unknown>;
    assert.equal(podSpec.runtimeClassName, 'wasmtime-spin-v2');
    const containers = podSpec.containers as Array<Record<string, unknown>>;
    assert.equal(containers.length, 1);
    assert.equal(containers[0]?.image, 'localhost:5001/wasm/wasm-hello:v1.0.0');
    const ports = containers[0].ports as Array<Record<string, unknown>>;
    assert.equal(ports[0]?.containerPort, 8083);
    const serviceSpec = docs[1].spec as Record<string, unknown>;
    const servicePorts = serviceSpec.ports as Array<Record<string, unknown>>;
    assert.equal(servicePorts[0]?.port, 8083);
  });

  it('still refuses when the module image is not in the registry', async () => {
    const { calls, run } = deploySuccessStub();
    const result = await deployWasmMicroservice(
      'wasm-hello',
      'default',
      clusterUp({ run, imageTagExists: async () => false })
    );
    assert.equal(result.success, false);
    assert.equal(result.manifest, '');
    assert.match(result.message, /No resolvable image/);
    assert.match(result.message, /localhost:5001\/wasm\/wasm-hello:v1\.0\.0/);
    assert.equal(calls.some((c) => c.args[0] === 'apply'), false);
  });
});
