import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { APP_CATALOG, DEPLOYMENT_PRESETS } from '../registry.js';
import { catalogIdForArgoDir, resolveArgoDir } from '../app-aliases.js';
import { findProjectRoot, parseEnablerFile } from '../config.js';
import { listCatalogApps } from '../app-deployer.js';

// Batch H catalog reconciliation: 53 argo/ dirs vs 45 catalog ids,
// a phantom keycloak entry, the seaweedFS case split, and three
// enabler spellings. These tests pin the reconciled state.
describe('catalog reconciliation (Batch H)', () => {
  const root = findProjectRoot();

  it('every argo/ dir maps to exactly one catalog entry', () => {
    const dirs = fs
      .readdirSync(path.join(root, 'argo'), { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
    for (const dir of dirs) {
      const matches = APP_CATALOG.filter(
        (a) => a.id === catalogIdForArgoDir(dir) || a.argoPath === `argo/${dir}`
      );
      assert.equal(matches.length, 1, `argo/${dir} maps to ${matches.length} catalog entries`);
    }
  });

  it('every catalog argoPath exists on disk', () => {
    for (const app of APP_CATALOG) {
      if (!app.argoPath) continue;
      assert.ok(
        fs.existsSync(path.join(root, app.argoPath)),
        `${app.id} argoPath ${app.argoPath} does not exist`
      );
      assert.equal(resolveArgoDir(app.id), path.basename(app.argoPath), `${app.id} alias`);
    }
  });

  it('keycloak phantom is gone from catalog and presets', () => {
    assert.ok(!APP_CATALOG.some((a) => a.id === 'keycloak'));
    for (const preset of DEPLOYMENT_PRESETS) {
      assert.ok(!preset.apps.includes('keycloak'), `${preset.id} still lists keycloak`);
    }
  });

  it('enablers use the single THIS_FOO_ENABLED standard', () => {
    for (const app of APP_CATALOG) {
      assert.match(app.enablerVar, /^THIS_[A-Z0-9_]+_ENABLED$/, app.id);
    }
    const example = fs.readFileSync(path.join(root, 'src', 'example.env.enabler'), 'utf-8');
    for (const app of APP_CATALOG) {
      assert.match(example, new RegExp(`^${app.enablerVar}=`, 'm'), `${app.enablerVar} missing from example.env.enabler`);
    }
    assert.doesNotMatch(example, /^(?!THIS_)[A-Z][A-Z0-9_]*_ENABLED=/m);
  });

  it('legacy bare enablers still parse (mirrored to THIS_ form)', () => {
    const parsed = parseEnablerFile('KEDA_ENABLED=true\nTHIS_BAO_ENABLED=false\n');
    assert.equal(parsed['THIS_KEDA_ENABLED'], true);
    assert.equal(parsed['BAO_ENABLED'], false);
  });

  it('listCatalogApps agrees with the registry on enabler + category', () => {
    for (const meta of listCatalogApps(root)) {
      const def = APP_CATALOG.find(
        (a) => a.id === catalogIdForArgoDir(meta.appId) || a.argoPath === `argo/${meta.appId}`
      );
      if (!def) continue;
      assert.equal(meta.enablerVar, def.enablerVar, meta.appId);
      assert.equal(meta.category, def.category, meta.appId);
    }
  });

  it('seaweedfs alias resolves to the seaweedFS dir (no rename)', () => {
    assert.equal(resolveArgoDir('seaweedfs'), 'seaweedFS');
    assert.equal(catalogIdForArgoDir('seaweedFS'), 'seaweedfs');
    assert.ok(fs.existsSync(path.join(root, 'argo', 'seaweedFS', 'argocd.yaml')));
  });
  it('every argo manifest is a complete Application with CreateNamespace', () => {
    // Wart batch 2026-12-24: 47/52 manifests lacked the
    // apiVersion/kind header (not kubectl-appliable by hand) and
    // 49/52 lacked CreateNamespace=true (hand-apply sync failed on a
    // fresh namespace; kasm lab-proven 2026-12-16). Pin both.
    const dirs = fs
      .readdirSync(path.join(root, 'argo'), { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
    let checked = 0;
    for (const dir of dirs) {
      const manifest = path.join(root, 'argo', dir, 'argocd.yaml');
      if (!fs.existsSync(manifest)) continue;
      const text = fs.readFileSync(manifest, 'utf-8');
      assert.match(text, /^apiVersion: argoproj\.io\/v1alpha1$/m, `argo/${dir} apiVersion`);
      assert.match(text, /^kind: Application$/m, `argo/${dir} kind`);
      assert.match(text, /^- CreateNamespace=true$|^\s+- CreateNamespace=true$/m, `argo/${dir} CreateNamespace`);
      checked += 1;
    }
    assert.ok(checked >= 50, `expected >=50 manifests, checked ${checked}`);
  });
});
