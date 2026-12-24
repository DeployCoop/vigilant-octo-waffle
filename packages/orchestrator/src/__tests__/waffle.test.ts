import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import {
  parseWaffleYaml,
  loadWafflePipeline,
  validateWafflePipeline,
  WaffleRunner,
  redactHelmDisplayArgs,
  WaffleRunHistory,
  getBuiltinBlueprints,
  getBlueprintById,
  type WafflePipeline,
  findProjectRoot,
} from '../index.js';
import { type WaffleSecretKey } from '../waffle/schema.js';
import { must } from './helpers.js';

/**
 * Recursively collects every value held under an own-key named `key`
 * anywhere in a pipeline object. Used by the trap tests below: the runner
 * never reads `values:` and only implements the singular `healthCheck`
 * field, so neither `values` nor `healthChecks` may appear in any
 * blueprint, however deeply nested.
 */
function collectOwnKeys(value: unknown, key: string, found: unknown[] = []): unknown[] {
  if (Array.isArray(value)) {
    for (const item of value) collectOwnKeys(item, key, found);
    return found;
  }
  if (value !== null && typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (k === key) found.push(v);
      collectOwnKeys(v, key, found);
    }
  }
  return found;
}

/**
 * True when `text` contains example.com as a whole host token (or a
 * subdomain of it). Exact-token matching, not substring: a bare
 * includes('example.com') would also match 'notexample.com' or
 * 'example.com.evil.test', and trips CodeQL
 * js/incomplete-url-substring-sanitization.
 */
function mentionsExampleHost(text: string): boolean {
  return text
    .split(/[^A-Za-z0-9.-]+/)
    .some((tok) => tok === 'example.com' || tok.endsWith('.example.com'));
}

/**
 * Returns every string containing a `${...}` interpolation found OUTSIDE a
 * `keys` subtree. Secrets may only travel via `keys:` (step `keys` or
 * pipeline `keys.secrets` literals) — a `${...}` in `set:`, a description,
 * or anywhere else means a secret (or a secret-shaped value) is smuggled
 * past the fail-closed provisioning path. Sole exception (slice F):
 * `${AUTHELIA_DOMAIN}` in blueprint-authelia's set: — non-secret operator
 * config the runner interpolates fail-closed (interpolateEnvRefs); the
 * Authelia test asserts the exact allowlisted strings.
 */
function interpolationsOutsideKeys(value: unknown, insideKeys = false, out: string[] = []): string[] {
  if (typeof value === 'string') {
    if (!insideKeys && value.includes('${')) out.push(value);
    return out;
  }
  if (Array.isArray(value)) {
    for (const item of value) interpolationsOutsideKeys(item, insideKeys, out);
    return out;
  }
  if (value !== null && typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      interpolationsOutsideKeys(v, insideKeys || k === 'keys', out);
    }
  }
  return out;
}

function allSteps(bp: WafflePipeline) {
  return bp.stages.flatMap((stage) => stage.steps);
}

describe('Waffle Meta-Package Engine Tests', () => {
  const projectRoot = findProjectRoot();
  const sampleValidYaml = `
apiVersion: waffle.dev/v1
kind: WafflePipeline
metadata:
  name: test-stack
  version: 1.2.0
  description: "Test Waffle Stack"
  tags: [test, kubernetes]
settings:
  defaultNamespace: test-ns
  defaultStorageClass: openebs-hostpath
  rollbackOnFailure: true
preflight:
  storage:
    requireStorageClass: openebs-hostpath
    autoInstallOpenEBS: true
stages:
  - id: 00-storage
    name: "Storage Foundation"
    mode: series
    steps:
      - id: openebs
        name: "OpenEBS LocalPV"
        chart: ./openebs
        namespace: openebs
        wait: true
  - id: 10-apps
    name: "Application Services"
    mode: parallel
    dependsOn: [00-storage]
    steps:
      - id: web-app
        name: "Web Application"
        chart: ./web-app
        domain: test.example.com
        set:
          ingress.host: test.example.com
`;

  it('parses valid waffle.yaml correctly with defaults', () => {
    const pipeline = parseWaffleYaml(sampleValidYaml);
    assert.equal(pipeline.metadata.name, 'test-stack');
    assert.equal(pipeline.metadata.version, '1.2.0');
    assert.equal(pipeline.settings?.defaultNamespace, 'test-ns');
    assert.equal(pipeline.settings?.defaultStorageClass, 'openebs-hostpath');
    assert.equal(pipeline.stages.length, 2);
    assert.equal(pipeline.stages[0]?.id, '00-storage');
    assert.equal(pipeline.stages[0]?.mode, 'series');
    assert.equal(pipeline.stages[1]?.id, '10-apps');
    assert.equal(pipeline.stages[1]?.mode, 'parallel');
    assert.equal(pipeline.stages[1]?.steps[0]?.domain, 'test.example.com');
  });

  it('rejects invalid or empty yaml manifest', () => {
    assert.throws(() => parseWaffleYaml(''), /Invalid Waffle manifest/);
    assert.throws(
      () =>
        parseWaffleYaml(`
apiVersion: waffle.dev/v1
kind: WafflePipeline
metadata:
  description: "Missing name property"
stages: []
`),
      /metadata\.name/
    );
  });

  it('accepts an exact-semver step version and rejects ranges/tags', () => {
    const yamlWithVersion = (version: string) => `
apiVersion: waffle.dev/v1
kind: WafflePipeline
metadata:
  name: version-pin-test
stages:
  - id: 00-apps
    name: "Apps"
    steps:
      - id: sonarr
        name: "Sonarr"
        chart: oci://ghcr.io/bjw-s-labs/helm/app-template
        version: ${version}
`;
    assert.equal(parseWaffleYaml(yamlWithVersion('"5.3.0"')).stages[0]?.steps[0]?.version, '5.3.0');
    assert.equal(parseWaffleYaml(yamlWithVersion('"v1.16.3"')).stages[0]?.steps[0]?.version, 'v1.16.3');
    // No version = unset (helm resolves latest), not a default pin.
    const unpinned = parseWaffleYaml(sampleValidYaml);
    assert.equal(must(must(unpinned.stages[0]).steps[0]).version, undefined);
    // Ranges, partial versions, floating tags and flag-shaped values are
    // rejected: the field is a pin, and an unquoted YAML float is not one.
    for (const bad of ['"^5.3.0"', '"5.3"', '5.3', '"latest"', '"*"', '"--post-renderer"', '""']) {
      assert.throws(() => parseWaffleYaml(yamlWithVersion(bad)), /version/, `version ${bad} must be rejected`);
    }
  });

  it('fails a step whose programmatic version is not exact semver', async () => {
    // Built-in blueprints bypass zod, so the runner re-checks the pattern
    // before the value reaches helm argv — even in dry-run.
    const runner = new WaffleRunner(process.cwd());
    const runResult = await runner.executePipeline({
      sourceId: 'version-pin-invalid-test',
      pipeline: {
        metadata: { name: 'version-pin-invalid' },
        settings: { rollbackOnFailure: false },
        stages: [
          {
            id: '00-apps',
            name: 'Apps',
            steps: [{ id: 'app', name: 'App', chart: 'oci://example.invalid/chart', version: 'latest' }],
          },
        ],
      },
      baseDir: process.cwd(),
      dryRun: true,
    });
    assert.equal(runResult.status, 'failed');
    assert.match(must(must(runResult.stages['00-apps']).steps.app).error ?? '', /not an exact semver/);
  });

  it('validates stage dependencies and unique IDs', () => {
    const validPipeline = parseWaffleYaml(sampleValidYaml);
    const result = validateWafflePipeline(validPipeline);
    assert.equal(result.valid, true);
    assert.equal(result.errors.length, 0);
    assert.equal(result.stagesCount, 2);
    assert.equal(result.stepsCount, 2);

    // Pipeline with duplicate stage IDs
    const duplicateStages: WafflePipeline = {
      metadata: { name: 'dup-test' },
      stages: [
        {
          id: 'stage-1',
          name: 'Stage 1',
          steps: [{ id: 's1', name: 'Step 1', chart: 'chart1' }],
        },
        {
          id: 'stage-1',
          name: 'Stage 1 Duplicate',
          steps: [{ id: 's2', name: 'Step 2', chart: 'chart2' }],
        },
      ],
    };
    const dupResult = validateWafflePipeline(duplicateStages);
    assert.equal(dupResult.valid, false);
    assert.match(must(dupResult.errors[0]), /Duplicate stage ID/);

    // Pipeline with non-existent dependency reference
    const brokenDep: WafflePipeline = {
      metadata: { name: 'broken-dep' },
      stages: [
        {
          id: 'stage-2',
          name: 'Stage 2',
          dependsOn: ['ghost-stage'],
          steps: [{ id: 's1', name: 'Step 1', chart: 'chart1' }],
        },
      ],
    };
    const depResult = validateWafflePipeline(brokenDep);
    assert.equal(depResult.valid, false);
    assert.match(must(depResult.errors[0]), /references non-existent dependency stage/);
  });

  it('loads and validates all 10 built-in community blueprints', () => {
    const blueprints = getBuiltinBlueprints();
    assert.equal(blueprints.length, 10);

    const expectedNames = [
      'blueprint-nextjs-supabase',
      'blueprint-python-mongodb',
      'blueprint-jupyter-cassandra',
      'blueprint-kctf',
      'blueprint-zero-trust-storage',
      'blueprint-homelab',
      'blueprint-arr-stack-nfs',
      'blueprint-arr-stack-openebs-rwx',
      'blueprint-authelia',
      'blueprint-supabase',
    ];

    // Exact stage/step counts per blueprint (slice F, 2026-12-11).
    // Authelia is a single-purpose SSO portal — 1 stage / 1 step by design —
    // and standalone Supabase is storage + Supabase only (2/2); both are
    // exempt from the >= 3 stages/steps floor that applies to the
    // full-stack blueprints; their shapes are asserted exactly instead.
    const expectedCounts: Record<string, { stages: number; steps: number }> = {
      'blueprint-nextjs-supabase': { stages: 3, steps: 3 },
      'blueprint-python-mongodb': { stages: 3, steps: 3 },
      'blueprint-jupyter-cassandra': { stages: 3, steps: 3 },
      'blueprint-kctf': { stages: 4, steps: 5 },
      'blueprint-zero-trust-storage': { stages: 4, steps: 4 },
      'blueprint-homelab': { stages: 5, steps: 9 },
      'blueprint-arr-stack-nfs': { stages: 5, steps: 11 },
      'blueprint-arr-stack-openebs-rwx': { stages: 5, steps: 11 },
      'blueprint-authelia': { stages: 1, steps: 1 },
      'blueprint-supabase': { stages: 2, steps: 2 },
    };

    for (const name of expectedNames) {
      const bp = getBlueprintById(name);
      assert.ok(bp, `Blueprint "${name}" should be found`);
      const expected = expectedCounts[name];
      assert.ok(expected, `Expected counts recorded for "${name}"`);
      const val = validateWafflePipeline(bp);
      assert.equal(val.valid, true, `Blueprint "${name}" must pass validation`);
      assert.equal(val.stagesCount, expected.stages, `Blueprint "${name}" stage count`);
      assert.equal(val.stepsCount, expected.steps, `Blueprint "${name}" step count`);
      if (name !== 'blueprint-authelia' && name !== 'blueprint-supabase') {
        assert.ok(val.stagesCount >= 3, `Blueprint "${name}" should have >= 3 stages`);
        assert.ok(val.stepsCount >= 3, `Blueprint "${name}" should have >= 3 steps`);
      }
    }
  });

  it('validates the rewritten Supabase blueprint step (slice A)', () => {
    const bp = getBlueprintById('blueprint-nextjs-supabase')!;
    const val = validateWafflePipeline(bp);
    assert.equal(val.valid, true);
    assert.equal(val.stagesCount, 3);
    assert.equal(val.stepsCount, 3);
    assert.equal(bp.settings?.defaultStorageClass, 'openebs-hostpath');

    const supabase = must(must(bp.stages[1]).steps[0]);
    assert.equal(supabase?.id, 'supabase');
    // 66 set: entries (slice A rewrote the step onto the vendored chart
    // 0.8.0 schema, +11 demo-default secretRef entries for
    // analytics/s3/realtime/meta; slice F +4 for the residual minio /
    // dashboard-OpenAI demo defaults; big-update Dec 2026 -11 stale
    // image-tag overrides, leaving only the PG15 db pin); the runner
    // never reads values:, so there must be none.
    assert.equal(Object.keys(supabase.set ?? {}).length, 66);
    assert.equal(collectOwnKeys(bp, 'values').length, 0, 'Supabase blueprint must not use values:');
    assert.equal(collectOwnKeys(bp, 'healthChecks').length, 0, 'healthChecks (plural) is not a schema field');
    assert.equal(supabase?.healthCheck?.type, 'podReady');
    // PG15, not PG16 (docs said PG16) and not the vendored chart's PG17
    // default: the db image pin holds PostgreSQL 15.
    assert.equal(supabase?.set?.['image.db.tag'], '15.1.0.147');
    // No other component image is pinned: the vendored chart 0.8.0
    // defaults are the compat set (the old overrides pinned studio
    // to Mar 2024, kong to 2.8.1, etc. against that same chart).
    assert.deepEqual(
      Object.keys(supabase.set ?? {}).filter((k) => k.startsWith('image.')),
      ['image.db.tag']
    );
    assert.match(bp.metadata.description ?? '', /PostgreSQL 15/);
    // Secrets only via keys: — every literal is a fail-closed ${...} env ref,
    // and no interpolation appears anywhere outside a keys subtree.
    const keys = supabase.keys as WaffleSecretKey;
    assert.equal(keys.name, 'supabase-secrets');
    assert.ok(Object.values(keys.literals ?? {}).every((v) => v.startsWith('${THIS_SUPA_')));
    assert.deepEqual(interpolationsOutsideKeys(bp), []);
    // Demo-default hardening: analytics/s3/realtime/meta secrets come from
    // the keys-provisioned Secret, never the chart's demo defaults.
    assert.equal(keys.literals?.analyticsPublicToken, '${THIS_SUPA_ANALYTICS_PUBLIC_TOKEN}');
    assert.equal(keys.literals?.analyticsPrivateToken, '${THIS_SUPA_ANALYTICS_PRIVATE_TOKEN}');
    assert.equal(keys.literals?.s3KeyId, '${THIS_SUPA_S3_KEY_ID}');
    assert.equal(keys.literals?.s3AccessKey, '${THIS_SUPA_S3_ACCESS_KEY}');
    assert.equal(keys.literals?.realtimeSecretKeyBase, '${THIS_SUPA_REALTIME_SECRET_KEY_BASE}');
    assert.equal(keys.literals?.realtimeDbEncKey, '${THIS_SUPA_REALTIME_DB_ENC_KEY}');
    assert.equal(keys.literals?.metaCryptoKey, '${THIS_SUPA_META_CRYPTO_KEY}');
    for (const section of ['analytics', 's3', 'realtime', 'meta']) {
      assert.equal(supabase?.set?.[`secret.${section}.secretRef`], 'supabase-secrets');
    }
    assert.equal(supabase?.set?.['secret.analytics.secretRefKey.publicAccessToken'], 'analyticsPublicToken');
    assert.equal(supabase?.set?.['secret.analytics.secretRefKey.privateAccessToken'], 'analyticsPrivateToken');
    assert.equal(supabase?.set?.['secret.s3.secretRefKey.keyId'], 's3KeyId');
    assert.equal(supabase?.set?.['secret.s3.secretRefKey.accessKey'], 's3AccessKey');
    assert.equal(supabase?.set?.['secret.realtime.secretRefKey.secretKeyBase'], 'realtimeSecretKeyBase');
    assert.equal(supabase?.set?.['secret.realtime.secretRefKey.dbEncKey'], 'realtimeDbEncKey');
    assert.equal(supabase?.set?.['secret.meta.secretRefKey.cryptoKey'], 'metaCryptoKey');
    // Residual demo defaults (slice F): minio user/password and the
    // dashboard OpenAI key also come from the keys Secret. The minio
    // Secret renders even though deployment.minio is disabled, and
    // Studio reads OPENAI_API_KEY via a non-optional secretKeyRef, so
    // the key must exist in supabase-secrets or the pod never starts.
    assert.equal(keys.literals?.minioUser, '${THIS_SUPA_MINIO_USER}');
    assert.equal(keys.literals?.minioPassword, '${THIS_SUPA_MINIO_PASSWORD}');
    assert.equal(keys.literals?.dashboardOpenAiApiKey, '${THIS_SUPA_DASHBOARD_OPENAI_API_KEY}');
    assert.equal(Object.keys(keys.literals ?? {}).length, 19);
    assert.equal(supabase?.set?.['secret.minio.secretRef'], 'supabase-secrets');
    assert.equal(supabase?.set?.['secret.minio.secretRefKey.user'], 'minioUser');
    assert.equal(supabase?.set?.['secret.minio.secretRefKey.password'], 'minioPassword');
    assert.equal(supabase?.set?.['secret.dashboard.secretRefKey.openAiApiKey'], 'dashboardOpenAiApiKey');
    // The Next.js blueprint keeps its chart-derived DB name: no override.
    assert.equal(supabase.set?.['deployment.db.fullnameOverride'], undefined);
    assert.equal(supabase?.namespace, 'nextjs-supabase');
  });

  it('validates the standalone Supabase blueprint (slice F)', () => {
    const bp = getBlueprintById('blueprint-supabase')!;
    const nextjs = getBlueprintById('blueprint-nextjs-supabase')!;
    const val = validateWafflePipeline(bp);
    assert.equal(val.valid, true);
    assert.equal(val.stagesCount, 2);
    assert.equal(val.stepsCount, 2);
    assert.equal(bp.settings?.defaultNamespace, 'supabase');
    assert.deepEqual(bp.stages.map((st) => st.id), ['00-storage-foundation', '10-data-backend']);
    assert.equal(collectOwnKeys(bp, 'values').length, 0, 'standalone Supabase must not use values:');
    assert.equal(collectOwnKeys(bp, 'healthChecks').length, 0, 'healthChecks (plural) is not a schema field');
    assert.deepEqual(interpolationsOutsideKeys(bp), []);

    const step = must(must(bp.stages[1]).steps[0]);
    const nextjsStep = must(must(nextjs.stages[1]).steps[0]);
    // The contract the *arr/Authelia blueprints hardcode: release supabase
    // in namespace supabase, DB Service supabase-postgres (pod
    // supabase-postgres-0) via fullnameOverride.
    assert.equal(step?.id, 'supabase');
    assert.equal(step?.chart, 'supabase');
    assert.equal(step?.releaseName, 'supabase');
    assert.equal(step?.namespace, 'supabase');
    assert.equal(step?.set?.['deployment.db.fullnameOverride'], 'supabase-postgres');
    assert.equal(step?.healthCheck?.type, 'podReady');
    // 67 set: entries = the Next.js step's 66 + the fullnameOverride.
    assert.equal(Object.keys(step.set ?? {}).length, 67);
    // Keys/set parity via the shared helper: identical literals, and the
    // set: maps differ ONLY by the fullnameOverride (and the keys Secret
    // namespace follows the step namespace).
    const keys = step.keys as WaffleSecretKey;
    const nextjsKeys = nextjsStep.keys as WaffleSecretKey;
    assert.equal(keys.name, 'supabase-secrets');
    assert.equal(keys.namespace, 'supabase');
    assert.deepEqual(keys.literals, nextjsKeys.literals);
    const standaloneSet = { ...(step.set ?? {}) };
    delete standaloneSet['deployment.db.fullnameOverride'];
    assert.deepEqual(standaloneSet, nextjsStep.set);
    // OpenEBS stage is the shared stage, identical in both blueprints.
    assert.deepEqual(bp.stages[0], nextjs.stages[0]);
  });

  it('validates the *arr NFS blueprint (slice B)', () => {
    const bp = getBlueprintById('blueprint-arr-stack-nfs')!;
    const val = validateWafflePipeline(bp);
    assert.equal(val.valid, true);
    assert.equal(val.stagesCount, 5);
    assert.equal(val.stepsCount, 11);
    assert.equal(bp.settings?.defaultStorageClass, 'openebs-hostpath');
    assert.deepEqual(
      bp.stages.map((s) => s.id),
      ['00-storage-foundation', '20-indexers-download', '30-managers', '40-requests-playback', '50-stats']
    );
    assert.deepEqual(
      bp.stages.map((s) => s.steps.length),
      [1, 2, 4, 3, 1]
    );

    // Trap checks: no values: anywhere, singular healthCheck only, and the
    // only implemented healthCheck types (podReady / storageClass).
    assert.equal(collectOwnKeys(bp, 'values').length, 0, '*arr NFS blueprint must not use values:');
    assert.equal(collectOwnKeys(bp, 'healthChecks').length, 0, 'healthChecks (plural) is not a schema field');
    for (const step of allSteps(bp)) {
      if (step.healthCheck) {
        assert.ok(
          ['podReady', 'storageClass'].includes(step.healthCheck.type ?? ''),
          `Step "${step.id}" uses an unimplemented healthCheck type`
        );
      }
    }
    // Secrets only via keys: — no ${...} interpolation outside a keys subtree.
    assert.deepEqual(interpolationsOutsideKeys(bp), []);

    // One shared /data tree: Prowlarr creates the RWX PVC on nfs-csi and
    // every other media app mounts it via existingClaim at the same path.
    const steps = Object.fromEntries(allSteps(bp).map((s) => [s.id, s]));
    assert.equal(steps.prowlarr?.set?.['persistence.data.storageClass'], 'nfs-csi');
    assert.equal(steps.prowlarr?.set?.['persistence.data.accessMode'], 'ReadWriteMany');
    assert.equal(steps.prowlarr?.set?.['persistence.data.size'], '500Gi');
    assert.equal(steps.prowlarr?.healthCheck?.type, 'storageClass');
    assert.equal(steps.prowlarr?.healthCheck?.name, 'nfs-csi');
    for (const id of ['sonarr', 'radarr', 'lidarr', 'jellyfin', 'bazarr', 'qbittorrent']) {
      assert.equal(steps[id]?.set?.['persistence.data.existingClaim'], 'prowlarr-data', `${id} must mount the shared /data PVC`);
    }
    // Fail-closed secrets: wg.conf and recyclarr.yml come from keys: only.
    assert.equal((must(steps.qbittorrent).keys as Record<string, string>)['wg.conf'], '${WG_CONF}');
    assert.equal((must(steps.recyclarr).keys as Record<string, string>)['recyclarr.yml'], '${RECYCLARR_YML}');
    // Seerr/Jellystat point at Supabase Postgres and create tables, never
    // the database — the operator must CREATE DATABASE first (see docs §4).
    assert.equal(steps.seerr?.set?.['extraEnv[1]?.value'], 'supabase-postgres.supabase.svc.cluster.local');
    assert.equal(steps.seerr?.set?.['extraEnv[2]?.value'], 'seerr');
    assert.equal(steps.jellystat?.set?.['controllers.main.containers.main.env.POSTGRES_DB'], 'jellystat');
  });

  it('validates the *arr OpenEBS RWX blueprint (slice C)', () => {
    const bp = getBlueprintById('blueprint-arr-stack-openebs-rwx')!;
    const nfs = getBlueprintById('blueprint-arr-stack-nfs')!;
    const val = validateWafflePipeline(bp);
    assert.equal(val.valid, true);
    assert.equal(val.stagesCount, 5);
    assert.equal(val.stepsCount, 11);
    assert.equal(bp.settings?.defaultStorageClass, 'openebs-hostpath');

    assert.equal(collectOwnKeys(bp, 'values').length, 0, '*arr OpenEBS RWX blueprint must not use values:');
    assert.equal(collectOwnKeys(bp, 'healthChecks').length, 0, 'healthChecks (plural) is not a schema field');
    for (const step of allSteps(bp)) {
      if (step.healthCheck) {
        assert.ok(
          ['podReady', 'storageClass'].includes(step.healthCheck.type ?? ''),
          `Step "${step.id}" uses an unimplemented healthCheck type`
        );
      }
    }
    assert.deepEqual(interpolationsOutsideKeys(bp), []);

    // Same shared helper as slice B, so stage/step shape is identical…
    assert.deepEqual(
      bp.stages.map((s) => s.id),
      nfs.stages.map((s) => s.id)
    );
    assert.deepEqual(
      allSteps(bp).map((s) => s.id),
      allSteps(nfs).map((s) => s.id)
    );
    // …and the trap is inventing a second class: slice C deliberately
    // reuses the SAME nfs-csi class — only the backing differs (in-cluster
    // NFS server, not the Axonwall export), which is prose, not a class.
    const prowlarr = allSteps(bp).find((s) => s.id === 'prowlarr')!;
    assert.equal(prowlarr.set?.['persistence.data.storageClass'], 'nfs-csi');
    assert.equal(prowlarr.healthCheck?.name, 'nfs-csi');
    assert.match(must(bp.stages[0]).description ?? '', /IN-CLUSTER NFS server/);
    assert.match(must(nfs.stages[0]).description ?? '', /Axonwall NFS export/);
  });

  it('validates the Authelia blueprint (slice D)', () => {
    const bp = getBlueprintById('blueprint-authelia')!;
    const val = validateWafflePipeline(bp);
    assert.equal(val.valid, true);
    assert.equal(val.stagesCount, 1);
    assert.equal(val.stepsCount, 1);
    assert.equal(bp.settings?.defaultStorageClass, 'openebs-hostpath');

    assert.equal(collectOwnKeys(bp, 'values').length, 0, 'Authelia blueprint must not use values:');
    assert.equal(collectOwnKeys(bp, 'healthChecks').length, 0, 'healthChecks (plural) is not a schema field');
    // Sole allowlisted non-secret interpolation (slice F): exactly the
    // five ${AUTHELIA_DOMAIN} set: values, nothing else outside keys:.
    assert.deepEqual(interpolationsOutsideKeys(bp).sort(), [
      '${AUTHELIA_DOMAIN}',
      '*.${AUTHELIA_DOMAIN}',
      'auth.${AUTHELIA_DOMAIN}',
      'https://auth.${AUTHELIA_DOMAIN}',
      'https://media.${AUTHELIA_DOMAIN}/sso/OID/redirect/authelia',
    ]);

    const step = must(must(bp.stages[0]).steps[0]);
    assert.equal(step?.id, 'authelia');
    assert.equal(step?.chart, 'authelia');
    assert.equal(step?.healthCheck?.type, 'podReady');
    // 61 set: entries (official chart 0.11.23, app 4.39.24, vendored).
    assert.equal(Object.keys(step.set ?? {}).length, 61);
    // Domain is operator-supplied, never baked-in example.com.
    assert.equal(step?.set?.['configMap.session.cookies[0]?.domain'], '${AUTHELIA_DOMAIN}');
    assert.equal(step?.set?.['configMap.session.cookies[0]?.default_redirection_url'], 'https://auth.${AUTHELIA_DOMAIN}');
    assert.equal(step?.set?.['configMap.access_control.rules[0]?.domain'], 'auth.${AUTHELIA_DOMAIN}');
    assert.equal(step?.set?.['configMap.access_control.rules[1]?.domain'], '*.${AUTHELIA_DOMAIN}');
    assert.equal(
      step.set?.['configMap.identity_providers.oidc.clients[0].redirect_uris[0]'],
      'https://media.${AUTHELIA_DOMAIN}/sso/OID/redirect/authelia'
    );
    assert.ok(!mentionsExampleHost(JSON.stringify(step.set)), 'no example.com may remain in Authelia set:');
    // Postgres storage on Supabase; the operator creates the db + role first.
    assert.equal(step?.set?.['configMap.storage.postgres.database'], 'authelia');
    assert.equal(
      step.set?.['configMap.storage.postgres.address'],
      'tcp://supabase-postgres.supabase.svc.cluster.local:5432'
    );
    // Secrets only via pipeline keys: — two secrets, every literal a
    // fail-closed ${...} env ref (multi-line values are shell-env only).
    assert.equal(bp.keys?.secrets?.length, 2);
    assert.deepEqual(
      bp.keys?.secrets?.map((s) => s.name),
      ['authelia-secrets', 'authelia-users']
    );
    for (const secret of bp.keys?.secrets ?? []) {
      assert.ok(
        Object.values(secret.literals ?? {}).every((v) => /^\$\{[A-Z_]+}$/.test(v)),
        `Secret "${secret.name}" literals must all be \${...} env refs`
      );
    }
  });

  it('pins *arr chart versions and leaves vendored charts unversioned', () => {
    for (const id of ['blueprint-arr-stack-nfs', 'blueprint-arr-stack-openebs-rwx']) {
      const steps = allSteps(getBlueprintById(id)!);
      const appTemplate = steps.filter(
        (step) => step.chart === 'oci://ghcr.io/bjw-s-labs/helm/app-template'
      );
      // 9 app-template steps: prowlarr, qbittorrent, sonarr, radarr,
      // lidarr, recyclarr, jellyfin, bazarr, jellystat.
      assert.equal(appTemplate.length, 9, `${id} app-template step count`);
      for (const step of appTemplate) {
        assert.equal(step.version, '5.3.0', `${id} step "${step.id}" must pin app-template 5.3.0`);
      }
      const seerr = steps.filter((step) => step.chart === 'oci://ghcr.io/seerr-team/seerr/seerr-chart');
      assert.equal(seerr.length, 1, `${id} seerr step count`);
      assert.equal(seerr[0]?.version, '3.11.1', `${id} seerr must pin seerr-chart 3.11.1`);
      // The local openebs chart is not version-pinned.
      assert.equal(steps.find((step) => step.id === 'openebs')?.version, undefined);
    }
    // Vendored charts are pinned by content: no version: on their steps.
    for (const id of ['blueprint-nextjs-supabase', 'blueprint-authelia', 'blueprint-supabase']) {
      for (const step of allSteps(getBlueprintById(id)!)) {
        assert.equal(step.version, undefined, `${id} step "${step.id}" is vendored/local and must not carry version:`);
      }
    }
  });

  it('dry-runs the *arr NFS blueprint via WaffleRunner', async () => {
    const runner = new WaffleRunner(process.cwd());
    const bp = getBlueprintById('blueprint-arr-stack-nfs')!;

    const runResult = await runner.executePipeline({
      sourceId: 'blueprint-test-arr-nfs',
      pipeline: bp,
      baseDir: process.cwd(),
      dryRun: true,
    });

    assert.equal(runResult.status, 'completed');
    assert.equal(runResult.totalSteps, 11);
    assert.equal(runResult.completedSteps, 11);
    assert.equal(runResult.failedSteps, 0);

    // The runner emits the chart version pin as helm --version: 9
    // app-template steps at 5.3.0, Seerr at 3.11.1, and no --version for
    // the unpinned local openebs step.
    const executing = Object.values(runResult.stages)
      .flatMap((stage) => Object.values(stage.steps))
      .flatMap((step) => step.logs)
      .filter((line) => line.includes('Executing: helm'));
    assert.equal(executing.length, 11);
    assert.equal(executing.filter((line) => line.includes('--version 5.3.0')).length, 9);
    assert.equal(executing.filter((line) => line.includes('--version 3.11.1')).length, 1);
    const openebsLine = executing.find((line) => line.includes('[openebs]'));
    assert.ok(openebsLine, 'openebs executing line present');
    assert.ok(!openebsLine.includes('--version'), 'unpinned step must not emit --version');
  });

  it('dry-runs the *arr OpenEBS RWX blueprint via WaffleRunner', async () => {
    const runner = new WaffleRunner(process.cwd());
    const bp = getBlueprintById('blueprint-arr-stack-openebs-rwx')!;

    const runResult = await runner.executePipeline({
      sourceId: 'blueprint-test-arr-openebs-rwx',
      pipeline: bp,
      baseDir: process.cwd(),
      dryRun: true,
    });

    assert.equal(runResult.status, 'completed');
    assert.equal(runResult.totalSteps, 11);
    assert.equal(runResult.completedSteps, 11);
    assert.equal(runResult.failedSteps, 0);
  });

  it('dry-runs the Authelia blueprint via WaffleRunner', async () => {
    const runner = new WaffleRunner(process.cwd());
    const bp = getBlueprintById('blueprint-authelia')!;
    const previous = process.env.AUTHELIA_DOMAIN;
    process.env.AUTHELIA_DOMAIN = 'home.arpa';
    try {
      const runResult = await runner.executePipeline({
        sourceId: 'blueprint-test-authelia',
        pipeline: bp,
        baseDir: process.cwd(),
        dryRun: true,
      });

      assert.equal(runResult.status, 'completed');
      assert.equal(runResult.totalSteps, 1);
      assert.equal(runResult.completedSteps, 1);
      assert.equal(runResult.failedSteps, 0);
      // ${AUTHELIA_DOMAIN} was interpolated into the helm argv: the real
      // domain is present, the placeholder and example.com are not.
      const logs = Object.values(runResult.stages)
        .flatMap((stage) => Object.values(stage.steps))
        .flatMap((step) => step.logs)
        .join('\n');
      assert.ok(logs.includes('configMap.session.cookies[0].domain=home.arpa'));
      assert.ok(
        logs
          .split(/\s+/)
          .some(
            (tok) =>
              tok ===
              'configMap.identity_providers.oidc.clients[0].redirect_uris[0]=https://media.home.arpa/sso/OID/redirect/authelia'
          )
      );
      assert.ok(!logs.includes('${AUTHELIA_DOMAIN}'));
      assert.ok(!mentionsExampleHost(logs));
    } finally {
      if (previous === undefined) delete process.env.AUTHELIA_DOMAIN;
      else process.env.AUTHELIA_DOMAIN = previous;
    }
  });

  it('fails Authelia dry-run closed when AUTHELIA_DOMAIN is unset or a placeholder', async () => {
    // Interpolation runs in dry-run too (unlike secret provisioning): a
    // simulated run must not green-light a missing/placeholder domain.
    const runner = new WaffleRunner(process.cwd());
    const bp = getBlueprintById('blueprint-authelia')!;
    const previous = process.env.AUTHELIA_DOMAIN;
    try {
      for (const bad of [undefined, '', 'change_me', 'example.com', 'auth.example.com']) {
        if (bad === undefined) delete process.env.AUTHELIA_DOMAIN;
        else process.env.AUTHELIA_DOMAIN = bad;
        const runResult = await runner.executePipeline({
          sourceId: 'blueprint-test-authelia-domain-gate',
          pipeline: bp,
          baseDir: process.cwd(),
          dryRun: true,
        });
        assert.equal(runResult.status, 'failed', `AUTHELIA_DOMAIN=${String(bad)} must fail closed`);
        assert.equal(runResult.failedSteps, 1);
        const error = must(must(runResult.stages['10-authelia']).steps.authelia).error ?? '';
        assert.match(error, /AUTHELIA_DOMAIN|change_me|example\.com/);
      }
    } finally {
      if (previous === undefined) delete process.env.AUTHELIA_DOMAIN;
      else process.env.AUTHELIA_DOMAIN = previous;
    }
  });

  it('interpolates ${VAR} in step domain and set values, fail-closed', async () => {
    const runner = new WaffleRunner(process.cwd());
    const pipeline: WafflePipeline = {
      metadata: { name: 'interp-test' },
      settings: { rollbackOnFailure: false },
      stages: [
        {
          id: '00-apps',
          name: 'Apps',
          steps: [
            {
              id: 'app',
              name: 'App',
              chart: 'oci://example.invalid/chart',
              domain: 'app.${VOW_TEST_DOMAIN}',
              set: { 'ingress.host': 'app.${VOW_TEST_DOMAIN}', replicas: 2 },
            },
          ],
        },
      ],
    };
    const previous = process.env.VOW_TEST_DOMAIN;
    try {
      process.env.VOW_TEST_DOMAIN = 'home.arpa';
      const ok = await runner.executePipeline({
        sourceId: 'interp-ok',
        pipeline,
        baseDir: process.cwd(),
        dryRun: true,
      });
      assert.equal(ok.status, 'completed');
      assert.deepEqual(ok.deployedDomains, [
        { name: 'App', domain: 'app.home.arpa', url: 'https://app.home.arpa' },
      ]);
      const logs = must(must(ok.stages['00-apps']).steps.app).logs.join('\n');
      assert.ok(logs.includes('ingress.host=app.home.arpa'));
      assert.ok(!logs.includes('${VOW_TEST_DOMAIN}'));

      delete process.env.VOW_TEST_DOMAIN;
      const missing = await runner.executePipeline({
        sourceId: 'interp-missing',
        pipeline,
        baseDir: process.cwd(),
        dryRun: true,
      });
      assert.equal(missing.status, 'failed');
      assert.match(must(must(missing.stages['00-apps']).steps.app).error ?? '', /VOW_TEST_DOMAIN/);
    } finally {
      if (previous === undefined) delete process.env.VOW_TEST_DOMAIN;
      else process.env.VOW_TEST_DOMAIN = previous;
    }
  });

  it('dry-runs the standalone Supabase blueprint via WaffleRunner', async () => {
    const runner = new WaffleRunner(process.cwd());
    const bp = getBlueprintById('blueprint-supabase')!;

    const runResult = await runner.executePipeline({
      sourceId: 'blueprint-test-supabase',
      pipeline: bp,
      baseDir: process.cwd(),
      dryRun: true,
    });

    assert.equal(runResult.status, 'completed');
    assert.equal(runResult.totalSteps, 2);
    assert.equal(runResult.completedSteps, 2);
    assert.equal(runResult.failedSteps, 0);
    const logs = Object.values(runResult.stages)
      .flatMap((stage) => Object.values(stage.steps))
      .flatMap((step) => step.logs)
      .join('\n');
    assert.ok(logs.includes('deployment.db.fullnameOverride=supabase-postgres'));
    assert.ok(logs.includes('namespace="supabase"'));
  });

  it('validates canonical ecosystem waffle.yaml in charts directory if present', async () => {
    const chartsWaffle = '/home/thoth/billama/charts/waffle.yaml';
    if (fs.existsSync(chartsWaffle)) {
      const { pipeline } = await loadWafflePipeline('/home/thoth/billama/charts');
      assert.equal(pipeline.metadata.name, 'billama-datacenter-ecosystem');
      const val = validateWafflePipeline(pipeline, '/home/thoth/billama/charts');
      assert.equal(val.valid, true, 'Master ecosystem waffle.yaml should be valid');
      assert.equal(val.stagesCount, 4);
      assert.equal(val.stepsCount, 11);
    }
  });

  it('simulates pipeline execution in dry-run mode via WaffleRunner', async () => {
    const runner = new WaffleRunner(process.cwd());
    const bp = getBlueprintById('blueprint-nextjs-supabase')!;

    const events: string[] = [];
    runner.on('start', () => events.push('start'));
    runner.on('stage_start', (d) => events.push(`stage_start:${d.stageId}`));
    runner.on('step_start', (d) => events.push(`step_start:${d.stepId}`));
    runner.on('step_complete', (d) => events.push(`step_complete:${d.stepId}`));
    runner.on('stage_complete', (d) => events.push(`stage_complete:${d.stageId}`));
    runner.on('finish', () => events.push('finish'));

    const runResult = await runner.executePipeline({
      sourceId: 'blueprint-test',
      pipeline: bp,
      baseDir: process.cwd(),
      dryRun: true,
    });

    assert.equal(runResult.status, 'completed');
    assert.equal(runResult.totalSteps, 3);
    assert.equal(runResult.completedSteps, 3);
    assert.equal(runResult.failedSteps, 0);
    assert.ok(events.includes('start'));
    assert.ok(events.includes('finish'));
    assert.ok(events.includes('stage_start:00-storage-foundation'));
    assert.ok(events.includes('step_start:openebs'));
  });

  it('records and retrieves execution history via WaffleRunHistory', async () => {
    const history = new WaffleRunHistory(process.cwd());
    const runner = new WaffleRunner(process.cwd());
    const bp = getBlueprintById('blueprint-python-mongodb')!;

    const run = await runner.executePipeline({
      sourceId: 'history-test',
      pipeline: bp,
      baseDir: process.cwd(),
      dryRun: true,
    });

    const recorded = await history.getRun(run.runId);
    assert.ok(recorded, 'Run should be recorded in history');
    assert.equal(recorded?.runId, run.runId);
    assert.equal(recorded?.status, 'completed');
  });

  it('detects OpenEBS step during execution and avoids failing on immutable fields', async () => {
    const runner = new WaffleRunner(projectRoot);
    const pipeline: WafflePipeline = {
      metadata: { name: 'test-openebs-detect' },
      stages: [
        {
          id: 'storage-stage',
          name: 'Storage',
          steps: [
            {
              id: 'openebs',
              name: 'OpenEBS LocalPV Provisioner',
              chart: '/root/charts/openebs',
              namespace: 'openebs',
              createNamespace: true,
            },
          ],
        },
      ],
    };

    const runResult = await runner.executePipeline({
      sourceId: 'openebs-detect-test',
      pipeline,
      baseDir: projectRoot,
      dryRun: true,
    });

    if (runResult.status !== 'completed') {
      console.error('Waffle test failure stages:', JSON.stringify(runResult.stages, null, 2));
    }
    assert.equal(runResult.status, 'completed');
    assert.equal(runResult.completedSteps, 1);
    assert.equal(runResult.failedSteps, 0);
  });

  it('parses and validates git source configuration in builds.targets', () => {
    const yamlWithGit = `
apiVersion: waffle.dev/v1
kind: WafflePipeline
metadata:
  name: git-build-test
preflight:
  storage:
    requireStorageClass: local-path
builds:
  registry: "localhost:5001"
  targets:
    - name: simple-git
      context: ../simple
      git: "https://github.com/example/simple.git"
      image: test/simple
      tag: "1.0.0"
    - name: detailed-git
      context: ../detailed/app
      git:
        repo: "git@github.com:example/detailed.git"
        branch: "develop"
        tag: "v1.2.3"
        dir: "../detailed"
        depth: 1
        submodules: true
      image: test/detailed
      tag: latest
stages:
  - id: 00-base
    name: "Base"
    steps:
      - id: app
        name: "App"
        chart: ./app
`;
    const pipeline = parseWaffleYaml(yamlWithGit);
    assert.equal(pipeline.builds?.targets?.length, 2);
    
    const target1 = pipeline.builds?.targets?.[0];
    assert.equal(target1?.name, 'simple-git');
    assert.equal(target1?.git, 'https://github.com/example/simple.git');

    const target2 = pipeline.builds?.targets?.[1];
    assert.equal(target2?.name, 'detailed-git');
    assert.equal(typeof target2?.git, 'object');
    if (typeof target2?.git === 'object') {
      assert.equal(target2.git.repo, 'git@github.com:example/detailed.git');
      assert.equal(target2.git.branch, 'develop');
      assert.equal(target2.git.depth, 1);
      assert.equal(target2.git.submodules, true);
    }
  });

  it('refuses to provision secrets from unset env vars or placeholder values', async () => {
    // provisionSecrets is private; this view declares exactly the surface
    // the test drives (the unknown hop is the standard private-access
    // workaround — the signature itself is the real one, checked above).
    interface RunnerSecretProvisioning {
      provisionSecrets(secrets: WaffleSecretKey[], defaultNamespace: string, dryRun?: boolean): Promise<void>;
    }
    const runner = new WaffleRunner(process.cwd()) as unknown as RunnerSecretProvisioning;
    const saved = { ...process.env };
    try {
      delete process.env.WAFFLE_TEST_UNSET_PW;
      await assert.rejects(
        runner.provisionSecrets([{ name: 's', literals: { PW: 'x:${WAFFLE_TEST_UNSET_PW}@h' } }], 'default', false),
        /WAFFLE_TEST_UNSET_PW/
      );
      process.env.WAFFLE_TEST_PH = 'supabase_datacenter_master_password_change_me';
      await assert.rejects(
        runner.provisionSecrets([{ name: 's', literals: { PW: '${WAFFLE_TEST_PH}' } }], 'default', false),
        /change_me/
      );
    } finally {
      process.env = saved;
    }
  });
});

describe('redactHelmDisplayArgs (bug-hunt Batch A5 follow-up)', () => {
  it('redacts sensitive --set values and leaves others alone', () => {
    const out = redactHelmDisplayArgs([
      'upgrade', 'rel', 'chart',
      '--set', 'password=hunter2',
      '--set', 'replicas=3',
      '--set=image.tag=v1',
      '--set-string', 'apiKey=sekrit',
    ]);
    assert.deepEqual(out, [
      'upgrade', 'rel', 'chart',
      '--set', 'password=[redacted]',
      '--set', 'replicas=3',
      '--set=image.tag=v1',
      '--set-string', 'apiKey=[redacted]',
    ]);
  });
});
