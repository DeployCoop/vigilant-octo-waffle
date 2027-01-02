import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { listCatalogApps, renderAppManifest } from '../app-deployer.js';
import { renderInitializerManifests } from '../initializer.js';
import { APP_CATALOG, DEPLOYMENT_PRESETS } from '../registry.js';
import { findProjectRoot } from '../config.js';
import { parseYaml } from '../yaml.js';
import { must } from './helpers.js';

function asRecord(value: unknown): Record<string, unknown> {
  assert.equal(typeof value, 'object');
  assert.ok(value !== null);
  return value as Record<string, unknown>;
}

function hasHelm(): boolean {
  try {
    execFileSync('helm', ['version', '--short'], { stdio: 'pipe' });
    return true;
  } catch {
    return false;
  }
}

describe('Paperclip catalog app & Helm chart', () => {
  const projectRoot = findProjectRoot();
  const chartDir = path.join(projectRoot, 'charts', 'paperclip');

  it('lists paperclip under AI, ML & GPU with manifest, local chart, and pre-step', () => {
    const apps = listCatalogApps(projectRoot);
    const paperclip = apps.find((a) => a.appId === 'paperclip');
    assert.ok(paperclip, 'Should find paperclip in catalog');
    assert.strictEqual(paperclip.category, 'AI, ML & GPU');
    assert.strictEqual(paperclip.hasArgoManifest, true);
    assert.strictEqual(paperclip.hasLocalChart, true);
    assert.strictEqual(paperclip.hasInit, true);
    assert.strictEqual(paperclip.defaultNamespace, 'paperclip');
    assert.strictEqual(paperclip.enablerVar, 'THIS_PAPERCLIP_ENABLED');
  });

  it('registers paperclip in APP_CATALOG and the AI preset', () => {
    const paperclip = APP_CATALOG.find((a) => a.id === 'paperclip');
    assert.ok(paperclip, 'Paperclip must be in APP_CATALOG');
    assert.strictEqual(paperclip.category, 'AI, ML & GPU');
    assert.strictEqual(paperclip.argoPath, 'argo/paperclip');
    assert.strictEqual(paperclip.initPath, 'init/pre-paperclip');
    assert.strictEqual(paperclip.subdomain, 'paperclip');
    assert.strictEqual(paperclip.port, 3100);

    const ai = DEPLOYMENT_PRESETS.find((p) => p.id === 'ai');
    assert.ok(ai, 'AI preset must exist');
    assert.ok(ai.apps.includes('paperclip'), 'AI preset must deploy paperclip');
    assert.strictEqual(ai.estimatedMemoryMb, 14336);
  });

  it('ships no secret key names in argo/paperclip/argocd.yaml', () => {
    const raw = fs.readFileSync(path.join(projectRoot, 'argo', 'paperclip', 'argocd.yaml'), 'utf-8');
    for (const secretKey of [
      'BETTER_AUTH_SECRET',
      'PAPERCLIP_AGENT_JWT_SECRET',
      'POSTGRES_PASSWORD',
      'OPENAI_API_KEY',
      'ANTHROPIC_API_KEY',
      'DATABASE_URL',
    ]) {
      assert.ok(!raw.includes(secretKey), `Manifest must not mention ${secretKey}`);
    }
    assert.ok(raw.includes('path: charts/paperclip'));
    assert.ok(raw.includes('CreateNamespace=true'));
  });

  it('renders the ArgoCD manifest and pre-step secret cleanly', () => {
    const manifest = renderAppManifest(projectRoot, 'paperclip', {
      THIS_PAPERCLIP_HOST: 'agents',
      THIS_DOMAIN: 'internal.local',
      THIS_CLUSTER_INGRESS: 'nginx',
      THIS_CLUSTER_ISSUER: 'mkcert-issuer',
      THIS_STORAGECLASS: 'openebs-hostpath',
      THIS_NAMESPACE: 'demo',
      THIS_GIT_REPO: 'https://github.com/example/repo.git',
      THIS_GIT_BRANCH: 'main',
    });
    assert.ok(manifest, 'Should render paperclip manifest');
    assert.ok(!manifest.includes('${'), 'No variable reference may survive rendering');

    const doc = parseYaml<Record<string, unknown>>(manifest);
    assert.strictEqual(doc.kind, 'Application');
    assert.strictEqual(asRecord(doc.metadata).name, 'paperclip-demo');
    const source = asRecord(asRecord(doc.spec).source);
    assert.strictEqual(source.path, 'charts/paperclip');

    const rendered = renderInitializerManifests(projectRoot, 'init/pre-paperclip', {
      THIS_NAMESPACE: 'demo',
      THIS_PAPERCLIP_BETTER_AUTH_SECRET: 'test-better-auth',
      THIS_PAPERCLIP_AGENT_JWT_SECRET: 'test-agent-jwt',
      THIS_PAPERCLIP_POSTGRES_PASSWORD: 'test-pg-password',
      THIS_PAPERCLIP_OPENAI_API_KEY: '',
      THIS_PAPERCLIP_ANTHROPIC_API_KEY: '',
    });
    assert.strictEqual(rendered.length, 1);
    const first = must(rendered[0]);
    assert.strictEqual(first.fileName, 'secret.yaml');
    const secret = parseYaml<Record<string, unknown>>(first.content);
    const stringData = asRecord(secret.stringData);
    assert.strictEqual(stringData.BETTER_AUTH_SECRET, 'test-better-auth');
    assert.strictEqual(stringData.PAPERCLIP_AGENT_JWT_SECRET, 'test-agent-jwt');
    assert.strictEqual(stringData.POSTGRES_PASSWORD, 'test-pg-password');
  });

  it('passes helm lint and renders embedded, bundled PG, external PG, and fail-closed guards', { skip: !hasHelm() }, () => {
    execFileSync('helm', ['lint', chartDir], { stdio: 'pipe' });

    const embedded = execFileSync('helm', ['template', 'paperclip', chartDir], { encoding: 'utf-8' });
    assert.ok(embedded.includes('ghcr.io/paperclipai/paperclip:sha-f5ed6c4'));
    assert.ok(embedded.includes('terminationGracePeriodSeconds: 90'));
    assert.ok(embedded.includes('path: /api/health'));
    assert.ok(!embedded.includes('kind: StatefulSet'));

    const bundled = execFileSync(
      'helm',
      ['template', 'paperclip', chartDir, '-f', path.join(chartDir, 'ci', 'test-values.yaml')],
      { encoding: 'utf-8' },
    );
    assert.ok(bundled.includes('kind: StatefulSet'));
    assert.ok(bundled.includes('postgres:17-alpine'));
    assert.ok(bundled.includes('$(PAPERCLIP_POSTGRES_PASSWORD)'));
    assert.ok(bundled.includes('kind: NetworkPolicy'));

    const external = execFileSync(
      'helm',
      [
        'template',
        'paperclip',
        chartDir,
        '--set',
        'existingSecret=paperclip-ext',
        '--set',
        'postgres.external.enabled=true',
      ],
      { encoding: 'utf-8' },
    );
    assert.ok(!external.includes('kind: StatefulSet'));
    assert.ok(external.includes('key: DATABASE_URL'));

    assert.throws(() => {
      execFileSync('helm', ['template', 'paperclip', chartDir, '--set', 'replicaCount=2'], {
        stdio: 'pipe',
      });
    }, /replicaCount/i);

    assert.throws(() => {
      execFileSync(
        'helm',
        [
          'template',
          'paperclip',
          chartDir,
          '--set',
          'postgres.bundled.enabled=true',
          '--set',
          'postgres.external.enabled=true',
          '--set',
          'existingSecret=s',
        ],
        { stdio: 'pipe' },
      );
    }, /mutually exclusive/i);

    assert.throws(() => {
      execFileSync('helm', ['template', 'paperclip', chartDir, '--set', 'postgres.bundled.enabled=true'], {
        stdio: 'pipe',
      });
    }, /existingSecret/i);
  });
});
