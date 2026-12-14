/**
 * SpinKube runtime install (wasm follow-up): the wasm studio deploys
 * against RuntimeClass `wasmtime-spin-v2`, which only exists once
 * SpinKube is installed. These are static contract tests — there is
 * no cluster in this sandbox — pinning the install to the
 * live-verified releases and tying the vendored manifests to the
 * name the studio expects:
 *
 * - spin-operator chart 0.6.1 (latest release, verified 2026-12-05)
 * - runtime-class-manager chart 0.2.0 (latest release, same date)
 * - containerd-shim-spin v0.28.0 in the vendored Shim CR (same date)
 * - RuntimeClass `wasmtime-spin-v2`, created by the Shim CR with
 *   handler `spin-v2` — the release's runtime-class.yaml (handler
 *   `spin`) is deliberately NOT vendored: applying it would
 *   overwrite the RuntimeClass runtime-class-manager owns with a
 *   handler nothing on an RCM-managed node serves.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

import { APP_CATALOG } from '../registry.js';
import { parseYaml, parseYamlDocuments } from '../yaml.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..', '..', '..', '..');

type YamlDoc = Record<string, unknown>;

function readDoc(rel: string): YamlDoc {
  return parseYaml<YamlDoc>(fs.readFileSync(path.join(repoRoot, rel), 'utf-8'));
}

function readDocs(rel: string): YamlDoc[] {
  return parseYamlDocuments<YamlDoc>(fs.readFileSync(path.join(repoRoot, rel), 'utf-8'));
}

function obj(v: unknown): YamlDoc {
  return (v ?? {}) as YamlDoc;
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

describe('SpinKube runtime install (wasm follow-up)', () => {
  it('registers spin-operator and runtime-class-manager in the catalog', () => {
    const spin = APP_CATALOG.find((a) => a.id === 'spin-operator');
    assert.ok(spin, 'spin-operator must be in APP_CATALOG');
    assert.equal(spin.enablerVar, 'THIS_SPIN_OPERATOR_ENABLED');
    assert.equal(spin.argoPath, 'argo/spin-operator');
    assert.equal(spin.initPath, 'init/spin-operator');
    assert.deepEqual(spin.dependencies, ['certmanager', 'runtime-class-manager']);
    assert.ok(
      fs.existsSync(path.join(repoRoot, spin.argoPath, 'argocd.yaml')),
      'spin-operator argo manifest must exist'
    );
    assert.ok(
      fs.existsSync(path.join(repoRoot, spin.initPath)),
      'spin-operator init dir must exist'
    );

    const rcm = APP_CATALOG.find((a) => a.id === 'runtime-class-manager');
    assert.ok(rcm, 'runtime-class-manager must be in APP_CATALOG');
    assert.equal(rcm.enablerVar, 'THIS_RUNTIME_CLASS_MANAGER_ENABLED');
    assert.equal(rcm.argoPath, 'argo/runtime-class-manager');
    assert.equal(rcm.initPath, 'init/runtime-class-manager');
    assert.ok(
      fs.existsSync(path.join(repoRoot, rcm.argoPath, 'argocd.yaml')),
      'runtime-class-manager argo manifest must exist'
    );
    assert.ok(
      fs.existsSync(path.join(repoRoot, rcm.initPath)),
      'runtime-class-manager init dir must exist'
    );
  });

  it('pins the spin-operator chart to the live-verified 0.6.1 OCI release', () => {
    const doc = readDoc('argo/spin-operator/argocd.yaml');
    const source = obj(obj(doc.spec).source);
    assert.equal(source.repoURL, 'oci://ghcr.io/spinframework/charts/spin-operator');
    assert.equal(source.chart, 'spin-operator');
    assert.equal(source.targetRevision, '0.6.1');
    assert.match(str(obj(doc.metadata).name), /\$\{THIS_NAMESPACE\}/);
  });

  it('pins the runtime-class-manager chart to the live-verified 0.2.0 OCI release with CRDs on', () => {
    const doc = readDoc('argo/runtime-class-manager/argocd.yaml');
    const source = obj(obj(doc.spec).source);
    assert.equal(source.repoURL, 'oci://ghcr.io/spinframework/charts/runtime-class-manager');
    assert.equal(source.chart, 'runtime-class-manager');
    assert.equal(source.targetRevision, '0.2.0');
    // The chart bundles the Shim CRD; it must install with the chart,
    // before the Shim CR in init/ is applied.
    assert.equal(obj(source.helm).skipCrds, false);
  });

  it('vendors the v0.6.1 SpinApp/SpinAppExecutor CRDs', () => {
    const docs = readDocs('init/spin-operator/spin-operator.crds.yaml');
    const crds = docs.filter((d) => d.kind === 'CustomResourceDefinition');
    assert.equal(crds.length, 2);
    const names = crds.map((d) => str(obj(d.metadata).name)).sort();
    assert.deepEqual(names, [
      'spinappexecutors.core.spinkube.dev',
      'spinapps.core.spinkube.dev',
    ]);
  });

  it('vendors the containerd-shim-spin executor against wasmtime-spin-v2', () => {
    const doc = readDoc('init/spin-operator/spin-shim-executor.yaml');
    assert.equal(doc.kind, 'SpinAppExecutor');
    assert.equal(str(obj(doc.metadata).name), 'containerd-shim-spin');
    const deploymentConfig = obj(obj(doc.spec).deploymentConfig);
    assert.equal(str(deploymentConfig.runtimeClassName), 'wasmtime-spin-v2');
  });

  it('vendors the v0.28.0 Shim that creates RuntimeClass wasmtime-spin-v2 (handler spin-v2)', () => {
    const doc = readDoc('init/runtime-class-manager/spin-v2-shim.yaml');
    assert.equal(doc.kind, 'Shim');
    assert.equal(str(obj(doc.metadata).name), 'spin-v2');
    const spec = obj(doc.spec);
    assert.equal(str(obj(spec.nodeSelector).spin), 'true');
    const runtimeClass = obj(spec.runtimeClass);
    assert.equal(str(runtimeClass.name), 'wasmtime-spin-v2');
    assert.equal(str(runtimeClass.handler), 'spin-v2');
    const platforms = spec.fetchStrategy as { platforms?: Array<YamlDoc> } | undefined;
    const list = obj(platforms).platforms as Array<YamlDoc> | undefined;
    assert.ok(Array.isArray(list) && list.length > 0, 'Shim must pin shim artifacts per arch');
    for (const platform of list) {
      assert.match(
        str(platform.location),
        /containerd-shim-spin\/releases\/download\/v0\.28\.0\//,
        'shim artifact must be the v0.28.0 release'
      );
      assert.match(str(platform.sha256), /^[0-9a-f]{64}$/, 'shim artifact must be sha256-pinned');
    }
  });

  it('vendors no RuntimeClass object: runtime-class-manager owns wasmtime-spin-v2', () => {
    // The release's spin-operator.runtime-class.yaml (handler `spin`)
    // is deliberately NOT vendored: applying it would overwrite the
    // RuntimeClass the Shim CR creates (handler `spin-v2`) with a
    // handler nothing on an RCM-managed node serves.
    for (const dir of ['init/spin-operator', 'init/runtime-class-manager']) {
      for (const entry of fs.readdirSync(path.join(repoRoot, dir))) {
        const docs = readDocs(path.join(dir, entry));
        for (const doc of docs) {
          assert.notEqual(
            doc.kind,
            'RuntimeClass',
            `${dir}/${entry} must not define a RuntimeClass`
          );
        }
      }
    }
  });

  it('installer scripts exist and apply init manifests in the right order', () => {
    const spinSh = fs.readFileSync(path.join(repoRoot, 'src/spin-operator.sh'), 'utf-8');
    // CRDs + executor first: the chart bundles no CRDs, and the
    // executor CR needs its CRD to exist before it is applied.
    assert.ok(
      spinSh.indexOf('initializer') < spinSh.indexOf('argoRunner'),
      'spin-operator.sh must run initializer before argoRunner'
    );
    const rcmSh = fs.readFileSync(
      path.join(repoRoot, 'src/runtime-class-manager.sh'),
      'utf-8'
    );
    assert.ok(
      rcmSh.includes('kubectl label node --all spin=true'),
      'runtime-class-manager.sh must label nodes spin=true (the Shim nodeSelector)'
    );
  });
});
