import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { listCatalogApps, renderAppManifest } from '../app-deployer.js';
import { APP_CATALOG } from '../registry.js';
import { findProjectRoot } from '../config.js';
import { parseYaml } from '../yaml.js';

/**
 * KEDA catalog app (argo/keda):
 * - listed with an ArgoCD manifest; kedacore/keda chart pinned to
 *   2.21.1 (latest live release, verified against the kedacore chart
 *   index and the GitHub release list)
 * - the chart ships the scaledobjects.keda.sh CRD as an ordinary
 *   template (crds.install, default true) — ArgoCD applies it on
 *   sync, which is what the keda studio's CRD gate waits for
 * - operator / metrics-server / webhooks images pinned to 2.21.1,
 *   ServiceMonitors on so KEDA metrics land in kube-prometheus-stack,
 *   TLS self-generated (no cert-manager dependency)
 */

function asRecord(value: unknown): Record<string, unknown> {
  assert.equal(typeof value, 'object');
  assert.ok(value !== null);
  return value as Record<string, unknown>;
}

describe('KEDA catalog app', () => {
  const projectRoot = findProjectRoot();

  it('lists keda with an ArgoCD manifest', () => {
    const apps = listCatalogApps(projectRoot);
    const keda = apps.find((a) => a.appId === 'keda');
    assert.ok(keda, 'Should find keda in catalog');
    assert.strictEqual(keda.hasArgoManifest, true);
    assert.strictEqual(keda.enablerVar, 'THIS_KEDA_ENABLED');
  });

  it('registers keda in APP_CATALOG under Observability & Monitoring', () => {
    const keda = APP_CATALOG.find((a) => a.id === 'keda');
    assert.ok(keda, 'KEDA must be in APP_CATALOG');
    assert.strictEqual(keda.category, 'Observability & Monitoring');
    assert.strictEqual(keda.argoPath, 'argo/keda');
    assert.strictEqual(keda.enablerVar, 'THIS_KEDA_ENABLED');
    assert.strictEqual(keda.docsUrl, 'https://keda.sh/');
    // KEDA has no UI: no subdomain or port, like tempo.
    assert.strictEqual(keda.subdomain, undefined);
    assert.strictEqual(keda.port, undefined);
  });

  it('pins the kedacore/keda chart to 2.21.1 with no secret values', () => {
    const raw = fs.readFileSync(path.join(projectRoot, 'argo', 'keda', 'argocd.yaml'), 'utf-8');
    assert.ok(raw.includes('repoURL: https://kedacore.github.io/charts'), 'Chart repo must be kedacore');
    assert.ok(raw.includes('targetRevision: 2.21.1'), 'Chart must be pinned to 2.21.1');
    for (const secretKey of ['PASSWORD', 'SECRET', 'TOKEN']) {
      assert.ok(!raw.includes(secretKey), `Manifest must not mention ${secretKey}`);
    }
  });

  it('renders the manifest with substituted namespace and values', () => {
    const manifest = renderAppManifest(projectRoot, 'keda', {
      THIS_NAMESPACE: 'demo',
    });
    assert.ok(manifest, 'Should render keda manifest');
    assert.ok(!manifest.includes('${'), 'No variable reference may survive rendering');

    const doc = parseYaml<Record<string, unknown>>(manifest);
    assert.strictEqual(asRecord(doc.metadata).name, 'keda-demo');
    const spec = asRecord(doc.spec);
    assert.strictEqual(asRecord(spec.destination).namespace, 'demo');
    assert.strictEqual(asRecord(spec.destination).server, 'https://kubernetes.default.svc');
    const source = asRecord(spec.source);
    assert.strictEqual(source.repoURL, 'https://kedacore.github.io/charts');
    assert.strictEqual(source.chart, 'keda');
    assert.strictEqual(source.targetRevision, '2.21.1');
    const helm = asRecord(source.helm);
    assert.equal(typeof helm.values, 'string');

    const values = parseYaml<Record<string, unknown>>(helm.values as string);
    // CRDs install by default — the scaledobjects.keda.sh CRD the
    // studio gates on is an ordinary chart template, not Helm crds/.
    assert.strictEqual(asRecord(values.crds).install, true);
    const image = asRecord(values.image);
    for (const component of ['keda', 'metricsApiServer', 'webhooks']) {
      assert.strictEqual(asRecord(image[component]).tag, '2.21.1', `${component} image must be pinned to 2.21.1`);
    }
    // Prometheus ServiceMonitors on for operator + metrics server.
    const prometheus = asRecord(values.prometheus);
    assert.strictEqual(asRecord(asRecord(prometheus.operator).serviceMonitor).enabled, true);
    assert.strictEqual(asRecord(asRecord(prometheus.metricServer).serviceMonitor).enabled, true);
    // Chart-default resources stated explicitly.
    const resources = asRecord(values.resources);
    for (const component of ['operator', 'metricServer', 'webhooks']) {
      assert.strictEqual(asRecord(asRecord(resources[component]).limits).memory, '1000Mi');
    }
  });
});
