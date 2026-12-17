import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { listCatalogApps, renderAppManifest } from '../app-deployer.js';
import { APP_CATALOG } from '../registry.js';
import { findProjectRoot } from '../config.js';
import { parseYaml } from '../yaml.js';

/**
 * Kasm Workspaces catalog app (argo/kasm):
 * - listed with an ArgoCD manifest, no init pre-step
 * - upstream kasm-helm chart consumed as a git source pinned to the
 *   exact commit carrying chart 1.1190.9 (appVersion 1.19.0)
 * - all five kasmSecrets passwords pinned from THIS_KASM_* placeholders
 *   (the chart's randAlphaNum + Helm lookup fallback re-randomizes on
 *   every ArgoCD render, which would break the DB and admin logins)
 * - rendered manifest + embedded Helm values parse as YAML with the
 *   expected host, ingress, issuer, and storage class
 */

function asRecord(value: unknown): Record<string, unknown> {
  assert.equal(typeof value, 'object');
  assert.ok(value !== null);
  return value as Record<string, unknown>;
}

describe('Kasm Workspaces catalog app', () => {
  const projectRoot = findProjectRoot();

  it('lists kasm with manifest and no pre-step', () => {
    const apps = listCatalogApps(projectRoot);
    const kasm = apps.find((a) => a.appId === 'kasm');
    assert.ok(kasm, 'Should find kasm in catalog');
    assert.strictEqual(kasm.category, 'Collaboration & Business');
    assert.strictEqual(kasm.hasArgoManifest, true);
    assert.strictEqual(kasm.hasInit, false);
    assert.strictEqual(kasm.defaultNamespace, 'kasm');
    assert.strictEqual(kasm.enablerVar, 'THIS_KASM_ENABLED');
  });

  it('registers kasm in APP_CATALOG under Collaboration & Business', () => {
    const kasm = APP_CATALOG.find((a) => a.id === 'kasm');
    assert.ok(kasm, 'Kasm must be in APP_CATALOG');
    assert.strictEqual(kasm.category, 'Collaboration & Business');
    assert.strictEqual(kasm.enablerVar, 'THIS_KASM_ENABLED');
    assert.strictEqual(kasm.argoPath, 'argo/kasm');
    assert.strictEqual(kasm.subdomain, 'kasm');
    assert.strictEqual(kasm.port, 443);
  });

  it('pins the upstream chart commit and carries placeholders only', () => {
    const raw = fs.readFileSync(path.join(projectRoot, 'argo', 'kasm', 'argocd.yaml'), 'utf-8');
    assert.ok(
      raw.includes('targetRevision: b3407f268a710ee140ccb0efcbd29e7ada14f5b4'),
      'Chart must be pinned to the 1.1190.9 commit'
    );
    for (const placeholder of [
      '${THIS_KASM_ADMIN_PASSWORD}',
      '${THIS_KASM_USER_PASSWORD}',
      '${THIS_KASM_DB_PASSWORD}',
      '${THIS_KASM_MANAGER_TOKEN}',
      '${THIS_KASM_SERVICE_TOKEN}',
    ]) {
      assert.ok(raw.includes(placeholder), `Manifest must reference ${placeholder}`);
    }
  });

  it('mirrors env vars in default.env (braced) and example.env (bare)', () => {
    const defaults = fs.readFileSync(path.join(projectRoot, 'src', 'default.env'), 'utf-8');
    const example = fs.readFileSync(path.join(projectRoot, 'src', 'example.env'), 'utf-8');
    const enabler = fs.readFileSync(
      path.join(projectRoot, 'src', 'example.env.enabler'),
      'utf-8'
    );
    assert.ok(defaults.includes(': "${THIS_KASM_HOST:=kasm}"'));
    assert.ok(defaults.includes(': "${THIS_KASM_ADMIN_PASSWORD:='));
    assert.ok(example.includes('THIS_KASM_HOST="kasm"'));
    assert.ok(example.includes('THIS_KASM_ADMIN_PASSWORD="$('));
    // Compose rejects the braced form in example.env (PR #166).
    assert.ok(!example.includes(': "${THIS_KASM'), 'example.env must use bare assignments');
    assert.ok(enabler.includes('THIS_KASM_ENABLED=true'));
  });

  it('renders the manifest with substituted host, ingress, and secrets', () => {
    const manifest = renderAppManifest(projectRoot, 'kasm', {
      THIS_NAMESPACE: 'demo',
      THIS_KASM_HOST: 'kasm',
      THIS_DOMAIN: 'internal.local',
      THIS_CLUSTER_INGRESS: 'traefik',
      THIS_CLUSTER_ISSUER: 'letsencrypt-prod',
      THIS_STORAGECLASS: 'local-path',
      THIS_KASM_ADMIN_PASSWORD: 'test-admin-password',
      THIS_KASM_USER_PASSWORD: 'test-user-password',
      THIS_KASM_DB_PASSWORD: 'test-db-password',
      THIS_KASM_MANAGER_TOKEN: 'test-manager-token',
      THIS_KASM_SERVICE_TOKEN: 'test-service-token',
    });
    assert.ok(manifest, 'Should render kasm manifest');
    assert.ok(!manifest.includes('${'), 'No variable reference may survive rendering');

    const doc = parseYaml<Record<string, unknown>>(manifest);
    // The manifest must be directly kubectl-appliable (lab-proven
    // 2026-12-16: without apiVersion/kind it had to be prepended by
    // hand, and without CreateNamespace sync failed on a fresh
    // namespace).
    assert.strictEqual(doc.apiVersion, 'argoproj.io/v1alpha1');
    assert.strictEqual(doc.kind, 'Application');
    assert.strictEqual(asRecord(doc.metadata).name, 'kasm-demo');
    const spec = asRecord(doc.spec);
    const syncOptions = asRecord(spec.syncPolicy).syncOptions;
    assert.ok(Array.isArray(syncOptions));
    assert.ok(
      syncOptions.includes('CreateNamespace=true'),
      'syncOptions must create the destination namespace'
    );
    assert.strictEqual(asRecord(spec.destination).namespace, 'demo');
    assert.strictEqual(asRecord(spec.destination).server, 'https://kubernetes.default.svc');
    const source = asRecord(spec.source);
    assert.strictEqual(source.repoURL, 'https://github.com/kasmtech/kasm-helm.git');
    assert.strictEqual(source.path, 'charts/kasm-helm');
    assert.strictEqual(source.targetRevision, 'b3407f268a710ee140ccb0efcbd29e7ada14f5b4');
    const helm = asRecord(source.helm);
    assert.strictEqual(helm.releaseName, 'kasm');
    assert.equal(typeof helm.values, 'string');

    const values = parseYaml<Record<string, unknown>>(helm.values as string);
    assert.strictEqual(values.deploymentSize, 'small');
    assert.strictEqual(values.publicAddr, 'kasm.internal.local');
    assert.strictEqual(values.useImageTags, '1.19.0');
    assert.strictEqual(asRecord(values.proxyService).type, 'ClusterIP');
    const ingress = asRecord(values.ingress);
    assert.strictEqual(ingress.enabled, true);
    assert.strictEqual(ingress.ingressClassName, 'traefik');
    const certManager = asRecord(asRecord(values.certificate).certManager);
    assert.strictEqual(certManager.enabled, true);
    assert.strictEqual(certManager.addWildCard, false);
    assert.strictEqual(certManager.issuerName, 'letsencrypt-prod');
    assert.strictEqual(certManager.issuerKind, 'ClusterIssuer');
    const passwords = asRecord(asRecord(values.kasmSecrets).passwords);
    assert.strictEqual(passwords['admin-password'], 'test-admin-password');
    assert.strictEqual(passwords['user-password'], 'test-user-password');
    assert.strictEqual(passwords['db-password'], 'test-db-password');
    assert.strictEqual(passwords['manager-token'], 'test-manager-token');
    assert.strictEqual(passwords['service-token'], 'test-service-token');
    assert.strictEqual(
      asRecord(asRecord(values.database).storage).storageClassName,
      'local-path'
    );
    // Guac recording-data PVC must use the same class, not the
    // cluster default (lab-proven 2026-12-16: it pended forever on a
    // default class with no working provisioner).
    const guac = asRecord(asRecord(values.components).guac);
    assert.strictEqual(
      asRecord(guac.recordingData).storageClassName,
      'local-path'
    );
  });

  it('documents the Docker Agent registration requirements', () => {
    // The chart provides no session capacity; agent registration
    // against the ingress-fronted deployment needs manager
    // public_port 443 (not the agent proxy's 8443), extra_hosts in
    // both agent and proxy compose services, and agent_installed=true
    // on the server record (lab-proven 2026-12-17). VOW generates no
    // agent compose, so argo/kasm/README.md is where this lives.
    const readme = fs.readFileSync(
      path.join(projectRoot, 'argo', 'kasm', 'README.md'),
      'utf-8'
    );
    assert.ok(readme.includes('public_port: 443'));
    assert.ok(readme.includes('extra_hosts'));
    assert.ok(readme.includes('kasm_agent'));
    assert.ok(readme.includes('kasm_proxy'));
    assert.ok(readme.includes('agent_installed'));
    assert.ok(readme.includes('No Agent slots'));
  });
});
