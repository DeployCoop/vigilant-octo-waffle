/**
 * Postmortem studio tests (Phase 2).
 *
 * The old studio kept a hardcoded seed incident and invented a
 * 4-event timeline, a 25-minute duration, and a root cause from
 * inputs that carried no incident data. These tests pin the
 * replacement contract: timelines come from real `kubectl get
 * events` output (Warning pod events with a mappable reason only),
 * root causes are the ai.ts heuristic over real event text and pod
 * logs (labelled as such), and with no evidence the generator
 * returns a skeleton labelled "draft — no telemetry attached" with
 * a null root cause — never an invented one. No-cluster is
 * ClusterUnavailableError; a failed kubectl read fails closed.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  generatePostmortem,
  listHistoricalPostmortems,
  parseClusterEvents,
  type PostmortemDeps,
} from '../postmortem.js';
import { ClusterUnavailableError } from '../errors.js';
import type { CommandWaitResult } from '../executor.js';
import type { PodInfo } from '../k8s.js';
import { must } from './helpers.js';

function okResult(stdout: string): CommandWaitResult {
  return { code: 0, status: 'completed', logs: [], stdout, stderr: '', taskId: 'test-ok' };
}

function failResult(stderr: string): CommandWaitResult {
  return { code: 1, status: 'failed', logs: [], stdout: '', stderr, taskId: 'test-fail' };
}

function eventsJson(items: unknown[]): string {
  return JSON.stringify({ kind: 'EventList', items });
}

function eventItem(overrides: Record<string, unknown>): Record<string, unknown> {
  return {
    metadata: {
      name: 'evt-1',
      namespace: 'postgres',
      creationTimestamp: '2026-12-03T10:00:00Z',
    },
    type: 'Warning',
    reason: 'OOMKilled',
    message:
      'Container postgres in pod postgres-postgresql-0 was OOMKilled (memory limit: 1Gi exceeded).',
    involvedObject: { kind: 'Pod', name: 'postgres-postgresql-0', namespace: 'postgres' },
    firstTimestamp: '2026-12-03T10:00:00Z',
    lastTimestamp: '2026-12-03T10:05:00Z',
    count: 3,
    ...overrides,
  };
}

const OOM_EVENT = eventItem({});
const OOM_EVENT_EARLIER = eventItem({
  metadata: {
    name: 'evt-0',
    namespace: 'postgres',
    creationTimestamp: '2026-12-03T09:30:00Z',
  },
  message:
    'Container postgres in pod postgres-postgresql-0 was OOMKilled (memory limit: 1Gi exceeded).',
  firstTimestamp: '2026-12-03T09:30:00Z',
  lastTimestamp: '2026-12-03T09:32:00Z',
  count: 1,
});
const CRASH_EVENT = eventItem({
  metadata: {
    name: 'evt-2',
    namespace: 'keycloak',
    creationTimestamp: '2026-12-03T11:00:00Z',
  },
  reason: 'CrashLoopBackOff',
  message: 'Back-off restarting failed container keycloak in pod keycloak-0.',
  involvedObject: { kind: 'Pod', name: 'keycloak-0', namespace: 'keycloak' },
  firstTimestamp: '2026-12-03T11:00:00Z',
  lastTimestamp: '2026-12-03T11:00:00Z',
  count: 12,
});
const EVICT_EVENT = eventItem({
  metadata: {
    name: 'evt-3',
    namespace: 'redis',
    creationTimestamp: '2026-12-03T08:00:00Z',
  },
  reason: 'Evicted',
  message:
    'The node was low on resource: memory. Container redis was using 123456Ki, which exceeds its request of 0.',
  involvedObject: { kind: 'Pod', name: 'redis-master-0', namespace: 'redis' },
  firstTimestamp: '2026-12-03T08:00:00Z',
  lastTimestamp: '2026-12-03T08:00:00Z',
  count: 1,
});
/** Everything parseClusterEvents must drop: Normal, unmappable, non-Pod, timestamp-less. */
const DROPPED_EVENTS = [
  eventItem({
    type: 'Normal',
    reason: 'Started',
    message: 'Started container postgres in pod postgres-postgresql-0.',
  }),
  eventItem({ reason: 'FailedMount', message: 'Unable to attach or mount volumes.' }),
  eventItem({
    involvedObject: { kind: 'Deployment', name: 'postgres-postgresql', namespace: 'postgres' },
  }),
  eventItem({
    metadata: { name: 'evt-timeless', namespace: 'postgres' },
    firstTimestamp: undefined,
    lastTimestamp: undefined,
  }),
];

function pod(name: string, namespace: string): PodInfo {
  return {
    name,
    namespace,
    status: 'Running',
    ready: '1/1',
    restarts: 0,
    age: '2d',
    ip: '10.244.0.1',
    node: 'node-1',
    containers: [{ name: 'c0', image: 'img:latest', ready: true, restartCount: 0 }],
  };
}

function baseDeps(overrides: Partial<PostmortemDeps> = {}): PostmortemDeps {
  return {
    probeCluster: async () => true,
    listPods: async () => [],
    getPodLogs: async () => '',
    runKubectl: async () => okResult(eventsJson([])),
    ...overrides,
  };
}

describe('parseClusterEvents', () => {
  it('keeps only Warning pod events with a mappable reason and a parseable timestamp, newest first', () => {
    const events = parseClusterEvents(
      eventsJson([OOM_EVENT, OOM_EVENT_EARLIER, CRASH_EVENT, EVICT_EVENT, ...DROPPED_EVENTS])
    );
    assert.equal(events.length, 4);
    assert.deepEqual(
      events.map((e) => e.reason),
      ['CrashLoopBackOff', 'OOMKilled', 'OOMKilled', 'Evicted']
    );
    assert.equal(events[0]?.podName, 'keycloak-0');
    assert.equal(events[0]?.timestamp, '2026-12-03T11:00:00.000Z');
    // The event timestamp is its first occurrence, not its last.
    assert.equal(events[1]?.timestamp, '2026-12-03T10:00:00.000Z');
    assert.equal(events[1]?.count, 3);
  });

  it('throws on unparseable kubectl JSON instead of returning an empty list', () => {
    assert.throws(() => parseClusterEvents('not json'), /unparseable JSON for events/);
    assert.throws(() => parseClusterEvents('{"items": "nope"}'), /unparseable JSON for events/);
  });
});

describe('listHistoricalPostmortems', () => {
  it('derives incidents from real Warning pod events, grouped by pod and reason', async () => {
    const seenArgs: string[][] = [];
    const deps = baseDeps({
      runKubectl: async (args) => {
        seenArgs.push(args);
        return okResult(
          eventsJson([OOM_EVENT, OOM_EVENT_EARLIER, CRASH_EVENT, EVICT_EVENT, ...DROPPED_EVENTS])
        );
      },
    });
    const reports = await listHistoricalPostmortems(deps);
    assert.deepEqual(seenArgs, [['get', 'events', '-A', '-o', 'json']]);
    assert.equal(reports.length, 3);
    // Newest incident first.
    assert.equal(reports[0]?.incidentTitle, 'CrashLoopBackOff on keycloak-0');
    assert.equal(reports[1]?.incidentTitle, 'OOMKilled on postgres-postgresql-0');
    assert.equal(reports[2]?.incidentTitle, 'Evicted on redis-master-0');
    // The seeded incident is gone: nothing here is invented.
    assert.ok(reports.every((r) => r.id !== 'pm-2026-09-01'));

    const oom = reports[1];
    assert.equal(oom?.severity, 'SEV-2');
    assert.equal(oom?.detectedAt, '2026-12-03T09:30:00.000Z');
    // Resolution is never observed: no resolved time, no duration.
    assert.equal(oom?.resolvedAt, null);
    assert.equal(oom?.durationMinutes, null);
    assert.equal(oom?.timeline.length, 2);
    assert.deepEqual(
      oom.timeline.map((e) => e.timestamp),
      ['2026-12-03T09:30:00.000Z', '2026-12-03T10:00:00.000Z']
    );
    assert.ok(must(oom).timeline.every((e) => e.eventType === 'OOM_KILLED'));
    // Recurrence comes from the event's own count, not a guess.
    assert.ok(must(oom.timeline[1]).description.includes('(observed 3 times)'));
    // Root cause is the heuristic over the real event text.
    assert.ok(must(oom).rootCause?.includes('OOMKilled'));
    assert.ok(must(oom).fullReportMarkdown.includes('Heuristic'));
    assert.ok(must(oom).fullReportMarkdown.includes('kubectl get events'));

    const crash = reports[0];
    assert.ok(must(crash).rootCause?.includes('Runtime Crash'));
    assert.equal(crash?.timeline.length, 1);
    assert.ok(must(crash.timeline[0]).description.includes('(observed 12 times)'));
  });

  it('quotes the kubelet eviction reason instead of the generic crash heuristic', async () => {
    const deps = baseDeps({
      runKubectl: async () => okResult(eventsJson([EVICT_EVENT])),
    });
    const [report] = await listHistoricalPostmortems(deps);
    assert.equal(
      must(report).rootCause,
      'Pod evicted: The node was low on resource: memory. Container redis was using 123456Ki, which exceeds its request of 0.'
    );
    assert.ok(must(report).fullReportMarkdown.includes("kubelet's recorded eviction reason"));
  });

  it('returns an honest empty list when there are no incident events', async () => {
    const reports = await listHistoricalPostmortems(baseDeps());
    assert.deepEqual(reports, []);
  });

  it('throws ClusterUnavailableError with no cluster', async () => {
    await assert.rejects(
      listHistoricalPostmortems(baseDeps({ probeCluster: async () => false })),
      ClusterUnavailableError
    );
  });

  it('fails closed when kubectl exits non-zero', async () => {
    const deps = baseDeps({ runKubectl: async () => failResult('forbidden') });
    let caught: unknown;
    try {
      await listHistoricalPostmortems(deps);
    } catch (err) {
      caught = err;
    }
    assert.ok(caught instanceof Error);
    assert.ok(!(caught instanceof ClusterUnavailableError));
    assert.match(caught.message, /Failed to read cluster events/);
  });

  it('fails closed on unparseable kubectl JSON', async () => {
    const deps = baseDeps({ runKubectl: async () => okResult('{"items": "nope"}') });
    await assert.rejects(listHistoricalPostmortems(deps), /unparseable JSON for events/);
  });
});

describe('generatePostmortem', () => {
  const params = {
    incidentTitle: 'Keycloak auth cascading timeouts',
    affectedWorkloads: ['keycloak-0', 'postgres-postgresql-0'],
    severity: 'SEV-2' as const,
  };

  it('builds a timeline from real events with real timestamps and a heuristic root cause', async () => {
    const seenArgs: string[][] = [];
    const logCalls: Array<{ namespace: string; name: string }> = [];
    const deps = baseDeps({
      listPods: async () => [pod('keycloak-0', 'keycloak'), pod('postgres-postgresql-0', 'postgres')],
      getPodLogs: async ({ namespace, name }) => {
        logCalls.push({ namespace, name });
        return '';
      },
      runKubectl: async (args) => {
        seenArgs.push(args);
        return okResult(eventsJson([CRASH_EVENT, OOM_EVENT]));
      },
    });
    const report = await generatePostmortem(params, deps);
    assert.deepEqual(seenArgs, [['get', 'events', '-A', '-o', 'json']]);
    assert.deepEqual(logCalls, [
      { namespace: 'keycloak', name: 'keycloak-0' },
      { namespace: 'postgres', name: 'postgres-postgresql-0' },
    ]);
    assert.equal(report.timeline.length, 2);
    assert.deepEqual(
      report.timeline.map((e) => e.timestamp),
      ['2026-12-03T10:00:00.000Z', '2026-12-03T11:00:00.000Z']
    );
    assert.ok(!report.timeline.some((e) => e.timestamp.startsWith('T-')));
    assert.equal(report.detectedAt, '2026-12-03T10:00:00.000Z');
    assert.equal(report.resolvedAt, null);
    assert.equal(report.durationMinutes, null);
    assert.ok(report.rootCause?.includes('OOMKilled'));
    assert.ok(report.fullReportMarkdown.includes('Heuristic'));
    // None of the old fabrication survives.
    assert.ok(!report.fullReportMarkdown.includes('25 minutes'));
    assert.ok(!report.fullReportMarkdown.includes('restored full SLA'));
    assert.ok(!report.rootCause?.includes('Workload saturation'));
  });

  it('returns a draft skeleton with no root cause when no telemetry is observed', async () => {
    const report = await generatePostmortem(params, baseDeps());
    assert.equal(report.rootCause, null);
    assert.deepEqual(report.timeline, []);
    assert.equal(report.detectedAt, null);
    assert.equal(report.resolvedAt, null);
    assert.equal(report.durationMinutes, null);
    assert.ok(report.fullReportMarkdown.includes('draft — no telemetry attached'));
    assert.ok(!report.fullReportMarkdown.includes('## 2. Root Cause Analysis'));
    assert.equal(report.actionItems.length, 2);
    assert.ok(report.actionItems.every((a) => a.owner === 'Unassigned'));
  });

  it('derives a heuristic root cause from pod logs alone when no events map', async () => {
    const deps = baseDeps({
      listPods: async () => [pod('keycloak-0', 'keycloak')],
      getPodLogs: async () =>
        '2026-12-03T11:00:00Z connection refused: failed to connect to database postgres:5432',
    });
    const report = await generatePostmortem(params, deps);
    assert.deepEqual(report.timeline, []);
    // Logs are not a detection: no detection time without events.
    assert.equal(report.detectedAt, null);
    assert.ok(report.rootCause?.includes('Connection Refused'));
  });

  it('ignores events for workloads that were not named', async () => {
    const deps = baseDeps({
      runKubectl: async () => okResult(eventsJson([OOM_EVENT])),
    });
    const report = await generatePostmortem(
      { ...params, affectedWorkloads: ['redis-master-0'] },
      deps
    );
    assert.equal(report.rootCause, null);
    assert.deepEqual(report.timeline, []);
  });

  it('throws ClusterUnavailableError with no cluster', async () => {
    await assert.rejects(
      generatePostmortem(params, baseDeps({ probeCluster: async () => false })),
      ClusterUnavailableError
    );
  });

  it('propagates a pod-log read failure instead of papering over it', async () => {
    const deps = baseDeps({
      listPods: async () => [pod('keycloak-0', 'keycloak')],
      getPodLogs: async () => {
        throw new Error('boom');
      },
    });
    await assert.rejects(generatePostmortem(params, deps), /boom/);
  });

  it('treats the getPodLogs missing-pod sentinel as no logs, not a failure', async () => {
    const deps = baseDeps({
      listPods: async () => [pod('keycloak-0', 'keycloak')],
      getPodLogs: async () => 'Failed to fetch logs: pods "keycloak-0" not found',
      runKubectl: async () => okResult(eventsJson([CRASH_EVENT])),
    });
    const report = await generatePostmortem(params, deps);
    assert.equal(report.timeline.length, 1);
    assert.ok(report.rootCause?.includes('Runtime Crash'));
  });
});
