import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  listHistoricalSnapshots,
  compareSnapshotWithLive,
  rewindToSnapshot,
  type RewindDeps,
} from '../rewind.js';
import {
  ArgoManager,
  parseArgoAppHistory,
  parseArgoAppSyncResult,
  assertArgoRevision,
} from '../argocd.js';
import { type ClusterTelemetry } from '../k8s.js';
import { ClusterUnavailableError } from '../errors.js';
import { validateCommand } from '../executor.js';
import type { CommandWaitResult, RunCommandOptions } from '../executor.js';

/**
 * Batch C wiring, Phase 1 wave 2: rewind wired to real systems.
 *
 * The cluster, ArgoCD, and kubectl are stubbed through the deps seam;
 * the ArgoManager parsers are pure functions over a realistic
 * `argocd app get -o json` document, and the manager's argv shapes
 * are pinned through a stub runner (plus the real TaskRun for sync).
 * No test asserts on fabricated values: every expected number comes
 * from the fixture history / manifests and the stubbed live state.
 */

const REV_OLD = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const REV_NEW = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

const MANIFESTS_YAML = `apiVersion: apps/v1
kind: Deployment
metadata:
  name: nextcloud
  namespace: nextcloud
spec:
  replicas: 1
  template:
    spec:
      containers:
        - name: nextcloud
          image: nextcloud:27.1-apache
---
apiVersion: v1
kind: Service
metadata:
  name: web-svc
  namespace: nextcloud
spec:
  ports:
    - port: 80
`;

const LIVE_DEPLOYMENT = {
  apiVersion: 'apps/v1',
  kind: 'Deployment',
  metadata: {
    name: 'nextcloud',
    namespace: 'nextcloud',
    uid: 'live-uid',
    resourceVersion: '99',
    creationTimestamp: '2026-11-20T00:00:00Z',
  },
  spec: {
    replicas: 3,
    template: {
      spec: {
        containers: [{ name: 'nextcloud', image: 'nextcloud:27.1-apache' }],
      },
    },
  },
  status: { replicas: 3 },
};

/** Realistic `argocd app get -o json` document (history + resources + sync result). */
const APP_JSON = {
  metadata: { name: 'nextcloud', namespace: 'argocd' },
  status: {
    health: { status: 'Healthy' },
    sync: { status: 'Synced', revision: REV_NEW },
    resources: [
      { group: 'apps', version: 'v1', kind: 'Deployment', namespace: 'nextcloud', name: 'nextcloud', status: 'Synced', health: { status: 'Healthy' } },
      { group: '', version: 'v1', kind: 'Service', namespace: 'nextcloud', name: 'web-svc', status: 'Synced', health: { status: 'Healthy' } },
      { group: 'apps', version: 'v1', kind: 'StatefulSet', namespace: 'nextcloud', name: 'db', status: 'OutOfSync', health: { status: 'Degraded' } },
    ],
    history: [
      { id: 0, revision: REV_OLD, deployedAt: '2026-11-20T10:00:00.000Z', deployStartedAt: '2026-11-20T09:59:00.000Z', source: { repoURL: 'https://example.invalid/repo.git', path: 'manifests/nextcloud' } },
      { id: 1, revision: REV_NEW, deployedAt: '2026-11-20T12:00:00.000Z', deployStartedAt: '2026-11-20T11:59:00.000Z', source: { repoURL: 'https://example.invalid/repo.git', path: 'manifests/nextcloud' } },
      // Malformed entry (no deployedAt): skipped, never a snapshot.
      { id: 2, revision: REV_NEW },
    ],
    operationState: {
      phase: 'Succeeded',
      syncResult: {
        resources: [
          { group: 'apps', version: 'v1', kind: 'Deployment', namespace: 'nextcloud', name: 'nextcloud', status: 'Synced', message: 'deployment.apps/nextcloud configured' },
          { group: '', version: 'v1', kind: 'Service', namespace: 'nextcloud', name: 'web-svc', status: 'Synced', message: 'service/web-svc configured' },
          { group: 'apps', version: 'v1', kind: 'StatefulSet', namespace: 'nextcloud', name: 'db', status: 'OutOfSync', message: 'failed to sync' },
        ],
      },
    },
  },
};

const TELEMETRY_ONLINE: ClusterTelemetry = {
  isConnected: true,
  context: 'test-context',
  detectedPlatform: 'k3d',
  detectedClusterName: 'test-cluster',
  nodeCount: 1,
  podCount: 2,
  namespaceCount: 1,
  ingressCount: 0,
  nodes: [],
  namespaces: ['nextcloud'],
  ingresses: [],
  k8sVersion: 'v1.31.2',
  cpuCapacityCores: 8,
  memoryCapacityGb: 16,
  server: 'https://127.0.0.1:6443',
};

const TELEMETRY_OFFLINE: ClusterTelemetry = { ...TELEMETRY_ONLINE, isConnected: false };

function telemetry(overrides: Partial<ClusterTelemetry> = {}): ClusterTelemetry {
  return { ...TELEMETRY_ONLINE, ...overrides };
}

function result(code: number, stdout = '', stderr = ''): CommandWaitResult {
  return { code, status: code === 0 ? 'completed' : 'failed', logs: [], stdout, stderr, taskId: 'test' };
}

let fixtureRoot = '';

before(() => {
  fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vow-rewind-test-'));
  fs.mkdirSync(path.join(fixtureRoot, 'src'), { recursive: true });
  fs.writeFileSync(
    path.join(fixtureRoot, 'src', 'default.env'),
    [
      ': "${THIS_NAMESPACE:=nextcloud}"',
      ': "${THIS_REPO_URL:=https://example.invalid/repo.git}"',
      ': "${THIS_CD_RUNNER:=argocd}"',
      ': "${THIS_DOMAIN:=example.invalid}"',
      '',
    ].join('\n'),
    'utf-8'
  );
});

after(() => {
  fs.rmSync(fixtureRoot, { recursive: true, force: true });
});

function liveApps() {
  return {
    installed: true,
    applications: [
      {
        name: 'nextcloud',
        namespace: 'argocd',
        healthStatus: 'Healthy' as const,
        syncStatus: 'Synced' as const,
        revision: REV_NEW,
        targetPath: 'manifests/nextcloud',
        destinationNamespace: 'nextcloud',
      },
    ],
  };
}

/** Stubbed command layer: answers kubectl; records every call. */
function stubRunCommand(opts: { forbidden?: boolean } = {}) {
  const calls: { command: string; args: string[] }[] = [];
  const run = async (
    command: string,
    args: string[],
  ): Promise<CommandWaitResult> => {
    calls.push({ command, args });
    if (command === 'kubectl' && args[0] === 'get' && args[1] === 'deployment') {
      return result(0, JSON.stringify(LIVE_DEPLOYMENT));
    }
    if (command === 'kubectl' && args[0] === 'get' && args[1] === 'service') {
      if (opts.forbidden) {
        return result(1, '', 'Error from server (Forbidden): services is forbidden');
      }
      return result(1, '', 'Error from server (NotFound): services "web-svc" not found');
    }
    if (command === 'kubectl' && args[0] === 'get' && args[1] === 'all') {
      return result(
        0,
        JSON.stringify({
          items: [
            LIVE_DEPLOYMENT,
            {
              apiVersion: 'v1',
              kind: 'Service',
              metadata: { name: 'rogue-svc', namespace: 'nextcloud' },
              spec: { ports: [{ port: 80 }] },
            },
            {
              apiVersion: 'v1',
              kind: 'Pod',
              metadata: {
                name: 'nextcloud-abc123',
                namespace: 'nextcloud',
                ownerReferences: [{ name: 'nextcloud-xyz', kind: 'ReplicaSet' }],
              },
              spec: { containers: [{ name: 'nextcloud', image: 'nextcloud:27.1-apache' }] },
            },
          ],
        })
      );
    }
    throw new Error(`unexpected stubbed command: ${command} ${args.join(' ')}`);
  };
  return { calls, run };
}

function baseDeps(overrides: Partial<RewindDeps> = {}): RewindDeps {
  const stub = stubRunCommand();
  const syncCalls: { appName: string; revision: string }[] = [];
  return {
    projectRoot: fixtureRoot,
    k8sClient: {
      getTelemetry: async () => telemetry(),
      getArgoApplications: async () => liveApps(),
    },
    getAppHistory: async () => parseArgoAppHistory(APP_JSON),
    getAppManifests: async () => MANIFESTS_YAML,
    getAppSyncResult: async () => ({ resyncedCount: 2 }),
    syncApp: async (appName, revision) => {
      syncCalls.push({ appName, revision });
      return { code: 0 };
    },
    runCommand: stub.run as RewindDeps['runCommand'],
    ...overrides,
  };
}

describe('listHistoricalSnapshots', () => {
  it('maps real ArgoCD history entries to snapshots (newest first)', async () => {
    const snapshots = await listHistoricalSnapshots(baseDeps());
    // Two well-formed entries (the malformed id-2 entry is skipped);
    // newest first, so the current revision leads.
    assert.equal(snapshots.length, 2);
    assert.equal(snapshots[0]?.id, 'argocd:nextcloud:1');
    assert.equal(snapshots[0]?.gitCommitSha, REV_NEW);
    assert.equal(snapshots[0]?.timestamp, '2026-11-20T12:00:00.000Z');
    assert.deepEqual(snapshots[0]?.tags, ['Current']);
    assert.equal(snapshots[1]?.id, 'argocd:nextcloud:0');
    assert.equal(snapshots[1]?.gitCommitSha, REV_OLD);
    assert.deepEqual(snapshots[1]?.tags, []);
    // Resource stats come from the same app read: 3 resources, 2 Healthy.
    assert.equal(snapshots[0]?.resourceCount, 3);
    assert.equal(snapshots[0]?.healthyPercent, 67);
    assert.equal(snapshots[0]?.commitMessage, 'ArgoCD sync of nextcloud');
  });

  it('returns an empty list when ArgoCD is not installed (never fabricated)', async () => {
    const snapshots = await listHistoricalSnapshots({
      ...baseDeps(),
      k8sClient: {
        getTelemetry: async () => telemetry(),
        getArgoApplications: async () => ({ installed: false, applications: [] }),
      },
    });
    assert.deepEqual(snapshots, []);
  });

  it('returns an empty list when no application has history', async () => {
    const snapshots = await listHistoricalSnapshots({
      ...baseDeps(),
      getAppHistory: async () => ({
        entries: [],
        resourceCount: 0,
        healthyPercent: 100,
        currentRevision: undefined,
      }),
    });
    assert.deepEqual(snapshots, []);
  });

  it('throws ClusterUnavailableError with no cluster (never a fake empty list)', async () => {
    await assert.rejects(
      listHistoricalSnapshots({
        ...baseDeps(),
        k8sClient: {
          getTelemetry: async () => TELEMETRY_OFFLINE,
          getArgoApplications: async () => liveApps(),
        },
      }),
      (err: unknown) => err instanceof ClusterUnavailableError
    );
  });

  it('surfaces a history read failure instead of blanking the timeline', async () => {
    await assert.rejects(
      listHistoricalSnapshots({
        ...baseDeps(),
        getAppHistory: async () => {
          throw new Error('argocd app get nextcloud failed (exit code 1)');
        },
      }),
      /argocd app get nextcloud failed/
    );
  });
});

describe('compareSnapshotWithLive', () => {
  it('returns real deltas from the shared diff engine (no hardcoded rows)', async () => {
    const compared = await compareSnapshotWithLive('argocd:nextcloud:1', baseDeps());
    assert.ok(compared);
    assert.equal(compared.snapshotId, 'argocd:nextcloud:1');
    // Desired at the revision: Deployment replicas 1 + Service web-svc.
    // Live: Deployment replicas 3 (MODIFIED), web-svc gone (REMOVED),
    // rogue-svc untracked (ADDED). The owned Pod is not an orphan.
    assert.equal(compared.deltas.length, 3);
    const modified = compared.deltas.find((d) => d.resourceName === 'nextcloud');
    assert.ok(modified);
    assert.equal(modified.changeType, 'MODIFIED');
    assert.equal(modified.kind, 'Deployment');
    assert.equal(modified.diffSummary, 'spec.replicas: Git (1) ≠ Cluster (3)');
    const removed = compared.deltas.find((d) => d.resourceName === 'web-svc');
    assert.ok(removed);
    assert.equal(removed.changeType, 'REMOVED');
    assert.match(removed.diffSummary, /was in snapshot argocd:nextcloud:1/);
    const added = compared.deltas.find((d) => d.resourceName === 'rogue-svc');
    assert.ok(added);
    assert.equal(added.changeType, 'ADDED');
    assert.match(added.diffSummary, /was not in snapshot argocd:nextcloud:1/);
    assert.equal(compared.deltas.find((d) => d.resourceName === 'nextcloud-abc123'), undefined);
  });

  it('returns null for an unknown snapshot id (route maps it to 404)', async () => {
    assert.equal(await compareSnapshotWithLive('argocd:nextcloud:99', baseDeps()), null);
  });

  it('throws ClusterUnavailableError with no cluster', async () => {
    await assert.rejects(
      compareSnapshotWithLive('argocd:nextcloud:1', {
        ...baseDeps(),
        k8sClient: {
          getTelemetry: async () => TELEMETRY_OFFLINE,
          getArgoApplications: async () => liveApps(),
        },
      }),
      (err: unknown) => err instanceof ClusterUnavailableError
    );
  });

  it('throws when the revision manifests cannot be rendered (no fake deltas)', async () => {
    await assert.rejects(
      compareSnapshotWithLive('argocd:nextcloud:1', {
        ...baseDeps(),
        getAppManifests: async () => {
          throw new Error('argocd app manifests nextcloud failed (exit code 1)');
        },
      }),
      /argocd app manifests nextcloud failed/
    );
  });

  it('surfaces a real kubectl failure instead of swallowing it', async () => {
    const stub = stubRunCommand({ forbidden: true });
    await assert.rejects(
      compareSnapshotWithLive('argocd:nextcloud:1', {
        ...baseDeps(),
        runCommand: stub.run as RewindDeps['runCommand'],
      }),
      /Failed to read live state/
    );
  });
});

describe('rewindToSnapshot', () => {
  it('syncs the owning app to the snapshot revision and reports the real resynced count', async () => {
    const syncCalls: { appName: string; revision: string }[] = [];
    const result = await rewindToSnapshot('argocd:nextcloud:0', {
      ...baseDeps(),
      syncApp: async (appName, revision) => {
        syncCalls.push({ appName, revision });
        return { code: 0 };
      },
    });
    assert.ok(result);
    assert.equal(result.success, true);
    assert.equal(result.snapshotId, 'argocd:nextcloud:0');
    assert.equal(result.restoredSha, REV_OLD);
    assert.deepEqual(syncCalls, [{ appName: 'nextcloud', revision: REV_OLD }]);
    // The count comes from the sync result (2 Synced of 3), never 42.
    assert.equal(result.resyncedCount, 2);
    assert.match(result.message, /Re-synced 2 resources via ArgoCD/);
  });

  it('returns null for an unknown snapshot id (route maps it to 404)', async () => {
    assert.equal(await rewindToSnapshot('argocd:nextcloud:99', baseDeps()), null);
  });

  it('returns success:false when the sync itself fails (and never reads a count)', async () => {
    let syncResultRead = false;
    const result = await rewindToSnapshot('argocd:nextcloud:1', {
      ...baseDeps(),
      syncApp: async () => ({ code: 1 }),
      getAppSyncResult: async () => {
        syncResultRead = true;
        return { resyncedCount: 99 };
      },
    });
    assert.ok(result);
    assert.equal(result.success, false);
    assert.equal(result.resyncedCount, 0);
    assert.equal(syncResultRead, false);
    assert.match(result.message, /exit code 1/);
  });

  it('throws ClusterUnavailableError with no cluster', async () => {
    await assert.rejects(
      rewindToSnapshot('argocd:nextcloud:1', {
        ...baseDeps(),
        k8sClient: {
          getTelemetry: async () => TELEMETRY_OFFLINE,
          getArgoApplications: async () => liveApps(),
        },
      }),
      (err: unknown) => err instanceof ClusterUnavailableError
    );
  });

  it('throws when the sync result cannot be read back (no guessed count)', async () => {
    await assert.rejects(
      rewindToSnapshot('argocd:nextcloud:1', {
        ...baseDeps(),
        getAppSyncResult: async () => {
          throw new Error('argocd app get nextcloud carries no sync result');
        },
      }),
      /no sync result/
    );
  });
});

describe('ArgoManager history / manifests / sync-result reads', () => {
  function argoRun(stdout: string, code = 0) {
    const calls: { command: string; args: string[] }[] = [];
    const run = async (
      command: string,
      args: string[],
      _options: RunCommandOptions
    ): Promise<CommandWaitResult> => {
      calls.push({ command, args });
      return result(code, stdout, code === 0 ? '' : 'boom');
    };
    return { calls, run };
  }

  it('getAppHistory parses status.history + resource stats from app get JSON', async () => {
    const stub = argoRun(JSON.stringify(APP_JSON));
    const history = await new ArgoManager(fixtureRoot).getAppHistory('nextcloud', stub.run);
    assert.deepEqual(stub.calls, [
      { command: 'argocd', args: ['app', 'get', 'nextcloud', '-o', 'json', '--grpc-web'] },
    ]);
    assert.equal(history.entries.length, 2);
    assert.deepEqual(history.entries[0], {
      id: 0,
      revision: REV_OLD,
      deployedAt: '2026-11-20T10:00:00.000Z',
    });
    assert.equal(history.resourceCount, 3);
    assert.equal(history.healthyPercent, 67);
    assert.equal(history.currentRevision, REV_NEW);
  });

  it('getAppManifests renders the revision manifests (git source)', async () => {
    const stub = argoRun(MANIFESTS_YAML);
    const out = await new ArgoManager(fixtureRoot).getAppManifests('nextcloud', REV_OLD, stub.run);
    assert.equal(out, MANIFESTS_YAML);
    assert.deepEqual(stub.calls, [
      {
        command: 'argocd',
        args: [
          'app',
          'manifests',
          'nextcloud',
          '--revision',
          REV_OLD,
          '--source',
          'git',
          '--grpc-web',
        ],
      },
    ]);
  });

  it('getAppSyncResult counts Synced + Pruned, ignores OutOfSync', async () => {
    const stub = argoRun(JSON.stringify(APP_JSON));
    const parsed = await new ArgoManager(fixtureRoot).getAppSyncResult('nextcloud', stub.run);
    assert.deepEqual(parsed, { resyncedCount: 2 });
  });

  it('getAppSyncResult throws when the app carries no sync result', async () => {
    const stub = argoRun(JSON.stringify({ status: { history: [] } }));
    await assert.rejects(
      new ArgoManager(fixtureRoot).getAppSyncResult('nextcloud', stub.run),
      /no sync result/
    );
  });

  it('a failed argocd read throws instead of returning empty history', async () => {
    const stub = argoRun('', 1);
    await assert.rejects(
      new ArgoManager(fixtureRoot).getAppHistory('nextcloud', stub.run),
      /argocd app get nextcloud failed/
    );
  });

  it('parseArgoAppHistory tolerates a missing status block (zero entries, zero resources)', () => {
    assert.deepEqual(parseArgoAppHistory({}), {
      entries: [],
      resourceCount: 0,
      healthyPercent: 100,
      currentRevision: undefined,
    });
  });

  it('parseArgoAppSyncResult returns null without an operation state', () => {
    assert.equal(parseArgoAppSyncResult({ status: {} }), null);
    assert.equal(parseArgoAppSyncResult({}), null);
  });

  it('syncApp builds the --revision argv (and keeps the old shape without one)', () => {
    const manager = new ArgoManager(fixtureRoot);
    const withRevision = manager.syncApp('nextcloud', { revision: 'abc1234' });
    assert.equal(withRevision.command, 'argocd');
    assert.deepEqual(withRevision.args, [
      'app',
      'sync',
      'nextcloud',
      '--revision',
      'abc1234',
      '--grpc-web',
    ]);
    const plain = manager.syncApp('nextcloud');
    assert.deepEqual(plain.args, ['app', 'sync', 'nextcloud', '--grpc-web']);
  });

  it('assertArgoRevision accepts SHAs, branches, and tags — rejects metacharacters', () => {
    for (const ok of ['abc1234', 'main', 'v1.2.3', 'feature/branch-1', REV_NEW]) {
      assert.equal(assertArgoRevision(ok), ok);
    }
    for (const bad of ['', '--revision', 'main; rm -rf /', 'a b', '$(id)', '../etc', 'a'.repeat(200)]) {
      assert.throws(() => assertArgoRevision(bad), /Invalid ArgoCD revision/);
    }
  });
});

describe('rewind command shapes pass the executor validator', () => {
  it('argocd get / manifests / sync --revision and kubectl gets are all allowlisted', () => {
    for (const [command, args] of [
      ['argocd', ['app', 'get', 'nextcloud', '-o', 'json', '--grpc-web']],
      ['argocd', ['app', 'manifests', 'nextcloud', '--revision', REV_OLD, '--source', 'git', '--grpc-web']],
      ['argocd', ['app', 'sync', 'nextcloud', '--revision', REV_OLD, '--grpc-web']],
      ['kubectl', ['get', 'deployment', 'nextcloud', '-n', 'nextcloud', '-o', 'json']],
      ['kubectl', ['get', 'all', '-n', 'nextcloud', '-o', 'json']],
    ] as const) {
      const validation = validateCommand(command, [...args], fixtureRoot, 'internal');
      assert.equal(validation.allowed, true, `${command} ${args.join(' ')}: ${validation.reason}`);
    }
  });
});
