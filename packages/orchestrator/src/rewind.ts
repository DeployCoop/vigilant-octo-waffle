/**
 * Rewind studio, wired to real systems (Batch C, Phase 1 wave 2).
 *
 * Snapshots are ArgoCD sync-history entries: `listHistoricalSnapshots`
 * enumerates the live ArgoCD applications and reads each one's history
 * through `ArgoManager.getAppHistory`. An application with no history,
 * and a cluster with no ArgoCD, yield an empty list — never fabricated
 * snapshots. Compare renders the snapshot's manifests at its revision
 * (`argocd app manifests --revision`) and diffs them against live
 * state with the shared `live-git-diff` engine (the same engine drift
 * uses). Rewind syncs the owning application to the snapshot's
 * revision (`syncApp` with `--revision`) and reports the resynced
 * count read back from the sync result — never a constant.
 *
 * No-cluster behaviour (Phase 0 F1): every entry point probes the
 * cluster first and throws `ClusterUnavailableError` when it is
 * unreachable; the web maps that to 503 `cluster_unavailable`.
 */

import { parseYamlDocuments } from './yaml.js';
import { K8sClient } from './k8s.js';
import { ClusterUnavailableError } from './errors.js';
import {
  ArgoManager,
  type ArgoAppHistory,
  assertArgoRevision,
} from './argocd.js';
import {
  processManager,
  type CommandWaitResult,
  type RunCommandOptions,
} from './executor.js';
import { getWaffleExecutionEnv } from './waffle/shared.js';
import { assertK8sObjectName } from './exec-argv.js';
import { requireFound } from './studio-store.js';
import { findProjectRoot } from './config.js';
import {
  diffDesiredVsLive,
  findOrphanedLiveObjects,
  objectKey,
  type DiffItem,
  type K8sObject,
  type DesiredObjectEntry,
} from './live-git-diff.js';

export interface ClusterStateSnapshot {
  id: string;
  timestamp: string;
  timeAgo: string;
  gitCommitSha: string;
  commitMessage: string;
  resourceCount: number;
  healthyPercent: number;
  tags: string[];
}

export interface SnapshotDelta {
  resourceName: string;
  namespace: string;
  kind: string;
  changeType: 'ADDED' | 'MODIFIED' | 'REMOVED';
  diffSummary: string;
}

export interface RewindResult {
  success: boolean;
  snapshotId: string;
  restoredSha: string;
  /** Resources the sync operation actually applied (read back from ArgoCD). */
  resyncedCount: number;
  message: string;
}

/** Injectable collaborators (drift-style deps seam): tests stub the cluster, ArgoCD, and kubectl. */
export interface RewindDeps {
  projectRoot?: string;
  k8sClient?: Pick<K8sClient, 'getTelemetry' | 'getArgoApplications'>;
  getAppHistory?: (appName: string) => Promise<ArgoAppHistory>;
  getAppManifests?: (appName: string, revision: string) => Promise<string>;
  getAppSyncResult?: (appName: string) => Promise<{ resyncedCount: number }>;
  syncApp?: (appName: string, revision: string) => Promise<{ code: number | null }>;
  runCommand?: (
    command: string,
    args: string[],
    options: RunCommandOptions
  ) => Promise<CommandWaitResult>;
}

/** A snapshot plus the ArgoCD application + revision it resolves to. */
interface SnapshotRecord {
  snapshot: ClusterStateSnapshot;
  appName: string;
  revision: string;
  namespace: string;
}

function timeAgoFrom(timestamp: string): string {
  const then = Date.parse(timestamp);
  if (Number.isNaN(then)) return timestamp;
  const seconds = Math.max(0, Math.floor((Date.now() - then) / 1000));
  if (seconds < 60) return 'just now';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? '' : 's'} ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} hour${hours === 1 ? '' : 's'} ago`;
  const days = Math.floor(hours / 24);
  return `${days} day${days === 1 ? '' : 's'} ago`;
}

/** Kinds the API server treats as cluster-scoped: `kubectl get` takes no `-n` for them (mirrors drift). */
const CLUSTER_SCOPED_KINDS: ReadonlySet<string> = new Set([
  'namespace',
  'clusterrole',
  'clusterrolebinding',
  'customresourcedefinition',
  'storageclass',
  'persistentvolume',
  'clusterissuer',
  'node',
  'mutatingwebhookconfiguration',
  'validatingwebhookconfiguration',
  'apiservice',
]);

function isClusterScoped(kind: string): boolean {
  return CLUSTER_SCOPED_KINDS.has(kind.toLowerCase());
}

function isNotFound(stderr: string): boolean {
  return stderr.includes('NotFound');
}

function isK8sObject(value: unknown): value is K8sObject {
  if (typeof value !== 'object' || value === null) return false;
  const obj = value as K8sObject;
  return (
    typeof obj.kind === 'string' &&
    obj.kind.length > 0 &&
    typeof obj.metadata?.name === 'string' &&
    obj.metadata.name.length > 0
  );
}

/** Flatten a `List` document into its items; any other document is itself. */
function flattenLists(doc: unknown): unknown[] {
  if (isK8sObject(doc) && doc.kind === 'List' && Array.isArray(doc.items)) {
    return doc.items;
  }
  return [doc];
}

/** Objects Helm renders for install hooks run once and disappear; they are not snapshot state. */
function isHelmHook(obj: K8sObject): boolean {
  const annotations = obj.metadata?.annotations;
  return typeof annotations === 'object' && annotations !== null && 'helm.sh/hook' in annotations;
}

function collectDesiredEntries(
  docs: unknown[],
  appName: string,
  namespace: string
): DesiredObjectEntry[] {
  const entries: DesiredObjectEntry[] = [];
  for (const doc of docs) {
    for (const obj of flattenLists(doc)) {
      if (!isK8sObject(obj) || isHelmHook(obj)) continue;
      // isK8sObject guarantees kind + metadata.name are strings.
      const kind = obj.kind as string;
      // Fill in the app destination namespace where the rendered
      // manifest omits it: the engine keys objects by
      // kind/namespace/name, so desired and live must agree on it.
      const object =
        obj.metadata && !obj.metadata.namespace && !isClusterScoped(kind)
          ? { ...obj, metadata: { ...obj.metadata, namespace } }
          : obj;
      entries.push({ object, appName, gitFilePath: '' });
    }
  }
  return entries;
}

async function defaultSyncApp(
  appName: string,
  revision: string,
  projectRoot: string
): Promise<{ code: number | null }> {
  const task = new ArgoManager(projectRoot).syncApp(appName, { revision });
  const result = await processManager.waitForTask(task);
  return { code: result.code };
}

async function resolveDeps(deps: RewindDeps): Promise<{
  projectRoot: string;
  k8s: Pick<K8sClient, 'getTelemetry' | 'getArgoApplications'>;
  getAppHistory: NonNullable<RewindDeps['getAppHistory']>;
  getAppManifests: NonNullable<RewindDeps['getAppManifests']>;
  getAppSyncResult: NonNullable<RewindDeps['getAppSyncResult']>;
  syncApp: NonNullable<RewindDeps['syncApp']>;
  run: NonNullable<RewindDeps['runCommand']>;
}> {
  const projectRoot = deps.projectRoot ?? findProjectRoot();
  return {
    projectRoot,
    k8s: deps.k8sClient ?? new K8sClient(),
    getAppHistory:
      deps.getAppHistory ?? ((appName) => new ArgoManager(projectRoot).getAppHistory(appName)),
    getAppManifests:
      deps.getAppManifests ??
      ((appName, revision) => new ArgoManager(projectRoot).getAppManifests(appName, revision)),
    getAppSyncResult:
      deps.getAppSyncResult ??
      ((appName) => new ArgoManager(projectRoot).getAppSyncResult(appName)),
    syncApp:
      deps.syncApp ?? ((appName, revision) => defaultSyncApp(appName, revision, projectRoot)),
    run:
      deps.runCommand ??
      ((command: string, args: string[], options: RunCommandOptions) =>
        processManager.runCommandAndWait(command, args, options)),
  };
}

/**
 * Read every snapshot record from live ArgoCD history. Throws
 * `ClusterUnavailableError` with no cluster; returns [] when ArgoCD
 * is not installed, no applications exist, or no application has
 * history. A history read that fails for a live application throws
 * instead of silently blanking that app's timeline.
 */
async function listSnapshotRecords(deps: RewindDeps = {}): Promise<SnapshotRecord[]> {
  const d = await resolveDeps(deps);
  const telemetry = await d.k8s.getTelemetry();
  if (!telemetry.isConnected) {
    throw new ClusterUnavailableError();
  }
  const { installed, applications } = await d.k8s.getArgoApplications();
  if (!installed || applications.length === 0) return [];

  const records: SnapshotRecord[] = [];
  for (const app of applications) {
    if (!app.name) continue;
    const history = await d.getAppHistory(app.name);
    for (const entry of history.entries) {
      // ArgoCD history records no commit message; the label says what
      // the entry is (a sync of this app) rather than inventing one.
      // The `Current` tag marks the revision the app is synced to now.
      const snapshot: ClusterStateSnapshot = {
        id: `argocd:${app.name}:${entry.id}`,
        timestamp: entry.deployedAt,
        timeAgo: timeAgoFrom(entry.deployedAt),
        gitCommitSha: entry.revision,
        commitMessage: `ArgoCD sync of ${app.name}`,
        resourceCount: history.resourceCount,
        healthyPercent: history.healthyPercent,
        tags:
          history.currentRevision !== undefined && entry.revision === history.currentRevision
            ? ['Current']
            : [],
      };
      records.push({
        snapshot,
        appName: app.name,
        revision: entry.revision,
        namespace: app.destinationNamespace ?? 'default',
      });
    }
  }
  // Newest first — the page auto-selects the first row.
  records.sort((a, b) => Date.parse(b.snapshot.timestamp) - Date.parse(a.snapshot.timestamp));
  return records;
}

export async function listHistoricalSnapshots(
  deps: RewindDeps = {}
): Promise<ClusterStateSnapshot[]> {
  const records = await listSnapshotRecords(deps);
  return records.map((r) => r.snapshot);
}

async function resolveSnapshot(
  snapshotId: string,
  deps: RewindDeps
): Promise<SnapshotRecord | null> {
  const records = await listSnapshotRecords(deps);
  return requireFound(records, (r) => r.snapshot.id === snapshotId);
}

/** Fetch the live objects for the desired set, plus everything running in the apps' namespaces (orphan candidates). Mirrors drift's pass 2. */
async function fetchLiveObjects(
  desired: DesiredObjectEntry[],
  run: NonNullable<RewindDeps['runCommand']>,
  projectRoot: string
): Promise<Map<string, K8sObject>> {
  const liveByKey = new Map<string, K8sObject>();
  const namespaces = new Set<string>();
  for (const entry of desired) {
    const obj = entry.object;
    const kind = obj.kind as string;
    const name = obj.metadata?.name as string;
    const namespace = (obj.metadata?.namespace as string | undefined) ?? 'default';
    namespaces.add(namespace);
    const args = isClusterScoped(kind)
      ? ['get', kind.toLowerCase(), name, '-o', 'json']
      : ['get', kind.toLowerCase(), name, '-n', namespace, '-o', 'json'];
    const res = await run('kubectl', args, {
      cwd: projectRoot, cwdRoot: projectRoot,
      env: getWaffleExecutionEnv(),
    });
    if (res.code === 0) {
      try {
        liveByKey.set(objectKey(kind, namespace, name), JSON.parse(res.stdout) as K8sObject);
      } catch {
        throw new Error(`kubectl returned unparseable JSON for ${kind}/${name} in ${namespace}`);
      }
    } else if (!isNotFound(res.stderr)) {
      // A real kubectl failure (not a missing object) surfaces; only
      // NotFound means "absent", which the engine reports as REMOVED.
      throw new Error(
        `Failed to read live state for ${kind}/${name} in ${namespace} (kubectl exit code ${res.code})`
      );
    }
  }
  const desiredKeys = new Set(
    desired.map((entry) =>
      objectKey(
        entry.object.kind as string,
        (entry.object.metadata?.namespace as string | undefined) ?? 'default',
        entry.object.metadata?.name as string
      )
    )
  );
  for (const namespace of namespaces) {
    const res = await run('kubectl', ['get', 'all', '-n', namespace, '-o', 'json'], {
      cwd: projectRoot, cwdRoot: projectRoot,
      env: getWaffleExecutionEnv(),
    });
    if (res.code !== 0) {
      throw new Error(
        `Failed to list live resources in ${namespace} (kubectl exit code ${res.code})`
      );
    }
    let parsed: { items?: K8sObject[] };
    try {
      parsed = JSON.parse(res.stdout) as { items?: K8sObject[] };
    } catch {
      throw new Error(`kubectl returned unparseable JSON for namespace ${namespace}`);
    }
    for (const obj of parsed.items ?? []) {
      if (!isK8sObject(obj)) continue;
      const key = objectKey(
        obj.kind as string,
        (obj.metadata?.namespace as string | undefined) ?? namespace,
        obj.metadata?.name as string
      );
      // Individual gets are authoritative for desired objects (see
      // drift): `get all` only contributes orphan candidates.
      if (desiredKeys.has(key) || liveByKey.has(key)) continue;
      liveByKey.set(key, obj);
    }
  }
  return liveByKey;
}

function toSnapshotDelta(item: DiffItem, snapshotId: string): SnapshotDelta {
  if (item.driftType === 'ORPHANED_RESOURCE') {
    return {
      resourceName: item.resourceName,
      namespace: item.namespace,
      kind: item.kind,
      changeType: 'ADDED',
      // The engine's summary says "not declared in Git"; the honest
      // frame here is the snapshot, not HEAD.
      diffSummary: `${item.kind} ${item.resourceName} is running in the cluster but was not in snapshot ${snapshotId}`,
    };
  }
  if (item.liveContent === '# not present in cluster') {
    return {
      resourceName: item.resourceName,
      namespace: item.namespace,
      kind: item.kind,
      changeType: 'REMOVED',
      diffSummary: `${item.kind} ${item.resourceName} was in snapshot ${snapshotId} but is not present in the cluster`,
    };
  }
  return {
    resourceName: item.resourceName,
    namespace: item.namespace,
    kind: item.kind,
    changeType: 'MODIFIED',
    diffSummary: item.diffSummary,
  };
}

export async function compareSnapshotWithLive(
  snapshotId: string,
  deps: RewindDeps = {}
): Promise<{ snapshotId: string; deltas: SnapshotDelta[] } | null> {
  // C4: an unknown snapshot is a miss (null), never a comparison
  // against the first snapshot.
  const target = await resolveSnapshot(snapshotId, deps);
  if (!target) return null;

  const d = await resolveDeps(deps);
  // The manifests ArgoCD rendered for the snapshot's revision are the
  // snapshot's desired state. A revision ArgoCD can no longer resolve
  // throws here; the compare fails instead of reporting fake deltas.
  const manifests = await d.getAppManifests(target.appName, target.revision);
  const docs = parseYamlDocuments<unknown>(manifests);
  const desired = collectDesiredEntries(docs, target.appName, target.namespace);
  const liveByKey = await fetchLiveObjects(desired, d.run, d.projectRoot);
  const desiredKeys = new Set(
    desired.map((entry) =>
      objectKey(
        entry.object.kind as string,
        (entry.object.metadata?.namespace as string | undefined) ?? 'default',
        entry.object.metadata?.name as string
      )
    )
  );
  const items: DiffItem[] = diffDesiredVsLive(desired, liveByKey, { idPrefix: 'rewind' });
  items.push(
    ...findOrphanedLiveObjects(desiredKeys, liveByKey, {
      idPrefix: 'rewind',
      attribute: () => ({ appName: target.appName, gitFilePath: '' }),
    })
  );
  return { snapshotId: target.snapshot.id, deltas: items.map((i) => toSnapshotDelta(i, snapshotId)) };
}

export async function rewindToSnapshot(
  snapshotId: string,
  deps: RewindDeps = {}
): Promise<RewindResult | null> {
  // C8: an unknown snapshot is a miss (null — the route turns it into
  // 404), not a success:false the route would also read as 404.
  const target = await resolveSnapshot(snapshotId, deps);
  if (!target) return null;

  const d = await resolveDeps(deps);
  // The app name comes from the live Argo application list, but it
  // still passes through the validator before reaching any command line.
  assertK8sObjectName(target.appName, 'application name');
  assertArgoRevision(target.revision);
  const result = await d.syncApp(target.appName, target.revision);
  if (result.code !== 0) {
    return {
      success: false,
      snapshotId: target.snapshot.id,
      restoredSha: target.revision,
      resyncedCount: 0,
      message: `Rewind sync failed for ${target.appName} (exit code ${result.code}).`,
    };
  }
  // Re-read the sync result: the count is what ArgoCD reports the
  // operation applied. If it cannot be read back, the rewind fails
  // rather than reporting a guessed count.
  const { resyncedCount } = await d.getAppSyncResult(target.appName);
  return {
    success: true,
    snapshotId: target.snapshot.id,
    restoredSha: target.revision,
    resyncedCount,
    message:
      `Cluster state rewound to snapshot [${target.snapshot.id}] ` +
      `(Git commit ${target.revision}). Re-synced ${resyncedCount} resources via ArgoCD.`,
  };
}
