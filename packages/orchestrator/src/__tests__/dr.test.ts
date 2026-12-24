/**
 * DR studio tests (Phase 2).
 *
 * The old studio returned a hardcoded drill history, invented step
 * durations, and always reported SUCCESS / A+ / 100% integrity. These
 * tests pin the replacement contract: the scorecard is reconstructed
 * from real Velero Backup/Restore objects (readiness computed from
 * measured results, never hardcoded), the drill creates a real Velero
 * backup, injects a real fault, restores into a scratch namespace,
 * probes readiness, and measures RTO/RPO/integrity — or reports
 * FAILED. No-cluster and no-Velero are ClusterUnavailableError, never
 * seeded rows. The fake kubectl is a stateful mini-cluster: applies
 * create objects, gets flip them to Completed the way the Velero
 * controller would, annotates stick — so the drill is tested against
 * real state transitions, not canned strings.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  executeDisasterRecoveryDrill,
  getDRScorecard,
  DR_SCRATCH_NAMESPACE,
  DR_VELERO_NAMESPACE,
  ETCD_SCENARIO_REFUSAL,
  type DrDeps,
} from '../dr.js';
import { ClusterUnavailableError } from '../errors.js';
import type { PodInfo } from '../k8s.js';
import type { ChaosExperiment } from '../chaos.js';
import type { CommandWaitResult, RunCommandOptions } from '../executor.js';
import { parseYaml } from '../yaml.js';
import { must } from './helpers.js';

function okResult(stdout = ''): CommandWaitResult {
  return { code: 0, status: 'completed', logs: [], stdout, stderr: '', taskId: 'test-ok' };
}

function failResult(stderr: string): CommandWaitResult {
  return { code: 1, status: 'failed', logs: [], stdout: '', stderr, taskId: 'test-fail' };
}

function pod(
  name: string,
  namespace: string,
  readyContainers: number,
  totalContainers: number
): PodInfo {
  return {
    name,
    namespace,
    status: 'Running',
    ready: `${readyContainers}/${totalContainers}`,
    restarts: 0,
    age: '2d',
    ip: '10.244.0.1',
    node: 'node-1',
    containers: Array.from({ length: totalContainers }, (_, i) => ({
      name: `c${i}`,
      image: 'img:latest',
      ready: i < readyContainers,
      restartCount: 0,
    })),
  };
}

function rec(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function strRecord(value: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  const record = rec(value);
  if (!record) return out;
  for (const [key, entry] of Object.entries(record)) {
    if (typeof entry === 'string') out[key] = entry;
  }
  return out;
}

function strArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === 'string')
    : [];
}

interface FakeVeleroState {
  kind: 'Backup' | 'Restore';
  name: string;
  labels: Record<string, string>;
  annotations: Record<string, string>;
  creationTimestamp: string;
  phase: string;
  startTimestamp: string;
  completionTimestamp: string;
  totalItems?: number;
  itemsRestored?: number;
  includedNamespaces: string[];
  namespaceMapping: Record<string, string>;
  /** Gets remaining before the object flips to Completed. */
  completeAfterGets: number;
  gets: number;
  /** When set, the phase never auto-completes. */
  pinnedPhase: string | null;
}

type ProgressSpec = { totalItems: number; itemsRestored: number } | 'none';

/**
 * Stateful fake kubectl. `apply -f -` parses the manifest and creates
 * the object (InProgress, flipping to Completed after
 * completeAfterGets gets — the Velero controller, simulated); `get`
 * returns it; `annotate` sticks. Anything else fails loudly so a test
 * never passes on an unhandled call.
 */
class FakeKubectl {
  readonly calls: { command: string; args: string[]; input?: string | Buffer }[] = [];
  readonly objects = new Map<string, FakeVeleroState>();
  /** When set, every kubectl call fails with this stderr. */
  failAllWith: string | null = null;
  /** When true, Backup/Restore lists fail as if the CRDs were absent. */
  veleroMissing = false;
  /** When set, every single-object get fails with this stderr. */
  failSingleGetsWith: string | null = null;
  /** Gets before a fresh object flips to Completed (poll-loop tests). */
  completeAfterGetsDefault = 1;
  /** Pinned phase for the next Backup/Restore created by apply. */
  nextBackupPhase: string | null = null;
  nextRestorePhase: string | null = null;
  /** Progress counters for the next Restore created by apply. */
  nextRestoreProgress: ProgressSpec = { totalItems: 3, itemsRestored: 3 };

  seed(partial: Partial<FakeVeleroState> & { kind: 'Backup' | 'Restore'; name: string }): FakeVeleroState {
    const now = new Date().toISOString();
    const obj: FakeVeleroState = {
      labels: {},
      annotations: {},
      creationTimestamp: now,
      phase: 'Completed',
      startTimestamp: now,
      completionTimestamp: now,
      includedNamespaces: [],
      namespaceMapping: {},
      completeAfterGets: 1,
      gets: 0,
      pinnedPhase: null,
      ...partial,
    };
    this.objects.set(`${obj.kind}/${obj.name}`, obj);
    return obj;
  }

  private toJson(obj: FakeVeleroState): Record<string, unknown> {
    return {
      apiVersion: 'velero.io/v1',
      kind: obj.kind,
      metadata: {
        name: obj.name,
        namespace: DR_VELERO_NAMESPACE,
        creationTimestamp: obj.creationTimestamp,
        labels: obj.labels,
        annotations: obj.annotations,
      },
      spec: {
        includedNamespaces: obj.includedNamespaces,
        namespaceMapping: obj.namespaceMapping,
      },
      status: {
        phase: obj.phase,
        startTimestamp: obj.startTimestamp,
        completionTimestamp: obj.completionTimestamp,
        ...(obj.totalItems === undefined
          ? {}
          : { progress: { totalItems: obj.totalItems, itemsRestored: obj.itemsRestored ?? 0 } }),
      },
    };
  }

  async run(
    command: string,
    args: string[],
    options: RunCommandOptions = { cwd: '' }
  ): Promise<CommandWaitResult> {
    this.calls.push({ command, args: [...args], input: options.input });
    if (this.failAllWith !== null) return failResult(this.failAllWith);

    if (args[0] === 'get') {
      const kindArg = args[1];
      if (
        kindArg === 'backups.velero.io' ||
        kindArg === 'restores.velero.io' ||
        kindArg === 'backups' ||
        kindArg === 'restores'
      ) {
        if (this.veleroMissing) {
          return failResult(`error: the server doesn't have a resource type "backups"`);
        }
        const kind = kindArg.startsWith('restore') ? 'Restore' : 'Backup';
        const items = [...this.objects.values()]
          .filter((obj) => obj.kind === kind)
          .map((obj) => this.toJson(obj));
        return okResult(JSON.stringify({ items }));
      }
      const kind = kindArg === 'backup' ? 'Backup' : kindArg === 'restore' ? 'Restore' : null;
      if (!kind) return failResult(`fake kubectl cannot get kind ${kindArg}`);
      if (this.failSingleGetsWith !== null) return failResult(this.failSingleGetsWith);
      const obj = this.objects.get(`${kind}/${args[2]}`);
      if (!obj) {
        return failResult(
          `Error from server (NotFound): ${kind.toLowerCase()} "${args[2]}" not found`
        );
      }
      obj.gets += 1;
      if (
        obj.pinnedPhase === null &&
        obj.gets >= obj.completeAfterGets &&
        obj.phase !== 'Completed'
      ) {
        obj.phase = 'Completed';
        obj.completionTimestamp = new Date().toISOString();
      }
      return okResult(JSON.stringify(this.toJson(obj)));
    }

    if (args[0] === 'apply') {
      const input = typeof options.input === 'string' ? options.input : '';
      const doc = rec(parseYaml(input));
      const kind = doc?.kind;
      const metadata = rec(doc?.metadata);
      const spec = rec(doc?.spec);
      const name = typeof metadata?.name === 'string' ? metadata.name : '';
      if (kind === 'Namespace') {
        return okResult(`namespace/${name} created`);
      }
      if (kind !== 'Backup' && kind !== 'Restore') {
        return failResult(`fake kubectl cannot apply kind ${String(kind)}`);
      }
      const now = new Date().toISOString();
      const pinned = kind === 'Backup' ? this.nextBackupPhase : this.nextRestorePhase;
      const progress =
        kind === 'Restore' && this.nextRestoreProgress !== 'none'
          ? this.nextRestoreProgress
          : undefined;
      const obj: FakeVeleroState = {
        kind,
        name,
        labels: strRecord(metadata?.labels),
        annotations: {},
        creationTimestamp: now,
        phase: pinned ?? 'InProgress',
        startTimestamp: now,
        completionTimestamp: now,
        totalItems: progress?.totalItems,
        itemsRestored: progress?.itemsRestored,
        includedNamespaces: strArray(spec?.includedNamespaces),
        namespaceMapping: strRecord(spec?.namespaceMapping),
        completeAfterGets: this.completeAfterGetsDefault,
        gets: 0,
        pinnedPhase: pinned,
      };
      this.objects.set(`${kind}/${name}`, obj);
      return okResult(`${kind.toLowerCase()}.velero.io/${name} created`);
    }

    if (args[0] === 'annotate') {
      const kind =
        args[1] === 'backup' ? 'Backup' : args[1] === 'restore' ? 'Restore' : null;
      const obj = kind ? this.objects.get(`${kind}/${args[2]}`) : undefined;
      if (!obj) return failResult(`Error from server (NotFound): ${args[1]} "${args[2]}" not found`);
      for (const arg of args.slice(3)) {
        if (arg.startsWith('-')) continue;
        const eq = arg.indexOf('=');
        if (eq > 0) obj.annotations[arg.slice(0, eq)] = arg.slice(eq + 1);
      }
      return okResult(`${args[1]}/${args[2]} annotated`);
    }

    return failResult(`fake kubectl cannot handle: ${args.join(' ')}`);
  }

  /** Manifests passed to `kubectl apply -f -`, in call order. */
  appliedInputs(): string[] {
    return this.calls
      .filter((call) => call.args[0] === 'apply')
      .map((call) => (typeof call.input === 'string' ? call.input : ''));
  }

  /** Argv of every `kubectl annotate` call. */
  annotateCalls(): string[][] {
    return this.calls.filter((call) => call.args[0] === 'annotate').map((call) => call.args);
  }
}

function makeInjectFault(outcome: 'completed' | 'failed' = 'completed'): {
  fn: (namespace: string, podName: string) => Promise<ChaosExperiment>;
  calls: { namespace: string; podName: string }[];
} {
  const calls: { namespace: string; podName: string }[] = [];
  const fn = async (namespace: string, podName: string): Promise<ChaosExperiment> => {
    calls.push({ namespace, podName });
    return {
      id: 'exp-kill-test',
      type: 'pod_kill',
      targetPod: podName,
      namespace,
      timestamp: new Date().toISOString(),
      durationSec: 5,
      status: outcome,
      recoveryTimeMs: 1200,
      details:
        outcome === 'completed'
          ? 'Pod successfully recovered in 1200ms. Replica controller healthy.'
          : 'Pod did not return to Running state within 15s.',
    };
  };
  return { fn, calls };
}

function makeListPods(mapping: Record<string, PodInfo[]>): {
  fn: (namespace: string) => Promise<PodInfo[]>;
  calls: string[];
} {
  const calls: string[] = [];
  const fn = async (namespace: string): Promise<PodInfo[]> => {
    calls.push(namespace);
    return mapping[namespace] ?? [];
  };
  return { fn, calls };
}

const NOOP_SLEEP = async (): Promise<void> => {};

function baseDeps(fake: FakeKubectl, overrides: Partial<DrDeps> = {}): DrDeps {
  return {
    probeCluster: async () => true,
    run: (command, args, options) => fake.run(command, args, options),
    sleep: NOOP_SLEEP,
    projectRoot: '/tmp/vow-dr-test',
    ...overrides,
  };
}

function drillIdFrom(manifest: string): string | undefined {
  return /vow\.io\/dr-drill"?\s*:\s*(\S+)/.exec(manifest)?.[1];
}

describe('getDRScorecard', () => {
  it('throws ClusterUnavailableError with no cluster', async () => {
    const fake = new FakeKubectl();
    await assert.rejects(
      getDRScorecard({ probeCluster: async () => false, run: (c, a, o) => fake.run(c, a, o) }),
      ClusterUnavailableError
    );
    assert.equal(fake.calls.length, 0);
  });

  it('throws ClusterUnavailableError naming Velero when the CRDs are absent', async () => {
    const fake = new FakeKubectl();
    fake.veleroMissing = true;
    await assert.rejects(
      getDRScorecard(baseDeps(fake)),
      (err: unknown) => {
        assert.ok(err instanceof ClusterUnavailableError);
        assert.match(err.message, /Velero is not installed/);
        return true;
      }
    );
  });

  it('returns zeros and no drills when Velero has no backups — never a seeded score', async () => {
    const fake = new FakeKubectl();
    const scorecard = await getDRScorecard(baseDeps(fake));
    assert.equal(scorecard.snapshotsAvailable, 0);
    assert.equal(scorecard.readinessScore, 0);
    assert.equal(scorecard.grade, 'F');
    assert.equal(scorecard.lastDrillAt, '');
    assert.equal(scorecard.averageRtoSeconds, 0);
    assert.equal(scorecard.averageRpoHours, 0);
    assert.deepEqual(scorecard.recentDrills, []);
  });

  it('reconstructs a completed drill from annotations and counts all backups', async () => {
    const fake = new FakeKubectl();
    fake.seed({
      kind: 'Backup',
      name: 'dr-backup-aaa',
      labels: { 'vow.io/dr-drill': 'dr-drill-aaa', 'vow.io/dr-scenario': 'POSTGRES_VOLUME_CORRUPTION' },
      annotations: {
        'dr.vow.io/rto-seconds': '12.5',
        'dr.vow.io/rpo-hours': '0.2',
        'dr.vow.io/data-integrity-pct': '100',
        'dr.vow.io/status': 'SUCCESS',
        'dr.vow.io/grade': 'A+',
      },
      creationTimestamp: '2026-12-03T10:00:00.000Z',
      includedNamespaces: ['postgres'],
    });
    fake.seed({
      kind: 'Restore',
      name: 'dr-restore-aaa',
      labels: { 'vow.io/dr-drill': 'dr-drill-aaa', 'vow.io/dr-scenario': 'POSTGRES_VOLUME_CORRUPTION' },
      creationTimestamp: '2026-12-03T10:01:00.000Z',
      totalItems: 5,
      itemsRestored: 5,
    });
    fake.seed({
      kind: 'Backup',
      name: 'dr-backup-bbb',
      labels: { 'vow.io/dr-drill': 'dr-drill-bbb', 'vow.io/dr-scenario': 'NAMESPACE_ACCIDENTAL_DELETION' },
      phase: 'Failed',
      creationTimestamp: '2026-12-02T10:00:00.000Z',
      includedNamespaces: ['nextcloud'],
    });
    fake.seed({ kind: 'Backup', name: 'nightly-postgres', creationTimestamp: '2026-12-01T10:00:00.000Z' });

    const scorecard = await getDRScorecard(baseDeps(fake));
    // All three Backup objects count, including the unlabelled nightly one.
    assert.equal(scorecard.snapshotsAvailable, 3);
    assert.equal(scorecard.recentDrills.length, 2);
    const drill = scorecard.recentDrills[0];
    assert.equal(drill?.drillId, 'dr-drill-aaa');
    assert.equal(drill?.scenario, 'POSTGRES_VOLUME_CORRUPTION');
    assert.equal(drill?.targetNamespace, 'postgres');
    assert.equal(drill?.rtoSeconds, 12.5);
    assert.equal(drill?.rpoHours, 0.2);
    assert.equal(drill?.dataIntegrityPct, 100);
    assert.equal(drill?.status, 'SUCCESS');
    assert.equal(drill?.slaGrade, 'A+');
    assert.match(drill.complianceReport, /Measured RTO/);
    assert.ok(!must(drill).complianceReport.includes('Audit Certificate'));
    const failed = scorecard.recentDrills[1];
    assert.equal(failed?.drillId, 'dr-drill-bbb');
    assert.equal(failed?.status, 'FAILED');
    assert.equal(failed?.slaGrade, 'F');
    assert.equal(failed?.rtoSeconds, 0);
    assert.equal(failed?.dataIntegrityPct, 0);
    // Readiness: 70% success rate (1/2) + 30% mean integrity (50%) = 50.
    assert.equal(scorecard.readinessScore, 50);
    assert.equal(scorecard.grade, 'F');
    assert.equal(scorecard.averageRtoSeconds, 6.3);
    assert.equal(scorecard.averageRpoHours, 0.1);
    assert.equal(scorecard.lastDrillAt, '2026-12-03T10:00:00.000Z');
  });

  it('derives RTO/RPO/integrity from Velero timestamps and counters without annotations', async () => {
    const fake = new FakeKubectl();
    fake.seed({
      kind: 'Backup',
      name: 'dr-backup-ccc',
      labels: { 'vow.io/dr-drill': 'dr-drill-ccc', 'vow.io/dr-scenario': 'POSTGRES_VOLUME_CORRUPTION' },
      creationTimestamp: '2026-12-03T10:00:00.000Z',
      includedNamespaces: ['postgres'],
    });
    fake.seed({
      kind: 'Restore',
      name: 'dr-restore-ccc',
      labels: { 'vow.io/dr-drill': 'dr-drill-ccc', 'vow.io/dr-scenario': 'POSTGRES_VOLUME_CORRUPTION' },
      startTimestamp: '2026-12-03T10:01:00.000Z',
      completionTimestamp: '2026-12-03T10:02:00.000Z',
      totalItems: 4,
      itemsRestored: 3,
    });

    const scorecard = await getDRScorecard(baseDeps(fake));
    assert.equal(scorecard.recentDrills.length, 1);
    const drill = scorecard.recentDrills[0];
    assert.equal(drill?.rtoSeconds, 60);
    assert.equal(drill?.rpoHours, 0);
    assert.equal(drill?.dataIntegrityPct, 75);
    assert.equal(drill?.status, 'SUCCESS');
    assert.equal(drill?.slaGrade, 'B');
    assert.match(must(drill.steps[0]).detail, /Reconstructed from Velero object timestamps/);
  });

  it('reports unverified integrity as 0 when a Completed restore has no counters or annotations', async () => {
    const fake = new FakeKubectl();
    fake.seed({
      kind: 'Backup',
      name: 'dr-backup-ddd',
      labels: { 'vow.io/dr-drill': 'dr-drill-ddd', 'vow.io/dr-scenario': 'POSTGRES_VOLUME_CORRUPTION' },
      creationTimestamp: '2026-12-03T10:00:00.000Z',
      includedNamespaces: ['postgres'],
    });
    const restore = fake.seed({
      kind: 'Restore',
      name: 'dr-restore-ddd',
      labels: { 'vow.io/dr-drill': 'dr-drill-ddd', 'vow.io/dr-scenario': 'POSTGRES_VOLUME_CORRUPTION' },
      startTimestamp: '2026-12-03T10:01:00.000Z',
      completionTimestamp: '2026-12-03T10:02:00.000Z',
    });
    delete restore.totalItems;
    delete restore.itemsRestored;

    const scorecard = await getDRScorecard(baseDeps(fake));
    const drill = scorecard.recentDrills[0];
    assert.equal(drill?.dataIntegrityPct, 0);
    assert.match(drill.complianceReport, /unverified/);
  });

  it('excludes in-flight drills from history but counts them as snapshots', async () => {
    const fake = new FakeKubectl();
    fake.seed({
      kind: 'Backup',
      name: 'dr-backup-eee',
      labels: { 'vow.io/dr-drill': 'dr-drill-eee', 'vow.io/dr-scenario': 'POSTGRES_VOLUME_CORRUPTION' },
      phase: 'InProgress',
      creationTimestamp: '2026-12-03T10:00:00.000Z',
      includedNamespaces: ['postgres'],
    });

    const scorecard = await getDRScorecard(baseDeps(fake));
    assert.equal(scorecard.snapshotsAvailable, 1);
    assert.deepEqual(scorecard.recentDrills, []);
    assert.equal(scorecard.readinessScore, 0);
  });
});

describe('executeDisasterRecoveryDrill', () => {
  it('refuses the etcd scenario before any cluster access', async () => {
    const fake = new FakeKubectl();
    let probed = false;
    await assert.rejects(
      executeDisasterRecoveryDrill('ETCD_SPLIT_BRAIN_EMULATION', {
        ...baseDeps(fake),
        probeCluster: async () => {
          probed = true;
          return true;
        },
      }),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /k3s_etcd\.sh/);
        assert.equal(err.message, ETCD_SCENARIO_REFUSAL);
        return true;
      }
    );
    assert.equal(probed, false);
    assert.equal(fake.calls.length, 0);
  });

  it('throws ClusterUnavailableError with no cluster', async () => {
    const fake = new FakeKubectl();
    await assert.rejects(
      executeDisasterRecoveryDrill('POSTGRES_VOLUME_CORRUPTION', {
        ...baseDeps(fake),
        probeCluster: async () => false,
      }),
      ClusterUnavailableError
    );
    assert.equal(fake.calls.length, 0);
  });

  it('throws ClusterUnavailableError naming Velero when the CRDs are absent', async () => {
    const fake = new FakeKubectl();
    fake.veleroMissing = true;
    await assert.rejects(
      executeDisasterRecoveryDrill('POSTGRES_VOLUME_CORRUPTION', baseDeps(fake)),
      (err: unknown) => {
        assert.ok(err instanceof ClusterUnavailableError);
        assert.match(err.message, /Velero is not installed/);
        return true;
      }
    );
  });

  it('runs a full live drill: backup, fault, restore, probe, integrity', async () => {
    const fake = new FakeKubectl();
    const inject = makeInjectFault('completed');
    const listPods = makeListPods({
      postgres: [pod('postgres-pod-0', 'postgres', 1, 1)],
      [DR_SCRATCH_NAMESPACE]: [pod('postgres-pod-0', DR_SCRATCH_NAMESPACE, 1, 1)],
    });
    const result = await executeDisasterRecoveryDrill(
      'POSTGRES_VOLUME_CORRUPTION',
      baseDeps(fake, { listPods: listPods.fn, injectFault: inject.fn })
    );

    assert.equal(result.status, 'SUCCESS');
    assert.equal(result.slaGrade, 'A+');
    assert.equal(result.targetNamespace, 'postgres');
    assert.equal(result.slaTargetSeconds, 60);
    assert.equal(result.dataIntegrityPct, 100);
    assert.ok(result.rtoSeconds >= 0);
    assert.equal(result.rpoHours, 0);
    assert.equal(result.steps.length, 6);
    assert.deepEqual(
      result.steps.map((step) => step.name),
      [
        'Scratch namespace preparation',
        'Velero backup',
        'Fault injection',
        'Velero restore',
        'Readiness probe',
        'Data integrity verification',
      ]
    );
    for (const step of result.steps) assert.equal(step.status, 'COMPLETED');

    // The fault was really injected into the target namespace's pod.
    assert.deepEqual(inject.calls, [{ namespace: 'postgres', podName: 'postgres-pod-0' }]);

    // The backup and the restore carry the same drill id, and the
    // restore maps the production namespace into the scratch namespace.
    const inputs = fake.appliedInputs();
    const backupManifest = inputs.find((input) => input.includes('kind: Backup'));
    const restoreManifest = inputs.find((input) => input.includes('kind: Restore'));
    assert.ok(backupManifest);
    assert.ok(restoreManifest);
    assert.ok(backupManifest.includes('includedNamespaces'));
    assert.ok(backupManifest.includes('postgres'));
    assert.equal(drillIdFrom(backupManifest), result.drillId);
    assert.equal(drillIdFrom(restoreManifest), result.drillId);
    assert.match(restoreManifest, /postgres:\s*vow-dr-scratch/);
    assert.ok(restoreManifest.includes(DR_SCRATCH_NAMESPACE));

    // Measured values were recorded on the Velero objects for history.
    const annotations = fake.annotateCalls().flat();
    assert.ok(annotations.some((arg) => arg.startsWith('dr.vow.io/rto-seconds=')));
    assert.ok(annotations.some((arg) => arg.startsWith('dr.vow.io/data-integrity-pct=')));

    // The report states measured values; it is not an audit certificate.
    assert.match(result.complianceReport, /Measured RTO/);
    assert.match(result.complianceReport, /Measured RPO/);
    assert.match(result.complianceReport, /Data Integrity:\*\* 100%/);
    assert.ok(!result.complianceReport.includes('Audit Certificate'));
    assert.ok(!result.complianceReport.includes('restored fully'));
    assert.ok(!result.complianceReport.includes('without manual engineer intervention'));
  });

  it('polls until the backup completes instead of trusting the first read', async () => {
    const fake = new FakeKubectl();
    fake.completeAfterGetsDefault = 3;
    const inject = makeInjectFault('completed');
    const listPods = makeListPods({
      postgres: [pod('postgres-pod-0', 'postgres', 1, 1)],
      [DR_SCRATCH_NAMESPACE]: [pod('postgres-pod-0', DR_SCRATCH_NAMESPACE, 1, 1)],
    });
    const result = await executeDisasterRecoveryDrill(
      'POSTGRES_VOLUME_CORRUPTION',
      baseDeps(fake, { listPods: listPods.fn, injectFault: inject.fn })
    );
    assert.equal(result.status, 'SUCCESS');
    const backupGets = fake.calls.filter(
      (call) => call.args[0] === 'get' && call.args[1] === 'backup'
    ).length;
    assert.ok(backupGets >= 3, `expected >=3 backup polls, got ${backupGets}`);
  });

  it('fails the drill when no Running pod exists, but still restores', async () => {
    const fake = new FakeKubectl();
    const inject = makeInjectFault('completed');
    const listPods = makeListPods({
      postgres: [],
      [DR_SCRATCH_NAMESPACE]: [pod('postgres-pod-0', DR_SCRATCH_NAMESPACE, 1, 1)],
    });
    const result = await executeDisasterRecoveryDrill(
      'POSTGRES_VOLUME_CORRUPTION',
      baseDeps(fake, { listPods: listPods.fn, injectFault: inject.fn })
    );
    assert.equal(result.status, 'FAILED');
    assert.equal(result.slaGrade, 'F');
    assert.equal(result.steps[2]?.status, 'FAILED');
    assert.match(must(result.steps[2]).detail, /No Running pod/);
    assert.equal(result.steps[3]?.status, 'COMPLETED');
    assert.equal(result.steps[4]?.status, 'COMPLETED');
    assert.equal(result.steps[5]?.status, 'COMPLETED');
    assert.equal(inject.calls.length, 0);
    assert.ok(fake.appliedInputs().some((input) => input.includes('kind: Restore')));
  });

  it('skips fault and restore when the backup never completes', async () => {
    const fake = new FakeKubectl();
    fake.nextBackupPhase = 'InProgress';
    const inject = makeInjectFault('completed');
    const listPods = makeListPods({
      postgres: [pod('postgres-pod-0', 'postgres', 1, 1)],
      [DR_SCRATCH_NAMESPACE]: [pod('postgres-pod-0', DR_SCRATCH_NAMESPACE, 1, 1)],
    });
    const result = await executeDisasterRecoveryDrill(
      'POSTGRES_VOLUME_CORRUPTION',
      baseDeps(fake, { listPods: listPods.fn, injectFault: inject.fn })
    );
    assert.equal(result.status, 'FAILED');
    assert.equal(result.slaGrade, 'F');
    assert.equal(result.steps[1]?.status, 'FAILED');
    assert.match(must(result.steps[1]).detail, /did not reach phase Completed/);
    assert.equal(result.steps[2]?.status, 'SKIPPED');
    assert.equal(result.steps[3]?.status, 'SKIPPED');
    assert.equal(result.steps[4]?.status, 'SKIPPED');
    assert.equal(result.steps[5]?.status, 'SKIPPED');
    assert.equal(inject.calls.length, 0);
    assert.ok(!fake.appliedInputs().some((input) => input.includes('kind: Restore')));
  });

  it('fails the drill when the restore fails, skipping probe and integrity', async () => {
    const fake = new FakeKubectl();
    fake.nextRestorePhase = 'Failed';
    const inject = makeInjectFault('completed');
    const listPods = makeListPods({
      postgres: [pod('postgres-pod-0', 'postgres', 1, 1)],
      [DR_SCRATCH_NAMESPACE]: [pod('postgres-pod-0', DR_SCRATCH_NAMESPACE, 1, 1)],
    });
    const result = await executeDisasterRecoveryDrill(
      'POSTGRES_VOLUME_CORRUPTION',
      baseDeps(fake, { listPods: listPods.fn, injectFault: inject.fn })
    );
    assert.equal(result.status, 'FAILED');
    assert.equal(result.steps[2]?.status, 'COMPLETED');
    assert.equal(result.steps[3]?.status, 'FAILED');
    assert.match(must(result.steps[3]).detail, /ended in phase Failed/);
    assert.equal(result.steps[4]?.status, 'SKIPPED');
    assert.equal(result.steps[5]?.status, 'SKIPPED');
    assert.equal(inject.calls.length, 1);
  });

  it('fails the probe on timeout and measures integrity from the restored pods', async () => {
    const fake = new FakeKubectl();
    fake.nextRestoreProgress = 'none';
    const inject = makeInjectFault('completed');
    const listPods = makeListPods({
      postgres: [pod('postgres-pod-0', 'postgres', 1, 1)],
      [DR_SCRATCH_NAMESPACE]: [pod('postgres-pod-0', DR_SCRATCH_NAMESPACE, 1, 2)],
    });
    const result = await executeDisasterRecoveryDrill(
      'POSTGRES_VOLUME_CORRUPTION',
      baseDeps(fake, { listPods: listPods.fn, injectFault: inject.fn })
    );
    assert.equal(result.status, 'FAILED');
    assert.equal(result.steps[4]?.status, 'FAILED');
    assert.match(must(result.steps[4]).detail, /did not reach Ready/);
    // No Velero progress counters: integrity is the ready-container ratio.
    assert.equal(result.dataIntegrityPct, 50);
    assert.equal(result.steps[5]?.status, 'COMPLETED');
    assert.match(must(result.steps[5]).detail, /ready-container ratio/);
  });

  it('surfaces a mid-drill cluster loss as ClusterUnavailableError', async () => {
    const fake = new FakeKubectl();
    fake.failSingleGetsWith = 'The connection to the server localhost:6443 was refused';
    const inject = makeInjectFault('completed');
    const listPods = makeListPods({
      postgres: [pod('postgres-pod-0', 'postgres', 1, 1)],
      [DR_SCRATCH_NAMESPACE]: [pod('postgres-pod-0', DR_SCRATCH_NAMESPACE, 1, 1)],
    });
    await assert.rejects(
      executeDisasterRecoveryDrill(
        'POSTGRES_VOLUME_CORRUPTION',
        baseDeps(fake, { listPods: listPods.fn, injectFault: inject.fn })
      ),
      ClusterUnavailableError
    );
  });

  it('drills the nextcloud namespace for the namespace-deletion scenario', async () => {
    const fake = new FakeKubectl();
    const inject = makeInjectFault('completed');
    const listPods = makeListPods({
      nextcloud: [pod('nextcloud-app-0', 'nextcloud', 1, 1)],
      [DR_SCRATCH_NAMESPACE]: [pod('nextcloud-app-0', DR_SCRATCH_NAMESPACE, 1, 1)],
    });
    const result = await executeDisasterRecoveryDrill(
      'NAMESPACE_ACCIDENTAL_DELETION',
      baseDeps(fake, { listPods: listPods.fn, injectFault: inject.fn })
    );
    assert.equal(result.status, 'SUCCESS');
    assert.equal(result.targetNamespace, 'nextcloud');
    assert.deepEqual(inject.calls, [{ namespace: 'nextcloud', podName: 'nextcloud-app-0' }]);
  });

  it('reconstructs the live drill from the Velero objects it annotated', async () => {
    const fake = new FakeKubectl();
    const inject = makeInjectFault('completed');
    const listPods = makeListPods({
      postgres: [pod('postgres-pod-0', 'postgres', 1, 1)],
      [DR_SCRATCH_NAMESPACE]: [pod('postgres-pod-0', DR_SCRATCH_NAMESPACE, 1, 1)],
    });
    const deps = baseDeps(fake, { listPods: listPods.fn, injectFault: inject.fn });
    const live = await executeDisasterRecoveryDrill('POSTGRES_VOLUME_CORRUPTION', deps);
    assert.equal(live.status, 'SUCCESS');

    const scorecard = await getDRScorecard(deps);
    assert.equal(scorecard.snapshotsAvailable, 1);
    assert.equal(scorecard.recentDrills.length, 1);
    const reconstructed = scorecard.recentDrills[0];
    assert.equal(reconstructed?.drillId, live.drillId);
    assert.equal(reconstructed?.rtoSeconds, live.rtoSeconds);
    assert.equal(reconstructed?.rpoHours, live.rpoHours);
    assert.equal(reconstructed?.dataIntegrityPct, live.dataIntegrityPct);
    assert.equal(reconstructed?.status, live.status);
    assert.equal(reconstructed?.slaGrade, live.slaGrade);
    assert.equal(scorecard.readinessScore, 100);
    assert.equal(scorecard.grade, 'A+');
  });
});
