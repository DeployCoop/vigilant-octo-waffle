import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { listCatalogApps, renderAppManifest } from '../app-deployer.js';
import { renderInitializerManifests } from '../initializer.js';
import { APP_CATALOG } from '../registry.js';
import { findProjectRoot } from '../config.js';
import { parseYaml } from '../yaml.js';

function asRecord(value: unknown): Record<string, unknown> {
  assert.equal(typeof value, 'object');
  assert.ok(value !== null);
  return value as Record<string, unknown>;
}

describe('WiFiKeep catalog app', () => {
  const projectRoot = findProjectRoot();

  it('registers wifikeep in APP_CATALOG and listCatalogApps', () => {
    const def = APP_CATALOG.find((a) => a.id === 'wifikeep');
    assert.ok(def, 'wifikeep must be in APP_CATALOG');
    assert.strictEqual(def.enablerVar, 'THIS_WIFIKEEP_ENABLED');
    assert.strictEqual(def.argoPath, 'argo/wifikeep');
    assert.strictEqual(def.initPath, 'init/pre-wifikeep');

    const apps = listCatalogApps(projectRoot);
    const entry = apps.find((a) => a.appId === 'wifikeep');
    assert.ok(entry, 'Should find wifikeep in listCatalogApps');
    assert.strictEqual(entry.hasArgoManifest, true);
    assert.strictEqual(entry.hasInit, true);
  });

  it('renders argo/wifikeep/argocd.yaml cleanly with zero CHANGE_ME or unresolved vars', () => {
    const rendered = renderAppManifest(projectRoot, 'wifikeep', {
      THIS_NAMESPACE: 'wifikeep',
      THIS_WIFIKEEP_HOST: 'app',
      THIS_DOMAIN: 'wifikeep.com',
      THIS_WIFIKEEP_IMAGE_TAG: '0.1.0',
      THIS_WIFIKEEP_SUPABASE_URL: 'https://db.wifikeep.internal',
      THIS_WIFIKEEP_FREEIPA_URL: 'https://ipa.wifikeep.internal',
      THIS_WIFIKEEP_FREEIPA_LDAP_URL: 'ldaps://ipa.wifikeep.internal:636',
      THIS_WIFIKEEP_FREEIPA_BASE_DN: 'dc=wifikeep,dc=com',
      THIS_WIFIKEEP_BILLAMA_ORG_ID: 'org_wifikeep_prod',
      THIS_CLUSTER_INGRESS: 'nginx',
      THIS_CLUSTER_ISSUER: 'letsencrypt-prod',
    });
    assert.ok(rendered, 'Should render wifikeep manifest');
    assert.ok(!rendered.includes('${'), 'No variable reference may survive rendering');
    assert.ok(!rendered.includes('CHANGE_ME'), 'No CHANGE_ME placeholder allowed');

    const doc = parseYaml<Record<string, unknown>>(rendered);
    assert.strictEqual(doc.kind, 'Application');
    assert.strictEqual(asRecord(doc.metadata).name, 'wifikeep-wifikeep');
    const helm = asRecord(asRecord(asRecord(doc.spec).source).helm);
    const values = parseYaml<Record<string, unknown>>(helm.values as string);
    assert.strictEqual(values.existingSecret, 'wifikeep-production-secret');
    assert.strictEqual(asRecord(values.opensnowcat).enabled, false);
    assert.strictEqual(asRecord(values.networkPolicy).enabled, true);
    assert.strictEqual(asRecord(values.networkPolicy).allowAllIngress, false);
  });

  it('ships only ExternalSecrets (no plaintext kind: Secret) in init/pre-wifikeep', () => {
    const initDir = path.join(projectRoot, 'init', 'pre-wifikeep');
    for (const file of fs.readdirSync(initDir)) {
      const content = fs.readFileSync(path.join(initDir, file), 'utf-8');
      assert.ok(!/^kind:\s*Secret$/m.test(content), `${file} must not ship plaintext kind: Secret`);
    }

    const rendered = renderInitializerManifests(projectRoot, 'init/pre-wifikeep', {
      THIS_NAMESPACE: 'wifikeep',
    });
    assert.strictEqual(rendered.length, 3);
    for (const item of rendered) {
      assert.ok(!item.content.includes('${'), `${item.fileName} has unresolved variable`);
      assert.ok(!item.content.includes('CHANGE_ME'), `${item.fileName} has CHANGE_ME`);
    }
  });
});
