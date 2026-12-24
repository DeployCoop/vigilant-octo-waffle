/**
 * KEDA studio tests (Phase 2).
 *
 * The old studio returned three hardcoded ScaledObjects and ran a
 * synthetic loop that invented latencies and reported scale-to-zero
 * from a config value. These tests pin the replacement contract:
 * ScaledObjects come from real CRs (or an explicit "KEDA not
 * installed" error), replica counts are read live, the load test runs
 * a real ephemeral loader pod whose measurements are parsed from its
 * logs, virtualUsers shapes the loader, scale-to-zero is observed,
 * and latencies are null when nothing was measured. No-cluster and
 * no-KEDA are ClusterUnavailableError, never seeded rows. All cluster
 * access goes through the injectable `run` seam (stubbed kubectl
 * argv); nothing here touches a real cluster.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { validateCommand } from '../executor.js';
import {
  assertDnsSubdomainName,
  assertLoaderUrl,
  buildLoaderPodManifest,
  buildLoaderScript,
  executeSyntheticLoad,
  listScaledObjects,
  loaderEnvVars,
  KEDA_LOADER_IMAGE,
  KEDA_NOT_INSTALLED_MESSAGE,
  type KedaDeps,
  type SyntheticLoadConfig,
} from '../keda.js';
import { parseYaml } from '../yaml.js';
import { ClusterUnavailableError } from '../errors.js';
import type { CommandWaitResult } from '../executor.js';
import { must } from './helpers.js';

function result(stdout: string, code = 0, stderr = ''): CommandWaitResult {
  return {
    code,
    status: code === 0 ? 'completed' : 'failed',
    logs: [],
    stdout,
    stderr,
    taskId: 'test-task',
  };
}

function scaledObjectFixture(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const base: Record<string, unknown> = {
    apiVersion: 'keda.sh/v1alpha1',
    kind: 'ScaledObject',
    metadata: { name: 'nextcloud-background-scaler', namespace: 'nextcloud' },
    spec: {
      scaleTargetRef: { name: 'nextcloud-worker', kind: 'Deployment' },
      pollingInterval: 30,
      cooldownPeriod: 300,
      minReplicaCount: 0,
      maxReplicaCount: 10,
      triggers: [
        {
          type: 'redis',
          metadata: { address: 'redis:6379', listName: 'arq:llm', listLength: '5' },
        },
      ],
    },
    status: {
      conditions: [
        { type: 'Ready', status: 'True' },
        { type: 'Active', status: 'True' },
      ],
    },
  };
  return { ...base, ...overrides };
}

function summaryLogs(summary: Record<string, unknown>): string {
  return `pod logs line 1\nVOW_KEDA_SUMMARY ${JSON.stringify(summary)}\n`;
}

const SUMMARY = {
  totalRequests: 100,
  successfulRequests: 98,
  failedRequests: 2,
  avgLatencyMs: 12.3,
  p95LatencyMs: 45.6,
  perSecond: [10, 20, 30, 25, 15],
};

interface StubOptions {
  scaledObjects?: unknown[];
  crdMissing?: boolean;
  service?: Record<string, unknown> | null;
  /** Replica values consumed in call order by workload reads; the last repeats. */
  replicas?: number[];
  workloadMissing?: boolean;
  podPhase?: string;
  podLogs?: string;
  podDisappears?: boolean;
}

interface Stub {
  deps: KedaDeps;
  calls: string[][];
  sleepCalls: number[];
  /** Manifest YAML passed to `kubectl apply -f -` for the loader pod. */
  applyInputs: string[];
}

function stubKeda(opts: StubOptions = {}): Stub {
  const calls: string[][] = [];
  const sleepCalls: number[] = [];
  const applyInputs: string[] = [];
  const replicas = opts.replicas ?? [1];
  let replicaIdx = 0;
  const nextReplica = (): number => replicas[Math.min(replicaIdx++, replicas.length - 1)] ?? 1;
  const items = opts.scaledObjects ?? [scaledObjectFixture()];

  const run: NonNullable<KedaDeps['run']> = async (command, args, options) => {
    calls.push([command, ...args]);
    if (command === 'kubectl' && args[0] === 'get' && args[1] === 'crd') {
      if (opts.crdMissing) {
        return result(
          '',
          1,
          'Error from server (NotFound): customresourcedefinitions.apiextensions.k8s.io "scaledobjects.keda.sh" not found'
        );
      }
      return result('{}');
    }
    if (command === 'kubectl' && args[0] === 'get' && args[1] === 'scaledobjects') {
      return result(JSON.stringify({ items }));
    }
    if (
      command === 'kubectl' &&
      args[0] === 'get' &&
      (args[1] === 'deployment' || args[1] === 'statefulset')
    ) {
      if (opts.workloadMissing) {
        return result('', 1, `Error from server (NotFound): ${args[1]}s.apps "${args[2]}" not found`);
      }
      const r = nextReplica();
      return result(JSON.stringify({ spec: { replicas: r }, status: { replicas: r } }));
    }
    if (command === 'kubectl' && args[0] === 'get' && args[1] === 'svc') {
      if (opts.service === null) {
        return result('', 1, `Error from server (NotFound): services "${args[2]}" not found`);
      }
      return result(JSON.stringify(opts.service ?? { spec: { ports: [{ port: 80 }] } }));
    }
    if (command === 'kubectl' && args[0] === 'apply') {
      applyInputs.push((options as { input?: unknown }).input as string);
      return result('pod/vow-keda-load created');
    }
    if (command === 'kubectl' && args[0] === 'get' && args[1] === 'pod') {
      if (opts.podDisappears) {
        return result('', 1, `Error from server (NotFound): pods "${args[2]}" not found`);
      }
      return result(JSON.stringify({ status: { phase: opts.podPhase ?? 'Succeeded' } }));
    }
    if (command === 'kubectl' && args[0] === 'logs') {
      return result(opts.podLogs ?? summaryLogs(SUMMARY));
    }
    if (command === 'kubectl' && args[0] === 'delete') {
      return result('');
    }
    throw new Error(`unexpected stub call: ${command} ${args.join(' ')}`);
  };

  return {
    deps: {
      probeCluster: async () => true,
      run,
      sleep: async (ms) => {
        sleepCalls.push(ms);
      },
      projectRoot: '/tmp',
    },
    calls,
    sleepCalls,
    applyInputs,
  };
}

const BASE_CONFIG: SyntheticLoadConfig = {
  targetWorkload: 'nextcloud-worker',
  virtualUsers: 25,
  durationSeconds: 5,
  targetRps: 250,
  pattern: 'SPIKE',
};

describe('listScaledObjects', () => {
  it('throws ClusterUnavailableError with no cluster and makes no kubectl call', async () => {
    const stub = stubKeda();
    const deps: KedaDeps = { ...stub.deps, probeCluster: async () => false };
    await assert.rejects(listScaledObjects(deps), ClusterUnavailableError);
    assert.deepEqual(stub.calls, []);
  });

  it('throws ClusterUnavailableError "KEDA not installed" when the CRD is absent', async () => {
    const stub = stubKeda({ crdMissing: true });
    await assert.rejects(listScaledObjects(stub.deps), (err: unknown) => {
      assert.ok(err instanceof ClusterUnavailableError);
      assert.equal((err as Error).message, KEDA_NOT_INSTALLED_MESSAGE);
      return true;
    });
    // The CRD check ran; the ScaledObject list never did.
    assert.ok(stub.calls.some((c) => c[1] === 'get' && c[2] === 'crd'));
    assert.ok(!stub.calls.some((c) => c[2] === 'scaledobjects'));
  });

  it('maps a real redis ScaledObject CR with a live replica count', async () => {
    const stub = stubKeda({ replicas: [2] });
    const objects = await listScaledObjects(stub.deps);
    assert.equal(objects.length, 1);
    const obj = objects[0];
    assert.equal(obj?.id, 'nextcloud/nextcloud-background-scaler');
    assert.equal(obj?.name, 'nextcloud-background-scaler');
    assert.equal(obj?.namespace, 'nextcloud');
    assert.equal(obj?.targetWorkload, 'nextcloud-worker');
    assert.equal(obj?.minReplicas, 0);
    assert.equal(obj?.maxReplicas, 10);
    assert.equal(obj?.currentReplicas, 2);
    assert.equal(obj?.triggerType, 'redis_queue');
    assert.equal(obj?.triggerMetadata.threshold, '5');
    // A ScaledObject CR carries no live metric value — null, not invented.
    assert.equal(obj?.triggerMetadata.currentValue, null);
    assert.equal(obj?.status, 'Active');
    assert.ok(
      stub.calls.some((c) => c.join(' ') === 'kubectl get scaledobjects -A -o json')
    );
  });

  it('returns an honest empty list when KEDA is installed but no ScaledObjects exist', async () => {
    const stub = stubKeda({ scaledObjects: [] });
    assert.deepEqual(await listScaledObjects(stub.deps), []);
  });

  it('maps trigger kinds honestly, with unknown kinds as "other"', async () => {
    const objects = [
      scaledObjectFixture(),
      scaledObjectFixture({
        metadata: { name: 'keycloak-http-scaler', namespace: 'keycloak' },
        spec: {
          scaleTargetRef: { name: 'keycloak', kind: 'Deployment' },
          minReplicaCount: 1,
          maxReplicaCount: 8,
          triggers: [
            {
              type: 'prometheus',
              metadata: { metricName: 'traefik_entrypoint_requests_total', threshold: '100' },
            },
          ],
        },
      }),
      scaledObjectFixture({
        metadata: { name: 'pg-scaler', namespace: 'postgres' },
        spec: {
          scaleTargetRef: { name: 'postgres-read-replica', kind: 'StatefulSet' },
          minReplicaCount: 1,
          maxReplicaCount: 5,
          triggers: [
            { type: 'postgresql', metadata: { targetQueryValue: '75' } },
          ],
        },
      }),
      scaledObjectFixture({
        metadata: { name: 'nightly-scaler', namespace: 'default' },
        spec: {
          scaleTargetRef: { name: 'nightly-job', kind: 'Deployment' },
          minReplicaCount: 0,
          maxReplicaCount: 2,
          triggers: [{ type: 'cron', metadata: { timezone: 'UTC', start: '0 0 * * *', end: '0 6 * * *' } }],
        },
      }),
      scaledObjectFixture({
        metadata: { name: 'cpu-scaler', namespace: 'default' },
        spec: {
          scaleTargetRef: { name: 'cpu-work', kind: 'Deployment' },
          minReplicaCount: 1,
          maxReplicaCount: 4,
          triggers: [{ type: 'cpu', metadata: { value: '50' } }],
        },
      }),
      scaledObjectFixture({
        metadata: { name: 'prom-scaler', namespace: 'default' },
        spec: {
          scaleTargetRef: { name: 'prom-work', kind: 'Deployment' },
          minReplicaCount: 1,
          maxReplicaCount: 4,
          triggers: [
            {
              type: 'prometheus',
              metadata: { metricName: 'http_requests_total', threshold: '50' },
            },
          ],
        },
      }),
    ];
    const stub = stubKeda({ scaledObjects: objects });
    const listed = await listScaledObjects(stub.deps);
    const byName = new Map(listed.map((o) => [o.name, o]));
    assert.equal(byName.get('nextcloud-background-scaler')?.triggerType, 'redis_queue');
    assert.equal(byName.get('keycloak-http-scaler')?.triggerType, 'traefik_rps');
    assert.equal(byName.get('keycloak-http-scaler')?.triggerMetadata.threshold, '100');
    assert.equal(byName.get('pg-scaler')?.triggerType, 'postgres_connections');
    assert.equal(byName.get('nightly-scaler')?.triggerType, 'cron_schedule');
    // cpu and a non-Traefik prometheus metric are 'other', not misclassified.
    assert.equal(byName.get('cpu-scaler')?.triggerType, 'other');
    assert.equal(byName.get('prom-scaler')?.triggerType, 'other');
  });

  it('reports currentReplicas null when the target workload is gone', async () => {
    const stub = stubKeda({ workloadMissing: true });
    const objects = await listScaledObjects(stub.deps);
    assert.equal(objects[0]?.currentReplicas, null);
  });

  it('maps the Paused condition to status Paused', async () => {
    const paused = scaledObjectFixture({
      status: { conditions: [{ type: 'Paused', status: 'True' }] },
    });
    const stub = stubKeda({ scaledObjects: [paused] });
    const objects = await listScaledObjects(stub.deps);
    assert.equal(objects[0]?.status, 'Paused');
  });
});

describe('executeSyntheticLoad', () => {
  it('throws ClusterUnavailableError with no cluster and creates no loader pod', async () => {
    const stub = stubKeda();
    const deps: KedaDeps = { ...stub.deps, probeCluster: async () => false };
    await assert.rejects(executeSyntheticLoad(BASE_CONFIG, deps), ClusterUnavailableError);
    assert.deepEqual(stub.applyInputs, []);
  });

  it('throws "KEDA not installed" when the CRD is absent', async () => {
    const stub = stubKeda({ crdMissing: true });
    await assert.rejects(executeSyntheticLoad(BASE_CONFIG, stub.deps), (err: unknown) => {
      assert.ok(err instanceof ClusterUnavailableError);
      assert.match((err as Error).message, /KEDA is not installed/);
      return true;
    });
  });

  it('returns null for an unknown workload and never creates a loader pod', async () => {
    const stub = stubKeda();
    const result = await executeSyntheticLoad(
      { ...BASE_CONFIG, targetWorkload: 'no-such-workload' },
      stub.deps
    );
    assert.equal(result, null);
    assert.deepEqual(stub.applyInputs, []);
  });

  it('runs the loader pod and reports measured counts, latencies and observed scaling', async () => {
    // Replica reads in order: initial 1, tick-0 sample 1, settle read 0.
    const stub = stubKeda({ replicas: [1, 1, 0] });
    const result = await executeSyntheticLoad(BASE_CONFIG, stub.deps);
    assert.ok(result);
    assert.equal(result.targetWorkload, 'nextcloud-worker');
    assert.equal(result.totalRequests, 100);
    assert.equal(result.successfulRequests, 98);
    assert.equal(result.failedRequests, 2);
    assert.equal(result.avgLatencyMs, 12.3);
    assert.equal(result.p95LatencyMs, 45.6);
    assert.equal(result.peakRps, 30);
    assert.equal(result.initialReplicas, 1);
    assert.equal(result.peakReplicas, 1);
    // Replicas actually read 0 during the settle poll: observed, not config-derived.
    assert.equal(result.scaleToZeroVerified, true);
    assert.equal(result.replicaScalingHistory.length, 5);
    assert.deepEqual(
      result.replicaScalingHistory.map((h) => h.currentRps),
      [10, 20, 30, 25, 15]
    );
    assert.deepEqual(
      result.replicaScalingHistory.map((h) => h.second),
      [1, 2, 3, 4, 5]
    );

    // The loader pod was created from a Pod manifest over stdin, with
    // the curl image, the target Service URL and the load parameters
    // as pod environment fields; the script itself is a constant that
    // reads $VOW_*.
    assert.equal(stub.applyInputs.length, 1);
    const pod = parseYaml<Record<string, unknown>>(must(stub.applyInputs[0]));
    assert.equal(pod.kind, 'Pod');
    assert.equal(pod.apiVersion, 'v1');
    const metadata = pod.metadata as Record<string, unknown>;
    assert.match(metadata.name as string, /^vow-keda-load-/);
    assert.equal(metadata.namespace, 'nextcloud');
    const spec = pod.spec as Record<string, unknown>;
    assert.equal(spec.restartPolicy, 'Never');
    const containers = spec.containers as Array<Record<string, unknown>>;
    assert.equal(containers.length, 1);
    assert.equal(containers[0]?.name, 'loader');
    assert.equal(containers[0]?.image, KEDA_LOADER_IMAGE);
    const command = must(containers[0]).command as string[];
    assert.deepEqual(command.slice(0, 2), ['sh', '-c']);
    const script = must(command[2]);
    assert.match(script, /"\$VOW_URL"/);
    assert.match(script, /\$i -le \$VOW_VU/);
    assert.match(script, /VOW_KEDA_SUMMARY/);
    assert.ok(!must(script).includes('\n'));
    assert.deepEqual(containers[0]?.env, [
      { name: 'VOW_URL', value: 'http://nextcloud-worker.nextcloud.svc.cluster.local:80/' },
      { name: 'VOW_VU', value: '25' },
      { name: 'VOW_DURATION', value: '5' },
      { name: 'VOW_INTERVAL', value: '0.100' },
      { name: 'VOW_PATTERN', value: 'SPIKE' },
    ]);
    // The apply call itself carried no values in argv.
    assert.ok(
      stub.calls.some((c) => c[0] === 'kubectl' && c[1] === 'apply' && c[2] === '-f' && c[3] === '-')
    );
    // The ephemeral pod was deleted afterwards.
    assert.ok(stub.calls.some((c) => c[0] === 'kubectl' && c[1] === 'delete' && c[2] === 'pod'));
  });

  it('reports scale-to-zero false after the full 60 s settle window with no zero observed', async () => {
    const stub = stubKeda({ replicas: [1] });
    const result = await executeSyntheticLoad(BASE_CONFIG, stub.deps);
    assert.ok(result);
    assert.equal(result.scaleToZeroVerified, false);
    // 12 settle polls of 5 s each, then stop — the window is bounded.
    assert.equal(stub.sleepCalls.filter((ms) => ms === 5000).length, 12);
  });

  it('does not settle-poll when minReplicas is above zero', async () => {
    const oneMin = scaledObjectFixture({
      spec: {
        scaleTargetRef: { name: 'nextcloud-worker', kind: 'Deployment' },
        minReplicaCount: 1,
        maxReplicaCount: 10,
        triggers: [{ type: 'redis', metadata: { listLength: '5' } }],
      },
    });
    const stub = stubKeda({ scaledObjects: [oneMin], replicas: [2] });
    const result = await executeSyntheticLoad(BASE_CONFIG, stub.deps);
    assert.ok(result);
    assert.equal(result.scaleToZeroVerified, false);
    assert.equal(stub.sleepCalls.filter((ms) => ms === 5000).length, 0);
  });

  it('fails honestly when the workload has no Service to hit', async () => {
    const stub = stubKeda({ service: null });
    await assert.rejects(
      executeSyntheticLoad(BASE_CONFIG, stub.deps),
      /No Service named "nextcloud-worker"/
    );
    assert.deepEqual(stub.applyInputs, []);
  });

  it('fails when the loader pod fails, and still deletes the pod', async () => {
    const stub = stubKeda({ podPhase: 'Failed', podLogs: 'curl: (6) Could not resolve host' });
    await assert.rejects(
      executeSyntheticLoad(BASE_CONFIG, stub.deps),
      /Loader pod .* failed/
    );
    assert.ok(stub.calls.some((c) => c[0] === 'kubectl' && c[1] === 'delete' && c[2] === 'pod'));
  });

  it('fails when the loader pod produces no summary line', async () => {
    const stub = stubKeda({ podLogs: 'some logs, no summary here\n' });
    await assert.rejects(
      executeSyntheticLoad(BASE_CONFIG, stub.deps),
      /no VOW_KEDA_SUMMARY/
    );
  });

  it('reports null latencies when the load produced zero requests', async () => {
    const stub = stubKeda({
      podLogs: summaryLogs({
        totalRequests: 0,
        successfulRequests: 0,
        failedRequests: 0,
        avgLatencyMs: null,
        p95LatencyMs: null,
        perSecond: [0, 0, 0, 0, 0],
      }),
    });
    const result = await executeSyntheticLoad(BASE_CONFIG, stub.deps);
    assert.ok(result);
    assert.equal(result.totalRequests, 0);
    assert.equal(result.avgLatencyMs, null);
    assert.equal(result.p95LatencyMs, null);
    assert.equal(result.peakRps, 0);
  });

  it('loads a StatefulSet target through its own kind and Service port', async () => {
    const pg = scaledObjectFixture({
      metadata: { name: 'postgres-conn-scaler', namespace: 'postgres' },
      spec: {
        scaleTargetRef: { name: 'postgres-read-replica', kind: 'StatefulSet' },
        minReplicaCount: 1,
        maxReplicaCount: 5,
        triggers: [{ type: 'postgresql', metadata: { targetQueryValue: '75' } }],
      },
    });
    const stub = stubKeda({
      scaledObjects: [pg],
      service: { spec: { ports: [{ port: 5432 }] } },
      replicas: [1],
    });
    const result = await executeSyntheticLoad(
      { ...BASE_CONFIG, targetWorkload: 'postgres-read-replica' },
      stub.deps
    );
    assert.ok(result);
    assert.equal(result.initialReplicas, 1);
    assert.equal(stub.applyInputs.length, 1);
    const pod = parseYaml<Record<string, unknown>>(must(stub.applyInputs[0]));
    const spec = pod.spec as Record<string, unknown>;
    const containers = spec.containers as Array<Record<string, unknown>>;
    const env = must(containers[0]).env as Array<Record<string, unknown>>;
    assert.ok(
      env.some(
        (e) => e.name === 'VOW_URL' && e.value === 'http://postgres-read-replica.postgres.svc.cluster.local:5432/'
      )
    );
    const command = must(containers[0]).command as string[];
    assert.deepEqual(command.slice(0, 2), ['sh', '-c']);
    assert.match(must(command[2]), /"\$VOW_URL"/);
    assert.ok(stub.calls.some((c) => c.join(' ').includes('get statefulset postgres-read-replica')));
  });

  it('rejects invalid load configs instead of clamping or inventing', async () => {
    const stub = stubKeda();
    await assert.rejects(
      executeSyntheticLoad({ ...BASE_CONFIG, virtualUsers: 0 }, stub.deps),
      /virtualUsers/
    );
    await assert.rejects(
      executeSyntheticLoad({ ...BASE_CONFIG, durationSeconds: 61 }, stub.deps),
      /durationSeconds/
    );
    await assert.rejects(
      executeSyntheticLoad({ ...BASE_CONFIG, targetRps: 0 }, stub.deps),
      /targetRps/
    );
  });
});

describe('buildLoaderScript', () => {
  const VALID_URL = 'http://x.default.svc.cluster.local:80/';

  it('returns one constant script for every config: no caller input is interpolated', () => {
    const a = buildLoaderScript(
      { targetWorkload: 'x', virtualUsers: 25, durationSeconds: 15, targetRps: 250, pattern: 'CONSTANT' },
      VALID_URL
    );
    const b = buildLoaderScript(
      { targetWorkload: 'y', virtualUsers: 3, durationSeconds: 60, targetRps: 10, pattern: 'SPIKE' },
      'http://y.other.svc.cluster.local:8080/'
    );
    // The script is identical for every run: values travel as pod
    // environment variables (see buildLoaderPodManifest), never as shell code.
    assert.equal(a, b);
    assert.ok(!a.includes('\n'));
    assert.match(a, /\$i -le \$VOW_VU/);
    assert.match(a, /sleep \$VOW_INTERVAL/);
    assert.match(a, /"\$VOW_URL"/);
    assert.match(a, /-v d=\$VOW_DURATION/);
    assert.match(a, /VOW_KEDA_SUMMARY/);
    // Pattern branches are selected in-shell, not interpolated:
    // RAMP staggers starts, SPIKE runs the middle third only.
    assert.match(a, /if \[ "\$VOW_PATTERN" = RAMP \]; then d=\$\(\( \(i-1\)\*VOW_DURATION\/VOW_VU \)\)/);
    assert.match(a, /elif \[ "\$VOW_PATTERN" = SPIKE \]; then d=\$\(\( VOW_DURATION\/3 \)\)/);
    assert.match(a, /if \[ "\$VOW_PATTERN" = SPIKE \]; then e=\$\(\(s\+2\*VOW_DURATION\/3\)\)/);
  });

  it('loaderEnvVars carries the concrete values as name/value pairs', () => {
    const env = loaderEnvVars(
      { targetWorkload: 'x', virtualUsers: 25, durationSeconds: 15, targetRps: 250, pattern: 'CONSTANT' },
      VALID_URL
    );
    // 25 workers / 250 rps = 0.100 s between requests per worker.
    assert.deepEqual(env, [
      { name: 'VOW_URL', value: VALID_URL },
      { name: 'VOW_VU', value: '25' },
      { name: 'VOW_DURATION', value: '15' },
      { name: 'VOW_INTERVAL', value: '0.100' },
      { name: 'VOW_PATTERN', value: 'CONSTANT' },
    ]);
  });

  it('buildLoaderPodManifest carries the env as Pod fields and nothing in argv', () => {
    const manifest = buildLoaderPodManifest(
      { targetWorkload: 'x', virtualUsers: 25, durationSeconds: 15, targetRps: 250, pattern: 'CONSTANT' },
      VALID_URL,
      'vow-keda-load-abc',
      'nextcloud'
    );
    const pod = parseYaml<Record<string, unknown>>(manifest);
    assert.equal(pod.kind, 'Pod');
    assert.deepEqual(pod.metadata, { name: 'vow-keda-load-abc', namespace: 'nextcloud' });
    const spec = pod.spec as Record<string, unknown>;
    assert.equal(spec.restartPolicy, 'Never');
    const containers = spec.containers as Array<Record<string, unknown>>;
    assert.equal(containers.length, 1);
    assert.equal(containers[0]?.image, KEDA_LOADER_IMAGE);
    assert.deepEqual((containers[0]?.command as string[]).slice(0, 2), ['sh', '-c']);
    assert.equal((containers[0]?.command as string[])[2], buildLoaderScript(
      { targetWorkload: 'x', virtualUsers: 25, durationSeconds: 15, targetRps: 250, pattern: 'CONSTANT' },
      VALID_URL
    ));
    assert.deepEqual(containers[0]?.env, loaderEnvVars(
      { targetWorkload: 'x', virtualUsers: 25, durationSeconds: 15, targetRps: 250, pattern: 'CONSTANT' },
      VALID_URL
    ));
    // A hostile namespace fails before any manifest is built.
    assert.throws(
      () =>
        buildLoaderPodManifest(
          { targetWorkload: 'x', virtualUsers: 1, durationSeconds: 5, targetRps: 1, pattern: 'CONSTANT' },
          VALID_URL,
          'vow-keda-load-abc',
          'ns";id;#'
        ),
      /DNS-1123/
    );
  });

  it('rejects a URL carrying shell metacharacters', () => {
    const cfg = {
      targetWorkload: 'x',
      virtualUsers: 25,
      durationSeconds: 15,
      targetRps: 250,
      pattern: 'CONSTANT' as const,
    };
    for (const bad of [
      'http://foo$(id).default.svc.cluster.local:80/',
      'http://x.default.svc.cluster.local:80/";id;#"',
      'http://x.default.svc.cluster.local:80/$(id)',
      'http://x.default.svc.cluster.local:80/`id`',
      'http://x.default.svc.cluster.local:80/ | id',
      'https://x.default.svc.cluster.local:80/',
      'http://X.default.svc.cluster.local:80/',
    ]) {
      assert.throws(() => buildLoaderScript(cfg, bad), /loader target URL/);
      assert.throws(() => loaderEnvVars(cfg, bad), /loader target URL/);
      assert.throws(
        () => buildLoaderPodManifest(cfg, bad, 'vow-keda-load-abc', 'default'),
        /loader target URL/
      );
    }
  });

  it('rejects a workload name carrying shell metacharacters', () => {
    const url = VALID_URL;
    for (const bad of ['foo$(id)', 'foo";id;#"', 'foo`id`', 'foo;id', 'foo bar', 'Foo']) {
      assert.throws(
        () =>
          buildLoaderScript(
            { targetWorkload: bad, virtualUsers: 1, durationSeconds: 5, targetRps: 1, pattern: 'CONSTANT' },
            url
          ),
        /DNS-1123/
      );
    }
    // Empty is the required-check, not the DNS check.
    assert.throws(
      () =>
        buildLoaderScript(
          { targetWorkload: '', virtualUsers: 1, durationSeconds: 5, targetRps: 1, pattern: 'CONSTANT' },
          url
        ),
      /targetWorkload is required/
    );
    assert.doesNotThrow(() => assertDnsSubdomainName('nextcloud-worker', 'targetWorkload'));
    assert.doesNotThrow(() => assertDnsSubdomainName('a.b-c9', 'targetWorkload'));
    assert.throws(() => assertDnsSubdomainName('foo$(id)', 'targetWorkload'), /DNS-1123/);
    assert.throws(() => assertLoaderUrl('http://x.default.svc.cluster.local:80/";id'), /loader target URL/);
  });
});

describe('executeSyntheticLoad shell-injection guards', () => {
  it('throws on a malicious targetWorkload before any kubectl invocation', async () => {
    const stub = stubKeda();
    for (const bad of ['foo$(id)', 'foo";id;#"']) {
      await assert.rejects(
        executeSyntheticLoad({ ...BASE_CONFIG, targetWorkload: bad }, stub.deps),
        /DNS-1123/
      );
    }
    assert.deepEqual(stub.calls, []);
  });

  it('throws on a malicious namespace from a ScaledObject before the loader runs', async () => {
    const evil = scaledObjectFixture({
      metadata: { name: 'nextcloud-background-scaler', namespace: 'ns";id;#' },
    });
    const stub = stubKeda({ scaledObjects: [evil] });
    await assert.rejects(executeSyntheticLoad(BASE_CONFIG, stub.deps), /DNS-1123/);
    // The list calls already happened, but nothing after the target
    // lookup used the name: no Service lookup, no loader pod.
    assert.ok(!stub.calls.some((c) => c[1] === 'svc'));
    assert.ok(!stub.calls.some((c) => c[1] === 'apply'));
  });
});

describe('kubectl argv policy for the keda studio', () => {
  it('allows exactly the kubectl forms keda.ts uses, and still bans exec', () => {
    const allowed: Array<[string, string[]]> = [
      ['kubectl', ['get', 'crd', 'scaledobjects.keda.sh', '-o', 'json']],
      ['kubectl', ['get', 'scaledobjects', '-A', '-o', 'json']],
      ['kubectl', ['get', 'deployment', 'nextcloud-worker', '-n', 'nextcloud', '-o', 'json']],
      ['kubectl', ['get', 'svc', 'nextcloud-worker', '-n', 'nextcloud', '-o', 'json']],
      ['kubectl', ['apply', '-f', '-']],
      ['kubectl', ['get', 'pod', 'vow-keda-load-abc123', '-n', 'nextcloud', '-o', 'json']],
      ['kubectl', ['logs', 'vow-keda-load-abc123', '-n', 'nextcloud']],
      ['kubectl', ['delete', 'pod', 'vow-keda-load-abc123', '-n', 'nextcloud', '--wait=false']],
    ];
    for (const [binary, args] of allowed) {
      const verdict = validateCommand(binary, args, '/tmp', 'internal');
      assert.equal(verdict.allowed, true, `${binary} ${args.join(' ')}: ${verdict.reason}`);
    }
    const banned = validateCommand('kubectl', ['exec', 'pod/x', '-n', 'nextcloud', '--', 'sh'], '/tmp');
    assert.equal(banned.allowed, false);
  });
});
