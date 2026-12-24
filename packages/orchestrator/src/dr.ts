/**
 * DR studio (Phase 2) — LIVE drills against Velero + real fault injection.
 *
 * The old implementation returned a hardcoded drill history, invented
 * step durations, always reported SUCCESS / A+ / 100% integrity, and
 * emitted a "Disaster Recovery Audit Certificate" claiming the cluster
 * had been "restored fully without manual engineer intervention" — with
 * no fault injected, no snapshot restored, and no Velero call anywhere
 * (hunt S3-H3). This version does the real work:
 *
 * - Scorecard: Velero Backup/Restore objects are the source of truth.
 *   `snapshotsAvailable` is the real count of Velero Backup objects in
 *   namespace `velero`; drill history is reconstructed from
 *   drill-labelled Backup/Restore pairs (no process-local store — a
 *   restart must not lose drill records). Readiness and grade are
 *   computed from the measured results, never hardcoded.
 * - Drill: create a Velero Backup of the target namespace -> inject a
 *   real fault (chaos `injectPodKill` on a Running pod) -> restore the
 *   backup into the scratch namespace `vow-dr-scratch` (never a
 *   production namespace) -> probe the restored pods for readiness ->
 *   verify integrity from the Restore's reported item counts (or, when
 *   Velero reports no progress counters, from the restored pods'
 *   ready-container ratio). RTO is the measured wall-clock from fault
 *   injection to the readiness probe passing; RPO is the measured age
 *   of the backup when the restore started. Every step records its real
 *   duration; a step that fails is reported FAILED, downstream steps
 *   that depend on it are SKIPPED, and the drill is FAILED — never
 *   SUCCESS on invented numbers. Fault injection only runs once a
 *   Completed backup exists: injecting a fault without a restore point
 *   would be unsafe.
 * - The ETCD_SPLIT_BRAIN_EMULATION scenario is REFUSED, never faked:
 *   it would require src/k3s_etcd.sh snapshot/restore against live
 *   etcd (downtime + quorum/stranding risk, Batch D2). It throws before
 *   any cluster access.
 * - No "Audit Certificate": the report is a measured drill record. It
 *   states its sources and that it certifies nothing beyond the run.
 *
 * Failure contract: no cluster, or Velero (its CRDs) absent, throws
 * ClusterUnavailableError (the route maps it to 503). A cluster that
 * dies during a measurement step also surfaces as
 * ClusterUnavailableError. Step-level failures (backup stuck, restore
 * failed, probe timeout) are captured in the returned result as FAILED
 * steps with the drill FAILED.
 *
 * History reconstruction: the runner records the measured values as
 * annotations on the Backup (and Restore) objects it creates, so the
 * scorecard reads the same numbers the live run produced. When the
 * annotations are absent (objects created by an older runner, or the
 * annotation write failed), the scorecard falls back to values derived
 * from Velero's own timestamps and counters (restore duration for RTO,
 * backup age at restore start for RPO, itemsRestored/totalItems for
 * integrity); when even those are absent the value is reported as 0 and
 * the step detail says it is unverified — fail-closed, never invented.
 * In-flight drills (a labelled Backup/Restore in a non-terminal phase)
 * are excluded from history until they settle.
 *
 * Live-cluster behaviour is NOT verifiable in this sandbox (no kubectl,
 * no cluster): the drill path is covered by mocked-client unit tests
 * asserting the module calls the right real operations with the right
 * args; CI + a live cluster are the arbiters.
 *
 * Known limits (operator follow-ups, not silent gaps):
 * - Integrity is Velero's item accounting / pod readiness, NOT a
 *   byte-level data comparison: reading rows inside the restored
 *   database would need `kubectl exec`, which the executor argv policy
 *   forbids, and there is no psql client pod in the drill.
 * - Volume data is only restored to the extent Velero captured it:
 *   argo/velero pins chart 12.2.5 (Velero 1.18.x) with a real SeaweedFS S3
 *   BackupStorageLocation (provider aws, bucket "velero-backups") and
 *   `features: EnableCSI`: CSI snapshots cover nfs-csi PVCs — the
 *   csi-driver-nfs app deploys the snapshot-controller and the
 *   VolumeSnapshotClass `csi-nfs-snapclass` for driver nfs.csi.k8s.io
 *   (snapshot CRDs come from the openebs app). Hostpath (local-path)
 *   volumes still get no volume data (no fs-backup: the node-agent
 *   is not deployed), and a snapshot is only as durable as the NFS
 *   server it is a tar copy on — there is no data movement to object
 *   storage. The drill reports what Velero actually did; it does not
 *   claim volume bytes were restored. Live verification still owed:
 *   a backup with --snapshot-volumes must show a ReadyToUse
 *   VolumeSnapshot before any drill claims CSI coverage.
 */
import { ClusterUnavailableError } from './errors.js';
import { K8sClient, type PodInfo } from './k8s.js';
import { findProjectRoot } from './config.js';
import {
  processManager,
  type CommandWaitResult,
  type RunCommandOptions,
} from './executor.js';
import { injectPodKill, type ChaosExperiment } from './chaos.js';
import { stringifyYaml } from './yaml.js';

export type DRScenarioType =
  | 'POSTGRES_VOLUME_CORRUPTION'
  | 'NAMESPACE_ACCIDENTAL_DELETION'
  | 'ETCD_SPLIT_BRAIN_EMULATION';

export interface DRDrillStep {
  name: string;
  durationMs: number;
  status: 'COMPLETED' | 'FAILED' | 'SKIPPED';
  detail: string;
}

export interface DRDrillResult {
  drillId: string;
  scenario: DRScenarioType;
  executedAt: string;
  targetNamespace: string;
  rtoSeconds: number; // Recovery Time Objective
  rpoHours: number; // Recovery Point Objective (snapshot freshness)
  dataIntegrityPct: number;
  slaTargetSeconds: number;
  slaGrade: 'A+' | 'A' | 'B' | 'F';
  status: 'SUCCESS' | 'FAILED' | 'DEGRADED';
  steps: DRDrillStep[];
  complianceReport: string;
}

export interface DRScorecard {
  readinessScore: number;
  grade: 'A+' | 'A' | 'B' | 'F';
  lastDrillAt: string;
  averageRtoSeconds: number;
  averageRpoHours: number;
  snapshotsAvailable: number;
  recentDrills: DRDrillResult[];
}

/** Scratch namespace every drill restores into — never a production namespace. */
export const DR_SCRATCH_NAMESPACE = 'vow-dr-scratch';
/** Namespace the Velero app (and its Backup/Restore CRs) lives in. */
export const DR_VELERO_NAMESPACE = 'velero';
/** SLA target every drill is graded against (seconds). */
export const DR_SLA_TARGET_SECONDS = 60;

/**
 * The etcd scenario is refused, not simulated: there is no safe
 * in-cluster way to emulate a split brain, and the only etcd tooling
 * in the repo (src/k3s_etcd.sh snapshot/restore) operates on live etcd
 * with downtime and quorum/stranding risk (Batch D2).
 */
export const ETCD_SCENARIO_REFUSAL =
  'DR scenario ETCD_SPLIT_BRAIN_EMULATION is refused: it would require src/k3s_etcd.sh snapshot/restore against the live etcd (downtime and quorum/stranding risk, Batch D2). The scenario is not wired to any etcd tooling; remove it or implement a dedicated etcd drill path.';

/** Label marking a Velero Backup/Restore as belonging to a drill (value: the drill id). */
const DRILL_LABEL = 'vow.io/dr-drill';
/** Label carrying the drill scenario on the Velero objects. */
const SCENARIO_LABEL = 'vow.io/dr-scenario';
/** Annotation prefix for the measured values the runner records on the Velero objects. */
const ANNOTATION_PREFIX = 'dr.vow.io/';

const BACKUP_POLL_ATTEMPTS = 60;
const RESTORE_POLL_ATTEMPTS = 60;
const READINESS_POLL_ATTEMPTS = 36;
const POLL_INTERVAL_MS = 5000;

/** Injectable seams (Batch C pattern). Defaults hit the real cluster. */
export interface DrDeps {
  /** Cluster probe (default: new K8sClient().getTelemetry().isConnected). */
  probeCluster?: () => Promise<boolean>;
  /** List pods in a namespace (default: new K8sClient().getPods(ns)). */
  listPods?: (namespace: string) => Promise<PodInfo[]>;
  /** Inject the fault (default: chaos.injectPodKill). */
  injectFault?: (namespace: string, podName: string) => Promise<ChaosExperiment>;
  /** Run a command (default: processManager.runCommandAndWait). */
  run?: (
    command: string,
    args: string[],
    options: RunCommandOptions
  ) => Promise<CommandWaitResult>;
  /** Sleep between polls (default: real setTimeout). */
  sleep?: (ms: number) => Promise<void>;
  /** Project root for kubectl cwd (default: findProjectRoot()). */
  projectRoot?: string;
}

function defaultProbeCluster(): Promise<boolean> {
  return new K8sClient().getTelemetry().then((t) => t.isConnected);
}

function defaultListPods(namespace: string): Promise<PodInfo[]> {
  return new K8sClient().getPods(namespace);
}

function defaultRun(
  command: string,
  args: string[],
  options: RunCommandOptions
): Promise<CommandWaitResult> {
  return processManager.runCommandAndWait(command, args, options);
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

type RunFn = NonNullable<DrDeps['run']>;

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function gradeForRto(rtoSeconds: number): DRDrillResult['slaGrade'] {
  if (rtoSeconds < 30) return 'A+';
  if (rtoSeconds < 60) return 'A';
  return 'B';
}

function isDrScenario(value: string): value is DRScenarioType {
  return (
    value === 'POSTGRES_VOLUME_CORRUPTION' ||
    value === 'NAMESPACE_ACCIDENTAL_DELETION' ||
    value === 'ETCD_SPLIT_BRAIN_EMULATION'
  );
}

function targetNamespaceFor(scenario: DRScenarioType): string {
  switch (scenario) {
    case 'POSTGRES_VOLUME_CORRUPTION':
      return 'postgres';
    case 'NAMESPACE_ACCIDENTAL_DELETION':
      return 'nextcloud';
    case 'ETCD_SPLIT_BRAIN_EMULATION':
      // Defense in depth: the public entry point refuses this scenario
      // before any cluster access; this keeps the mapping total.
      throw new Error(ETCD_SCENARIO_REFUSAL);
  }
}

/** kubectl stderr that means "the API server cannot be reached". */
function isClusterConnectionError(stderr: string): boolean {
  return /connection refused|did not respond|no such host|The connection to the server|i\/o timeout|context deadline exceeded|unable to connect/i.test(
    stderr
  );
}

/** kubectl stderr that means "the resource type (CRD) does not exist". */
function isResourceTypeMissing(stderr: string): boolean {
  return /the server could not find the requested resource|the server doesn't have a resource type|no matching resources/i.test(
    stderr
  );
}

/**
 * Assert a kubectl result: connection failures become
 * ClusterUnavailableError (503 at the route), other failures become a
 * plain Error carrying the stderr detail. Never swallows a failure.
 */
function assertKubectlSuccess(res: CommandWaitResult, label: string): void {
  if (res.code === 0) return;
  const stderr = (res.stderr || res.stdout || '').trim();
  if (isClusterConnectionError(stderr)) throw new ClusterUnavailableError();
  throw new Error(`${label} failed: ${stderr.slice(0, 500) || `exit ${res.code}`}`);
}

type JsonRecord = Record<string, unknown>;

function asRecord(value: unknown): JsonRecord | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as JsonRecord)
    : null;
}

function asStringRecord(value: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  const rec = asRecord(value);
  if (!rec) return out;
  for (const [key, entry] of Object.entries(rec)) {
    if (typeof entry === 'string') out[key] = entry;
  }
  return out;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function parseFiniteNumber(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/** The Velero fields the drill and the scorecard read, parsed defensively. */
interface VeleroObject {
  name: string;
  creationTimestamp?: string;
  labels: Record<string, string>;
  annotations: Record<string, string>;
  phase?: string;
  startTimestamp?: string;
  completionTimestamp?: string;
  totalItems?: number;
  itemsRestored?: number;
  includedNamespaces: string[];
  namespaceMapping: Record<string, string>;
}

function parseVeleroObject(raw: unknown): VeleroObject | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const metadata = asRecord(rec.metadata) ?? {};
  const spec = asRecord(rec.spec) ?? {};
  const status = asRecord(rec.status) ?? {};
  const progress = asRecord(status.progress) ?? {};
  const name = typeof metadata.name === 'string' ? metadata.name : '';
  if (!name) return null;
  return {
    name,
    creationTimestamp:
      typeof metadata.creationTimestamp === 'string'
        ? metadata.creationTimestamp
        : undefined,
    labels: asStringRecord(metadata.labels),
    annotations: asStringRecord(metadata.annotations),
    phase: typeof status.phase === 'string' ? status.phase : undefined,
    startTimestamp:
      typeof status.startTimestamp === 'string' ? status.startTimestamp : undefined,
    completionTimestamp:
      typeof status.completionTimestamp === 'string'
        ? status.completionTimestamp
        : undefined,
    totalItems: asNumber(progress.totalItems),
    itemsRestored: asNumber(progress.itemsRestored),
    includedNamespaces: Array.isArray(spec.includedNamespaces)
      ? spec.includedNamespaces.filter(
          (entry): entry is string => typeof entry === 'string'
        )
      : [],
    namespaceMapping: asStringRecord(spec.namespaceMapping),
  };
}

/**
 * `kubectl get <kind> -n velero -o json`, parsed. A missing CRD means
 * Velero is not installed: that is a ClusterUnavailableError (the drill
 * cannot run without it), not an empty list. A connection failure is
 * likewise ClusterUnavailableError; anything else throws a plain Error.
 */
async function listVeleroObjects(
  kind: string,
  run: RunFn,
  projectRoot: string
): Promise<VeleroObject[]> {
  const res = await run('kubectl', ['get', kind, '-n', DR_VELERO_NAMESPACE, '-o', 'json'], {
    cwd: projectRoot, cwdRoot: projectRoot,
  });
  if (res.code !== 0) {
    const stderr = (res.stderr || res.stdout || '').trim();
    if (isClusterConnectionError(stderr)) throw new ClusterUnavailableError();
    if (isResourceTypeMissing(stderr)) {
      throw new ClusterUnavailableError(
        `Velero is not installed: the Velero CRDs (${kind}) are not present on the cluster`
      );
    }
    throw new Error(
      `kubectl get ${kind} failed: ${stderr.slice(0, 500) || `exit ${res.code}`}`
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(res.stdout) as unknown;
  } catch {
    throw new Error(`kubectl get ${kind} returned unparseable JSON.`);
  }
  const items = asRecord(parsed)?.items;
  if (!Array.isArray(items)) {
    throw new Error(`kubectl get ${kind} returned JSON without an items array.`);
  }
  return items
    .map((item) => parseVeleroObject(item))
    .filter((obj): obj is VeleroObject => obj !== null);
}

/**
 * `kubectl get <kind> <name> -n velero -o json`, parsed. Returns null
 * when the object (or its CRD) does not exist; throws
 * ClusterUnavailableError on connection failure and Error otherwise.
 */
async function getVeleroObject(
  kind: string,
  name: string,
  run: RunFn,
  projectRoot: string
): Promise<VeleroObject | null> {
  const res = await run(
    'kubectl',
    ['get', kind, name, '-n', DR_VELERO_NAMESPACE, '-o', 'json'],
    { cwd: projectRoot, cwdRoot: projectRoot }
  );
  if (res.code !== 0) {
    const stderr = (res.stderr || res.stdout || '').trim();
    if (isClusterConnectionError(stderr)) throw new ClusterUnavailableError();
    if (isResourceTypeMissing(stderr) || /\(NotFound\)|not found/i.test(stderr)) {
      return null;
    }
    throw new Error(
      `kubectl get ${kind} ${name} failed: ${stderr.slice(0, 500) || `exit ${res.code}`}`
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(res.stdout) as unknown;
  } catch {
    throw new Error(`kubectl get ${kind} ${name} returned unparseable JSON.`);
  }
  return parseVeleroObject(parsed);
}

/** `kubectl apply -f -` with the manifest on stdin (objects, never interpolation). */
async function applyManifest(
  manifest: string,
  run: RunFn,
  projectRoot: string,
  label: string
): Promise<void> {
  const res = await run('kubectl', ['apply', '-f', '-'], {
    cwd: projectRoot, cwdRoot: projectRoot,
    input: manifest,
  });
  assertKubectlSuccess(res, label);
}

/** `kubectl annotate <kind> <name> -n velero k=v ... --overwrite`. */
async function annotateVeleroObject(
  kind: string,
  name: string,
  pairs: Record<string, string>,
  run: RunFn,
  projectRoot: string
): Promise<void> {
  const args = [
    'annotate',
    kind,
    name,
    '-n',
    DR_VELERO_NAMESPACE,
    ...Object.entries(pairs).map(([key, value]) => `${key}=${value}`),
    '--overwrite',
  ];
  const res = await run('kubectl', args, { cwd: projectRoot, cwdRoot: projectRoot });
  assertKubectlSuccess(res, `kubectl annotate ${kind} ${name}`);
}

/** Velero phases that end a Backup/Restore (no further transitions). */
const TERMINAL_PHASES = new Set([
  'Completed',
  'Failed',
  'FailedValidation',
  'PartiallyFailed',
]);

/**
 * Poll a Velero Backup/Restore until phase Completed. A terminal
 * failure phase throws; a phase that never settles throws after the
 * bounded attempts. Returns the Completed object.
 */
async function waitForVeleroPhase(
  kind: string,
  name: string,
  run: RunFn,
  projectRoot: string,
  sleep: (ms: number) => Promise<void>,
  attempts: number,
  label: string
): Promise<VeleroObject> {
  let last: VeleroObject | null = null;
  for (let i = 0; i < attempts; i++) {
    const obj = await getVeleroObject(kind, name, run, projectRoot);
    if (!obj) {
      throw new Error(
        `${label} ${name} disappeared from namespace ${DR_VELERO_NAMESPACE} while waiting for it to complete.`
      );
    }
    last = obj;
    if (obj.phase === 'Completed') return obj;
    if (obj.phase !== undefined && TERMINAL_PHASES.has(obj.phase)) {
      throw new Error(`${label} ${name} ended in phase ${obj.phase}.`);
    }
    if (i < attempts - 1) await sleep(POLL_INTERVAL_MS);
  }
  throw new Error(
    `${label} ${name} did not reach phase Completed within ${Math.round((attempts * POLL_INTERVAL_MS) / 1000)}s (last observed phase: ${last?.phase ?? 'unknown'}).`
  );
}

function countContainers(pods: PodInfo[]): {
  readyContainers: number;
  totalContainers: number;
} {
  let readyContainers = 0;
  let totalContainers = 0;
  for (const pod of pods) {
    for (const container of pod.containers) {
      totalContainers += 1;
      if (container.ready) readyContainers += 1;
    }
  }
  return { readyContainers, totalContainers };
}

function isPodReady(pod: PodInfo): boolean {
  return (
    pod.status === 'Running' &&
    pod.containers.length > 0 &&
    pod.containers.every((container) => container.ready)
  );
}

/**
 * Poll the scratch namespace until every restored pod is Running with
 * all containers ready. Returns whether readiness was observed plus
 * the last observed pod set (so the caller can measure integrity from
 * what the restore actually produced even when the probe times out).
 */
async function waitForScratchReady(
  listPods: (namespace: string) => Promise<PodInfo[]>,
  sleep: (ms: number) => Promise<void>
): Promise<{ ready: boolean; pods: PodInfo[] }> {
  let lastPods: PodInfo[] = [];
  for (let i = 0; i < READINESS_POLL_ATTEMPTS; i++) {
    const pods = await listPods(DR_SCRATCH_NAMESPACE);
    lastPods = pods;
    if (pods.length > 0 && pods.every(isPodReady)) {
      return { ready: true, pods };
    }
    if (i < READINESS_POLL_ATTEMPTS - 1) await sleep(POLL_INTERVAL_MS);
  }
  return { ready: false, pods: lastPods };
}

interface ReportExtras {
  backupName: string;
  restoreName: string | null;
  integritySource: string;
  annotationNote?: string;
}

/**
 * The drill report: measured values only. It is a drill record, not an
 * audit certificate — it states its sources and certifies nothing
 * beyond the observed run.
 */
function buildComplianceReport(
  result: Omit<DRDrillResult, 'complianceReport'>,
  extras: ReportExtras
): string {
  const lines = [
    '# Disaster Recovery Drill Report (measured values only)',
    `- **Drill ID:** ${result.drillId}`,
    `- **Scenario:** ${result.scenario}`,
    `- **Target Namespace:** ${result.targetNamespace}`,
    `- **Restored Into (scratch):** ${DR_SCRATCH_NAMESPACE}`,
    `- **Timestamp:** ${result.executedAt}`,
    `- **Velero Backup:** ${extras.backupName}`,
    `- **Velero Restore:** ${extras.restoreName ?? 'none (restore did not run)'}`,
    `- **Measured RTO:** ${result.rtoSeconds}s (SLA Target: ${result.slaTargetSeconds}s) -> ${result.rtoSeconds <= result.slaTargetSeconds ? 'PASSED' : 'MISSED'}`,
    `- **Measured RPO:** ${result.rpoHours}h`,
    `- **Data Integrity:** ${result.dataIntegrityPct}% (${extras.integritySource})`,
    `- **Status:** ${result.status} (Grade: ${result.slaGrade})`,
  ];
  if (extras.annotationNote) {
    lines.push(`- **Note:** ${extras.annotationNote}`);
  }
  lines.push(
    '',
    "Values above are measurements from this drill's Velero Backup/Restore objects and readiness probes. This record certifies nothing beyond the observed run; it is not an ISO/IEC 27001 or SOC 2 audit certificate.",
    `Restored workload left running in ${DR_SCRATCH_NAMESPACE} for inspection; delete the namespace to clean up.`
  );
  return lines.join('\n');
}

/**
 * Reconstruct one drill record from its Velero objects. Returns null
 * when the objects are not a drill record (unknown scenario label) or
 * the drill is still in flight (a non-terminal phase). Measured values
 * come from the runner's annotations when present; otherwise they are
 * derived from Velero's own timestamps and counters, and when even
 * those are absent the value is 0 and the step detail says it is
 * unverified — fail-closed, never invented.
 */
function reconstructDrill(
  backup: VeleroObject,
  restore: VeleroObject | null
): DRDrillResult | null {
  const drillId = backup.labels[DRILL_LABEL];
  const scenario = backup.labels[SCENARIO_LABEL];
  if (!drillId || !scenario || !isDrScenario(scenario)) return null;
  if (backup.phase !== undefined && !TERMINAL_PHASES.has(backup.phase)) {
    return null; // in flight
  }
  if (restore && restore.phase !== undefined && !TERMINAL_PHASES.has(restore.phase)) {
    return null; // restore in flight
  }
  const executedAt = backup.creationTimestamp ?? restore?.creationTimestamp ?? '';
  if (!executedAt) return null;
  const targetNamespace =
    backup.includedNamespaces[0] ??
    Object.keys(restore?.namespaceMapping ?? {})[0] ??
    'unknown';

  const annotated = (key: string): string | undefined =>
    backup.annotations[`${ANNOTATION_PREFIX}${key}`];
  const annRto = parseFiniteNumber(annotated('rto-seconds'));
  const annRpo = parseFiniteNumber(annotated('rpo-hours'));
  const annIntegrity = parseFiniteNumber(annotated('data-integrity-pct'));
  const annStatus = annotated('status');
  const annGrade = annotated('grade');

  let rtoSeconds: number;
  let rpoHours: number;
  let dataIntegrityPct: number;
  let integritySource: string;
  if (annRto !== undefined && annRpo !== undefined && annIntegrity !== undefined) {
    rtoSeconds = annRto;
    rpoHours = annRpo;
    dataIntegrityPct = annIntegrity;
    integritySource =
      'measured by the drill runner during the live run (recorded on the Backup object)';
  } else {
    // Fallback: Velero's own timestamps and counters. Restore duration
    // stands in for RTO (fault-to-ready timing is only recorded by the
    // runner's annotations); backup age at restore start is the RPO.
    rtoSeconds =
      restore?.startTimestamp && restore?.completionTimestamp
        ? round1(
            Math.max(
              0,
              (Date.parse(restore.completionTimestamp) -
                Date.parse(restore.startTimestamp)) /
                1000
            )
          )
        : 0;
    rpoHours =
      backup.creationTimestamp && restore?.startTimestamp
        ? round1(
            Math.max(
              0,
              (Date.parse(restore.startTimestamp) -
                Date.parse(backup.creationTimestamp)) /
                3600000
            )
          )
        : 0;
    if (restore?.totalItems !== undefined && restore.totalItems > 0) {
      dataIntegrityPct = round1(
        (100 * (restore.itemsRestored ?? 0)) / restore.totalItems
      );
      integritySource =
        'Velero Restore progress counters (itemsRestored/totalItems)';
    } else {
      dataIntegrityPct = 0;
      integritySource =
        'unverified — no progress counters or drill annotations on the Restore object (reported as 0%)';
    }
  }

  const backupFailed = backup.phase !== 'Completed';
  const restoreFailed = restore !== null && restore.phase !== 'Completed';
  const noRestore = restore === null;
  let status: DRDrillResult['status'];
  let slaGrade: DRDrillResult['slaGrade'];
  if (
    (annStatus === 'SUCCESS' || annStatus === 'FAILED' || annStatus === 'DEGRADED') &&
    (annGrade === 'A+' || annGrade === 'A' || annGrade === 'B' || annGrade === 'F')
  ) {
    status = annStatus;
    slaGrade = annGrade;
  } else if (backupFailed || noRestore || restoreFailed) {
    status = 'FAILED';
    slaGrade = 'F';
  } else if (rtoSeconds > DR_SLA_TARGET_SECONDS) {
    status = 'DEGRADED';
    slaGrade = 'B';
  } else {
    status = 'SUCCESS';
    slaGrade = gradeForRto(rtoSeconds);
  }

  const steps: DRDrillStep[] = [];
  const backupDurationMs =
    backup.startTimestamp && backup.completionTimestamp
      ? Math.max(
          0,
          Date.parse(backup.completionTimestamp) - Date.parse(backup.startTimestamp)
        )
      : 0;
  steps.push({
    name: `Velero backup ${backup.name}`,
    durationMs: backupDurationMs,
    status: backup.phase === 'Completed' ? 'COMPLETED' : 'FAILED',
    detail:
      `phase ${backup.phase ?? 'unknown'}; created ${backup.creationTimestamp ?? 'unknown'}; ` +
      `namespaces: ${backup.includedNamespaces.join(', ') || 'unknown'}. ` +
      (annRto !== undefined
        ? 'Measured values recorded by the drill runner.'
        : 'Reconstructed from Velero object timestamps and counters.'),
  });
  if (restore) {
    const restoreDurationMs =
      restore.startTimestamp && restore.completionTimestamp
        ? Math.max(
            0,
            Date.parse(restore.completionTimestamp) -
              Date.parse(restore.startTimestamp)
          )
        : 0;
    steps.push({
      name: `Velero restore ${restore.name}`,
      durationMs: restoreDurationMs,
      status: restore.phase === 'Completed' ? 'COMPLETED' : 'FAILED',
      detail:
        `phase ${restore.phase ?? 'unknown'}; ` +
        (restore.totalItems !== undefined
          ? `${restore.itemsRestored ?? 0}/${restore.totalItems} items restored. `
          : 'Velero reported no progress counters. ') +
        (annRto !== undefined
          ? 'Measured values recorded by the drill runner.'
          : 'Reconstructed from Velero object timestamps and counters.'),
    });
  } else {
    steps.push({
      name: 'Velero restore',
      durationMs: 0,
      status: 'SKIPPED',
      detail:
        'No Restore object with this drill label exists; the drill never restored.',
    });
  }

  const partial: Omit<DRDrillResult, 'complianceReport'> = {
    drillId,
    scenario,
    executedAt,
    targetNamespace,
    rtoSeconds,
    rpoHours,
    dataIntegrityPct,
    slaTargetSeconds: DR_SLA_TARGET_SECONDS,
    slaGrade,
    status,
    steps,
  };
  return {
    ...partial,
    complianceReport: buildComplianceReport(partial, {
      backupName: backup.name,
      restoreName: restore?.name ?? null,
      integritySource,
    }),
  };
}

/**
 * Scorecard from real Velero state: the snapshot count is the real
 * number of Velero Backup objects, drill history is reconstructed from
 * drill-labelled Backup/Restore pairs, and readiness/grade are computed
 * from the measured results (70% success rate + 30% mean integrity over
 * the recent drills). With no drills on record the score is 0 / F —
 * unproven, not 98 / A+. Throws ClusterUnavailableError with no cluster
 * or no Velero.
 */
export async function getDRScorecard(deps: DrDeps = {}): Promise<DRScorecard> {
  const probeCluster = deps.probeCluster ?? defaultProbeCluster;
  if (!(await probeCluster())) {
    throw new ClusterUnavailableError();
  }
  const run = deps.run ?? defaultRun;
  const projectRoot = deps.projectRoot ?? findProjectRoot();

  const backups = await listVeleroObjects('backups.velero.io', run, projectRoot);
  const restores = await listVeleroObjects('restores.velero.io', run, projectRoot);
  const restoreByDrill = new Map<string, VeleroObject>();
  for (const restore of restores) {
    const id = restore.labels[DRILL_LABEL];
    if (id) restoreByDrill.set(id, restore);
  }

  const drills: DRDrillResult[] = [];
  for (const backup of backups) {
    const drillId = backup.labels[DRILL_LABEL];
    if (!drillId) continue;
    const record = reconstructDrill(backup, restoreByDrill.get(drillId) ?? null);
    if (record) drills.push(record);
  }
  drills.sort((a, b) => Date.parse(b.executedAt) - Date.parse(a.executedAt));
  const recent = drills.slice(0, 10);
  const snapshotsAvailable = backups.length;

  if (recent.length === 0) {
    return {
      readinessScore: 0,
      grade: 'F',
      lastDrillAt: '',
      averageRtoSeconds: 0,
      averageRpoHours: 0,
      snapshotsAvailable,
      recentDrills: [],
    };
  }

  const successCount = recent.filter((d) => d.status === 'SUCCESS').length;
  const meanIntegrity =
    recent.reduce((sum, d) => sum + d.dataIntegrityPct, 0) / recent.length / 100;
  const readinessScore = Math.round(
    100 * (0.7 * (successCount / recent.length) + 0.3 * meanIntegrity)
  );
  const grade: DRScorecard['grade'] =
    readinessScore >= 95 ? 'A+' : readinessScore >= 90 ? 'A' : readinessScore >= 80 ? 'B' : 'F';

  return {
    readinessScore,
    grade,
    lastDrillAt: recent[0]?.executedAt ?? '',
    averageRtoSeconds: round1(
      recent.reduce((sum, d) => sum + d.rtoSeconds, 0) / recent.length
    ),
    averageRpoHours: round1(
      recent.reduce((sum, d) => sum + d.rpoHours, 0) / recent.length
    ),
    snapshotsAvailable,
    recentDrills: recent,
  };
}

/**
 * Execute a live DR drill: Velero backup -> real fault injection ->
 * Velero restore into the scratch namespace -> readiness probe ->
 * integrity verification. Every value in the result is measured during
 * the run. The etcd scenario is refused before any cluster access.
 * Throws ClusterUnavailableError with no cluster, no Velero, or a
 * cluster that dies during a measurement step. Step failures are
 * captured in the result (drill FAILED), never hidden.
 */
export async function executeDisasterRecoveryDrill(
  scenario: DRScenarioType,
  deps: DrDeps = {}
): Promise<DRDrillResult> {
  if (scenario === 'ETCD_SPLIT_BRAIN_EMULATION') {
    throw new Error(ETCD_SCENARIO_REFUSAL);
  }
  const probeCluster = deps.probeCluster ?? defaultProbeCluster;
  if (!(await probeCluster())) {
    throw new ClusterUnavailableError();
  }
  const run = deps.run ?? defaultRun;
  const listPods = deps.listPods ?? defaultListPods;
  const injectFault = deps.injectFault ?? injectPodKill;
  const sleep = deps.sleep ?? defaultSleep;
  const projectRoot = deps.projectRoot ?? findProjectRoot();

  const targetNamespace = targetNamespaceFor(scenario);
  const stamp = Date.now().toString();
  const drillId = `dr-drill-${stamp}`;
  const backupName = `dr-backup-${stamp}`;
  const restoreName = `dr-restore-${stamp}`;
  const executedAt = new Date().toISOString();
  const steps: DRDrillStep[] = [];

  // State the finalizer reads. Null means that phase never produced a
  // measurement (its step failed or was skipped); the finalizer reports
  // 0 for the unmeasured value and the steps say why.
  let backupObj: VeleroObject | null = null;
  let restoreObj: VeleroObject | null = null;
  let backupApplyMs: number | null = null;
  let restoreStartMs: number | null = null;
  let faultStartMs: number | null = null;
  let probeDoneMs: number | null = null;
  let integrityPct: number | null = null;
  let integritySource: string | null = null;

  /** Run one step, recording its real duration and outcome. Cluster loss propagates. */
  async function runStep<T>(
    name: string,
    fn: () => Promise<{ value: T; detail: string }>
  ): Promise<{ ok: true; value: T } | { ok: false }> {
    const started = Date.now();
    try {
      const { value, detail } = await fn();
      steps.push({
        name,
        durationMs: Math.max(0, Date.now() - started),
        status: 'COMPLETED',
        detail,
      });
      return { ok: true, value };
    } catch (err) {
      if (err instanceof ClusterUnavailableError) throw err;
      steps.push({
        name,
        durationMs: Math.max(0, Date.now() - started),
        status: 'FAILED',
        detail: messageOf(err),
      });
      return { ok: false };
    }
  }

  function skipStep(name: string, detail: string): void {
    steps.push({ name, durationMs: 0, status: 'SKIPPED', detail });
  }

  /** Build the result from the measured state. Annotation is best-effort bookkeeping. */
  const finalize = async (): Promise<DRDrillResult> => {
    const probeEndMs = probeDoneMs ?? Date.now();
    const rtoSeconds =
      faultStartMs !== null
        ? round1(Math.max(0, (probeEndMs - faultStartMs) / 1000))
        : 0;
    let rpoHours = 0;
    if (backupObj?.creationTimestamp && restoreStartMs !== null) {
      rpoHours = round1(
        Math.max(
          0,
          (restoreStartMs - Date.parse(backupObj.creationTimestamp)) / 3600000
        )
      );
    } else if (backupApplyMs !== null && restoreStartMs !== null) {
      // Backup creationTimestamp missing: fall back to the locally
      // measured apply time (seconds from the server timestamp).
      rpoHours = round1(
        Math.max(0, (restoreStartMs - backupApplyMs) / 3600000)
      );
    }
    const dataIntegrityPct = integrityPct ?? 0;
    const allCompleted =
      steps.length > 0 && steps.every((step) => step.status === 'COMPLETED');
    const status: DRDrillResult['status'] = !allCompleted
      ? 'FAILED'
      : rtoSeconds > DR_SLA_TARGET_SECONDS
        ? 'DEGRADED'
        : 'SUCCESS';
    const slaGrade: DRDrillResult['slaGrade'] =
      status === 'FAILED' ? 'F' : gradeForRto(rtoSeconds);

    const partial: Omit<DRDrillResult, 'complianceReport'> = {
      drillId,
      scenario,
      executedAt,
      targetNamespace,
      rtoSeconds,
      rpoHours,
      dataIntegrityPct,
      slaTargetSeconds: DR_SLA_TARGET_SECONDS,
      slaGrade,
      status,
      steps: [...steps],
    };

    // Record the measured values on the Velero objects so the scorecard
    // reconstructs this drill from the cluster (not from process memory).
    // Best effort: a failure here must not void the drill's measurements.
    let annotationNote: string | undefined;
    if (backupObj) {
      const pairs: Record<string, string> = {
        [`${ANNOTATION_PREFIX}rto-seconds`]: String(rtoSeconds),
        [`${ANNOTATION_PREFIX}rpo-hours`]: String(rpoHours),
        [`${ANNOTATION_PREFIX}data-integrity-pct`]: String(dataIntegrityPct),
        [`${ANNOTATION_PREFIX}status`]: status,
        [`${ANNOTATION_PREFIX}grade`]: slaGrade,
      };
      try {
        await annotateVeleroObject('backup', backupObj.name, pairs, run, projectRoot);
        if (restoreObj) {
          await annotateVeleroObject(
            'restore',
            restoreObj.name,
            pairs,
            run,
            projectRoot
          );
        }
      } catch (err) {
        annotationNote = `Drill measurements could not be recorded on the Velero objects (${messageOf(err)}); this drill may be missing from the scorecard history until the annotations are repaired.`;
      }
    }

    return {
      ...partial,
      complianceReport: buildComplianceReport(partial, {
        backupName,
        restoreName: restoreObj?.name ?? null,
        integritySource:
          integritySource ?? 'not measured — no restore ran (reported as 0%)',
        annotationNote,
      }),
    };
  };

  // Preflight: Velero must exist (its CRDs present) before anything
  // destructive happens. This also fails closed when the cluster is
  // reachable but Velero was never installed.
  await listVeleroObjects('backups.velero.io', run, projectRoot);

  // Step 1: scratch namespace (restore target; never production).
  const nsStep = await runStep('Scratch namespace preparation', async () => {
    const manifest = stringifyYaml({
      apiVersion: 'v1',
      kind: 'Namespace',
      metadata: {
        name: DR_SCRATCH_NAMESPACE,
        labels: { 'app.kubernetes.io/part-of': 'vow-dr-drill' },
      },
    });
    await applyManifest(
      manifest,
      run,
      projectRoot,
      'kubectl apply scratch namespace'
    );
    return {
      value: undefined,
      detail: `Namespace ${DR_SCRATCH_NAMESPACE} applied (restore target; production namespaces are never restored into).`,
    };
  });
  if (!nsStep.ok) {
    skipStep('Velero backup', 'Skipped: the scratch namespace could not be prepared.');
    skipStep('Fault injection', 'Skipped: the drill could not start.');
    skipStep('Velero restore', 'Skipped: the drill could not start.');
    skipStep('Readiness probe', 'Skipped: the drill could not start.');
    skipStep('Data integrity verification', 'Skipped: the drill could not start.');
    return finalize();
  }

  // Step 2: Velero backup of the target namespace.
  const backupStep = await runStep('Velero backup', async () => {
    backupApplyMs = Date.now();
    const manifest = stringifyYaml({
      apiVersion: 'velero.io/v1',
      kind: 'Backup',
      metadata: {
        name: backupName,
        namespace: DR_VELERO_NAMESPACE,
        labels: { [DRILL_LABEL]: drillId, [SCENARIO_LABEL]: scenario },
      },
      spec: { includedNamespaces: [targetNamespace] },
    });
    await applyManifest(
      manifest,
      run,
      projectRoot,
      `kubectl apply Velero Backup ${backupName}`
    );
    const completed = await waitForVeleroPhase(
      'backup',
      backupName,
      run,
      projectRoot,
      sleep,
      BACKUP_POLL_ATTEMPTS,
      'Velero backup'
    );
    backupObj = completed;
    return {
      value: completed,
      detail: `Backup ${backupName} Completed; created ${completed.creationTimestamp ?? 'unknown'}; namespaces: ${completed.includedNamespaces.join(', ') || targetNamespace}.`,
    };
  });
  if (!backupStep.ok) {
    // No Completed backup: injecting a fault now would leave the drill
    // with no restore point. Everything downstream is skipped.
    skipStep(
      'Fault injection',
      'Skipped: no Completed backup exists to restore from — injecting a fault without a restore point would be unsafe.'
    );
    skipStep('Velero restore', 'Skipped: no Completed backup to restore.');
    skipStep('Readiness probe', 'Skipped: no restore ran.');
    skipStep('Data integrity verification', 'Skipped: no restore ran.');
    return finalize();
  }

  // Step 3: real fault injection (the backup above is the restore
  // point). A failed injection does NOT stop the drill: the restore can
  // still be measured, and the drill is FAILED regardless.
  await runStep('Fault injection', async () => {
    const pods = await listPods(targetNamespace);
    const target = pods.find((pod) => pod.status === 'Running');
    if (!target) {
      throw new Error(
        `No Running pod in namespace ${targetNamespace} to inject a fault into.`
      );
    }
    faultStartMs = Date.now();
    const experiment = await injectFault(targetNamespace, target.name);
    if (experiment.status !== 'completed') {
      throw new Error(`Fault injection did not complete: ${experiment.details}`);
    }
    return {
      value: experiment,
      detail: `Terminated pod ${target.name} via chaos injectPodKill; ${experiment.details}`,
    };
  });

  // Step 4: Velero restore into the scratch namespace.
  const restoreStep = await runStep('Velero restore', async () => {
    restoreStartMs = Date.now();
    const manifest = stringifyYaml({
      apiVersion: 'velero.io/v1',
      kind: 'Restore',
      metadata: {
        name: restoreName,
        namespace: DR_VELERO_NAMESPACE,
        labels: { [DRILL_LABEL]: drillId, [SCENARIO_LABEL]: scenario },
      },
      spec: {
        backupName,
        namespaceMapping: { [targetNamespace]: DR_SCRATCH_NAMESPACE },
        restorePVs: true,
        existingResourcePolicy: 'update',
      },
    });
    await applyManifest(
      manifest,
      run,
      projectRoot,
      `kubectl apply Velero Restore ${restoreName}`
    );
    const completed = await waitForVeleroPhase(
      'restore',
      restoreName,
      run,
      projectRoot,
      sleep,
      RESTORE_POLL_ATTEMPTS,
      'Velero restore'
    );
    restoreObj = completed;
    const progress =
      completed.totalItems !== undefined && completed.totalItems > 0
        ? `${completed.itemsRestored ?? 0}/${completed.totalItems} items restored`
        : 'Velero reported no progress counters';
    return {
      value: completed,
      detail: `Restore ${restoreName} Completed into ${DR_SCRATCH_NAMESPACE} (namespace mapping ${targetNamespace} -> ${DR_SCRATCH_NAMESPACE}); ${progress}.`,
    };
  });
  if (!restoreStep.ok) {
    skipStep(
      'Readiness probe',
      'Skipped: the restore did not complete, so there is no restored workload to probe.'
    );
    skipStep(
      'Data integrity verification',
      'Skipped: the restore did not complete, so there is no restored data to verify.'
    );
    return finalize();
  }

  // Step 5: readiness probe of the restored workload (starts the RTO clock's end).
  await runStep('Readiness probe', async () => {
    const probe = await waitForScratchReady(listPods, sleep);
    probeDoneMs = Date.now();
    if (!probe.ready) {
      const { readyContainers, totalContainers } = countContainers(probe.pods);
      throw new Error(
        `Restored workload in ${DR_SCRATCH_NAMESPACE} did not reach Ready within ${Math.round((READINESS_POLL_ATTEMPTS * POLL_INTERVAL_MS) / 1000)}s (${probe.pods.length} pod(s) present, ${readyContainers}/${totalContainers} containers ready).`
      );
    }
    return {
      value: probe,
      detail: `${probe.pods.length} restored pod(s) Running with all containers ready in ${DR_SCRATCH_NAMESPACE}.`,
    };
  });

  // Step 6: integrity verification. Runs even when the probe timed out:
  // it measures whatever the restore actually produced. Prefers Velero's
  // own item accounting; falls back to the restored pods' ready-container
  // ratio when Velero reports no progress counters.
  await runStep('Data integrity verification', async () => {
    if (
      restoreObj &&
      restoreObj.totalItems !== undefined &&
      restoreObj.totalItems > 0
    ) {
      integrityPct = round1(
        (100 * (restoreObj.itemsRestored ?? 0)) / restoreObj.totalItems
      );
      integritySource = 'Velero Restore progress counters (itemsRestored/totalItems)';
      return {
        value: integrityPct,
        detail: `Velero reports ${restoreObj.itemsRestored ?? 0}/${restoreObj.totalItems} items restored (${integrityPct}%).`,
      };
    }
    const pods = await listPods(DR_SCRATCH_NAMESPACE);
    const { readyContainers, totalContainers } = countContainers(pods);
    integrityPct =
      totalContainers > 0 ? round1((100 * readyContainers) / totalContainers) : 0;
    integritySource = `restored-pod ready-container ratio in ${DR_SCRATCH_NAMESPACE} (Velero reported no progress counters)`;
    return {
      value: integrityPct,
      detail: `Velero reported no progress counters; integrity is the restored-pod ready-container ratio in ${DR_SCRATCH_NAMESPACE}: ${readyContainers}/${totalContainers} containers ready (${integrityPct}%).`,
    };
  });

  return finalize();
}
