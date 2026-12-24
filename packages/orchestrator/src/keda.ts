/**
 * KEDA studio (Phase 2) — LIVE values from the cluster.
 *
 * The old implementation returned three hardcoded ScaledObjects and
 * ran a synthetic per-second loop that mutated an in-memory replica
 * count, reported `scaleToZeroVerified` from a config value
 * (`minReplicas === 0`), invented latencies (18.4 / 42.1 ms), and
 * accepted `virtualUsers` without ever reading it. This version reads
 * every value from the cluster or measures it:
 *
 * - `listScaledObjects` reads real ScaledObject CRs
 *   (`kubectl get scaledobjects -A -o json`) after verifying the KEDA
 *   CRD exists. KEDA ships as a catalog app (`argo/keda`,
 *   kedacore/keda chart) — no k3s script or doc installs it, and the
 *   only other in-repo KEDA mentions are optional per-chart scaler
 *   blocks (vigil/airflow/trino, all disabled) that themselves say
 *   "Requires KEDA installed". So a cluster without KEDA gets an
 *   explicit "KEDA not installed" error (ClusterUnavailableError →
 *   503), never invented ScaledObjects. Enabling the catalog app is
 *   the operator step, like the Hubble install in #160; this code
 *   detects and reports, it does not install.
 * - Replica counts are read live from the target Deployment /
 *   StatefulSet (`status.replicas`, falling back to `spec.replicas`).
 * - `triggerMetadata.currentValue` is null: a ScaledObject CR carries
 *   no live metric value (the HPA's currentMetrics would — that read
 *   is follow-up work, not this slice). `threshold`/`metricName` come
 *   from the trigger's own metadata.
 * - The load test runs a real ephemeral loader pod (a Pod manifest
 *   applied over stdin, `curlimages/curl` image, `restartPolicy:
 *   Never`): `virtualUsers`
 *   background curl workers hit the target workload's Service for
 *   `durationSeconds`, paced at ~`targetRps` in aggregate, with the
 *   pattern shaping worker activity (CONSTANT: all workers whole
 *   run; RAMP: workers join staggered over the run; SPIKE: all
 *   workers only in the middle third). Counts, per-second rates, avg
 *   and p95 latency are aggregated from the workers' real curl
 *   measurements inside the pod and parsed from its logs — never
 *   invented. A workload with no Service of the same name has no HTTP
 *   endpoint to hit, so the load call fails honestly instead of
 *   pretending (that covers the old `nextcloud-worker` /
 *   `postgres-read-replica` targets, which have no HTTP Service).
 * - `scaleToZeroVerified` is OBSERVED: true only when a replica
 *   sample during the load — or during a bounded 60 s settle poll
 *   afterwards, for a `minReplicas: 0` target — actually read 0.
 *   False means "not observed", never "minReplicas > 0".
 * - Latencies are `number | null`: null when the load produced zero
 *   requests (nothing to average), never an invented constant.
 *
 * Throws ClusterUnavailableError when the cluster is unreachable or
 * KEDA is not installed. Live-cluster behaviour is unproven in this
 * sandbox (no kubectl, no cluster) — the unit tests pin the contract
 * with a stubbed command runner.
 */
import { ClusterUnavailableError } from './errors.js';
import { randomBytes } from 'node:crypto';
import { K8sClient } from './k8s.js';
import { findProjectRoot } from './config.js';
import { stringifyYaml } from './yaml.js';
import {
  processManager,
  type CommandWaitResult,
  type RunCommandOptions,
} from './executor.js';

export interface KedaScaledObject {
  id: string;
  name: string;
  namespace: string;
  targetWorkload: string;
  minReplicas: number;
  maxReplicas: number;
  /** Null when the target workload cannot be read (e.g. deleted after the CR was listed). */
  currentReplicas: number | null;
  /**
   * The four trigger kinds this studio catalogues, plus 'other' for
   * any real trigger type outside them (cpu/memory/prometheus on a
   * non-Traefik metric, …) — misclassifying one as a catalogued kind
   * would be fabrication.
   */
  triggerType: 'redis_queue' | 'postgres_connections' | 'traefik_rps' | 'cron_schedule' | 'other';
  triggerMetadata: {
    metricName: string;
    threshold: string;
    /** Null: a ScaledObject CR carries no live metric value. */
    currentValue: string | null;
  };
  status: 'Active' | 'Ready' | 'Paused';
}

export interface SyntheticLoadConfig {
  targetWorkload: string;
  virtualUsers: number;
  durationSeconds: number;
  targetRps: number;
  pattern: 'SPIKE' | 'RAMP' | 'CONSTANT';
}

export interface LoadTestResult {
  executedAt: string;
  targetWorkload: string;
  totalRequests: number;
  successfulRequests: number;
  failedRequests: number;
  /** Null when the load produced zero requests (nothing to average). */
  avgLatencyMs: number | null;
  /** Null when the load produced zero requests (nothing to average). */
  p95LatencyMs: number | null;
  peakRps: number;
  initialReplicas: number;
  peakReplicas: number;
  scaleToZeroVerified: boolean;
  replicaScalingHistory: Array<{ second: number; replicas: number; currentRps: number }>;
}

/** Injectable seams (Batch C pattern). Defaults hit the real cluster. */
export interface KedaDeps {
  /** Cluster probe (default: new K8sClient().getTelemetry().isConnected). */
  probeCluster?: () => Promise<boolean>;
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

export const KEDA_NOT_INSTALLED_MESSAGE =
  'KEDA is not installed in this cluster: the scaledobjects.keda.sh CRD is absent. ' +
  'Enable the keda app in the Argo catalog (argo/keda, kedacore/keda chart) and let it sync first; ' +
  'until the CRD exists this studio stays unavailable.';

/** Image for the ephemeral loader pod: curl only, no hey/k6 binary exists in the allowlist. */
export const KEDA_LOADER_IMAGE = 'curlimages/curl:8.5.0';

/** Poll cadence (seconds) while the loader pod runs. */
const LOAD_POLL_SECONDS = 2;
/** Settle observation for scale-to-zero: 12 polls x 5 s = 60 s max. */
const SETTLE_POLLS = 12;
const SETTLE_POLL_MS = 5000;

/** kubectl stderr that means "the API server cannot be reached". */
function isClusterConnectionError(stderr: string): boolean {
  return /connection refused|did not respond|no such host|The connection to the server|i\/o timeout|context deadline exceeded|unable to connect/i.test(
    stderr
  );
}

/** kubectl stderr that means "the resource (or its CRD) does not exist". */
function isKubectlNotFound(stderr: string): boolean {
  return /\(NotFound\)|not found|the server could not find the requested resource|no matches for kind/i.test(
    stderr
  );
}

type RunFn = NonNullable<KedaDeps['run']>;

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

/**
 * `kubectl <args…>` returning parsed JSON, or null when the resource
 * (or its CRD) does not exist. Throws ClusterUnavailableError on
 * connection failure and Error otherwise / on unparseable output.
 */
async function kubectlGetJsonOrNull(
  args: string[],
  run: RunFn,
  projectRoot: string
): Promise<Record<string, unknown> | null> {
  const res = await run('kubectl', args, { cwd: projectRoot, cwdRoot: projectRoot });
  if (res.code !== 0) {
    const stderr = (res.stderr || res.stdout || '').trim();
    if (isClusterConnectionError(stderr)) throw new ClusterUnavailableError();
    if (isKubectlNotFound(stderr)) return null;
    throw new Error(
      `kubectl ${args.slice(0, 3).join(' ')} failed: ${stderr.slice(0, 500) || `exit ${res.code}`}`
    );
  }
  try {
    return JSON.parse(res.stdout) as Record<string, unknown>;
  } catch {
    throw new Error(`kubectl ${args.slice(0, 3).join(' ')} returned unparseable JSON.`);
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function asNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** Throw ClusterUnavailableError when the KEDA CRD is absent. */
async function ensureKedaInstalled(run: RunFn, projectRoot: string): Promise<void> {
  const crd = await kubectlGetJsonOrNull(
    ['get', 'crd', 'scaledobjects.keda.sh', '-o', 'json'],
    run,
    projectRoot
  );
  if (crd === null) {
    throw new ClusterUnavailableError(KEDA_NOT_INSTALLED_MESSAGE);
  }
}

/** The ScaledObject fields listScaledObjects / executeSyntheticLoad share. */
interface ParsedScaledObject {
  id: string;
  name: string;
  namespace: string;
  targetWorkload: string;
  /** Lowercased scaleTargetRef kind (usually 'deployment'). */
  targetKind: string;
  minReplicas: number;
  maxReplicas: number;
  triggerType: KedaScaledObject['triggerType'];
  metricName: string;
  threshold: string;
  status: KedaScaledObject['status'];
}

function parseScaledObject(item: unknown): ParsedScaledObject | null {
  const obj = asRecord(item);
  const metadata = asRecord(obj?.metadata);
  const spec = asRecord(obj?.spec);
  const status = asRecord(obj?.status);
  const name = asString(metadata?.name);
  const namespace = asString(metadata?.namespace);
  if (!name || !namespace) return null;
  const scaleTargetRef = asRecord(spec?.scaleTargetRef);
  const targetWorkload = asString(scaleTargetRef?.name);
  const targetKind = (asString(scaleTargetRef?.kind) || 'Deployment').toLowerCase();
  const minReplicas = asNumber(spec?.minReplicaCount) ?? 0;
  const maxReplicas = asNumber(spec?.maxReplicaCount) ?? minReplicas;
  const triggers = Array.isArray(spec?.triggers) ? spec.triggers : [];
  const trigger = asRecord(triggers[0]);
  const triggerTypeRaw = asString(trigger?.type).toLowerCase();
  const triggerMeta = asRecord(trigger?.metadata) ?? {};
  const metricName = asString(triggerMeta.metricName);

  let triggerType: KedaScaledObject['triggerType'];
  if (triggerTypeRaw === 'redis' || triggerTypeRaw === 'redis-cluster' || triggerTypeRaw === 'redis-streams') {
    triggerType = 'redis_queue';
  } else if (triggerTypeRaw === 'postgresql') {
    triggerType = 'postgres_connections';
  } else if (triggerTypeRaw === 'cron') {
    triggerType = 'cron_schedule';
  } else if (triggerTypeRaw === 'prometheus' && /traefik/i.test(metricName)) {
    triggerType = 'traefik_rps';
  } else {
    triggerType = 'other';
  }

  const threshold =
    asString(triggerMeta.threshold) ||
    asString(triggerMeta.listLength) ||
    asString(triggerMeta.targetQueryValue) ||
    '';

  const conditions = Array.isArray(status?.conditions) ? status.conditions : [];
  const condStatus = (type: string): string | undefined => {
    const cond = asRecord(conditions.find((c) => asString(asRecord(c)?.type) === type));
    return asString(cond?.status) || undefined;
  };
  let objStatus: KedaScaledObject['status'] = 'Ready';
  if (condStatus('Paused') === 'True') objStatus = 'Paused';
  else if (condStatus('Active') === 'True') objStatus = 'Active';

  return {
    id: `${namespace}/${name}`,
    name,
    namespace,
    targetWorkload,
    targetKind,
    minReplicas,
    maxReplicas,
    triggerType,
    metricName,
    threshold,
    status: objStatus,
  };
}

/** List the raw ScaledObject CRs (cluster probed + KEDA verified by the caller). */
async function fetchScaledObjects(
  run: RunFn,
  projectRoot: string
): Promise<ParsedScaledObject[]> {
  const res = await run('kubectl', ['get', 'scaledobjects', '-A', '-o', 'json'], {
    cwd: projectRoot, cwdRoot: projectRoot,
  });
  if (res.code !== 0) {
    const stderr = (res.stderr || res.stdout || '').trim();
    if (isClusterConnectionError(stderr)) throw new ClusterUnavailableError();
    // The CRD vanished between the install check and the list: the
    // honest reading is still "KEDA not installed".
    if (isKubectlNotFound(stderr)) {
      throw new ClusterUnavailableError(KEDA_NOT_INSTALLED_MESSAGE);
    }
    throw new Error(
      `kubectl get scaledobjects failed: ${stderr.slice(0, 500) || `exit ${res.code}`}`
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(res.stdout) as unknown;
  } catch {
    throw new Error('kubectl get scaledobjects returned unparseable JSON.');
  }
  const items = Array.isArray(asRecord(parsed)?.items) ? (asRecord(parsed)?.items as unknown[]) : [];
  const out: ParsedScaledObject[] = [];
  for (const item of items) {
    const parsedObj = parseScaledObject(item);
    if (parsedObj) out.push(parsedObj);
  }
  return out;
}

/**
 * Live replica count for a Deployment / StatefulSet: `status.replicas`,
 * falling back to `spec.replicas`. Returns null when the workload does
 * not exist (404) or its kind is not one this studio reads — null is
 * "unknown", never a guessed count.
 */
async function readWorkloadReplicas(
  kind: string,
  name: string,
  namespace: string,
  run: RunFn,
  projectRoot: string
): Promise<number | null> {
  if (kind !== 'deployment' && kind !== 'statefulset') return null;
  if (!name) return null;
  const obj = await kubectlGetJsonOrNull(
    ['get', kind, name, '-n', namespace, '-o', 'json'],
    run,
    projectRoot
  );
  if (obj === null) return null;
  const status = asRecord(obj.status);
  const spec = asRecord(obj.spec);
  return asNumber(status?.replicas) ?? asNumber(spec?.replicas) ?? null;
}

export async function listScaledObjects(deps: KedaDeps = {}): Promise<KedaScaledObject[]> {
  const probeCluster = deps.probeCluster ?? defaultProbeCluster;
  if (!(await probeCluster())) {
    throw new ClusterUnavailableError();
  }
  const run = deps.run ?? defaultRun;
  const projectRoot = deps.projectRoot ?? findProjectRoot();
  await ensureKedaInstalled(run, projectRoot);
  const parsed = await fetchScaledObjects(run, projectRoot);
  const out: KedaScaledObject[] = [];
  for (const obj of parsed) {
    const currentReplicas = await readWorkloadReplicas(
      obj.targetKind,
      obj.targetWorkload,
      obj.namespace,
      run,
      projectRoot
    );
    out.push({
      id: obj.id,
      name: obj.name,
      namespace: obj.namespace,
      targetWorkload: obj.targetWorkload,
      minReplicas: obj.minReplicas,
      maxReplicas: obj.maxReplicas,
      currentReplicas,
      triggerType: obj.triggerType,
      triggerMetadata: {
        metricName: obj.metricName,
        threshold: obj.threshold,
        // A ScaledObject CR carries no live metric value; the HPA's
        // currentMetrics would — follow-up, not this slice.
        currentValue: null,
      },
      status: obj.status,
    });
  }
  return out;
}

/**
 * DNS-1123 subdomain (Kubernetes object names and namespaces):
 * lowercase alphanumerics, '-', and '.'; must start and end with an
 * alphanumeric; max 253 characters. Anything outside that alphabet —
 * including `$`, `"`, backticks, `;`, spaces, and uppercase — is
 * rejected. Used to prove, in code rather than by convention, that a
 * name can never carry shell metacharacters.
 */
const DNS_SUBDOMAIN_RE =
  /^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$/;

/** Throw unless `value` is a DNS-1123 subdomain name. */
export function assertDnsSubdomainName(value: string, field: string): void {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > 253 ||
    !DNS_SUBDOMAIN_RE.test(value)
  ) {
    throw new Error(
      `${field} must be a DNS-1123 subdomain name (lowercase letters, digits, '-', '.'); got ${JSON.stringify(value)}`
    );
  }
}

/** The loader pod's target URL shape: http://<workload>.<ns>.svc.cluster.local:<port>/ */
const LOADER_URL_RE =
  /^http:\/\/[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*\.svc\.cluster\.local:[0-9]+\/$/;

/** Throw unless `url` matches the loader target shape above. */
export function assertLoaderUrl(url: string): void {
  if (typeof url !== 'string' || !LOADER_URL_RE.test(url)) {
    throw new Error(
      `loader target URL is not a plain http://<workload>.<namespace>.svc.cluster.local:<port>/ URL; got ${JSON.stringify(url)}`
    );
  }
}

/**
 * The loader pod's shell script — a CONSTANT (single line, no
 * newlines: it travels as one kubectl argv token). No caller input is
 * ever interpolated into it: `virtualUsers` curl workers hit
 * `$VOW_URL` for `$VOW_DURATION` seconds, paced at ~`targetRps` in
 * aggregate (per-worker sleep `$VOW_INTERVAL`); `$VOW_PATTERN`
 * shapes worker activity (CONSTANT runs every worker the whole run,
 * RAMP staggers worker starts, SPIKE runs every worker only in the
 * middle third). Each worker logs `http_code time_total epoch` per
 * request; the tail aggregates real counts, avg/p95 latency (ms) and
 * per-second request counts and prints one `VOW_KEDA_SUMMARY {...}`
 * JSON line. Pacing is approximate (sleep granularity, curl
 * overhead); the reported per-second buckets are the measured truth,
 * not the requested rate.
 *
 * All variable data reaches the pod as environment variables (see
 * `buildLoaderPodManifest`), never as shell code — so a workload name, a
 * namespace, or a load parameter carrying shell metacharacters cannot
 * inject commands, and the script is identical for every run. This
 * shape is deliberate: building the script by interpolation was
 * flagged by CodeQL (CWE-78) even though the values were validated
 * integers and DNS names, because no reader — and no analyser — could
 * prove the interpolation safe from the code alone.
 */
const LOADER_SCRIPT =
  `mkdir -p /tmp/k; s=$(date +%s); if [ "$VOW_PATTERN" = SPIKE ]; then e=$((s+2*VOW_DURATION/3)); else e=$((s+VOW_DURATION)); fi; i=1; ` +
  `while [ $i -le $VOW_VU ]; do ( if [ "$VOW_PATTERN" = RAMP ]; then d=$(( (i-1)*VOW_DURATION/VOW_VU )); elif [ "$VOW_PATTERN" = SPIKE ]; then d=$(( VOW_DURATION/3 )); else d=0; fi; sleep $d; ` +
  `while [ $(date +%s) -lt $e ]; do c=$(curl -s -o /dev/null -w "%{http_code} %{time_total}" --max-time 5 "$VOW_URL"); ` +
  `echo "$c $(date +%s)" >> /tmp/k/w.$i; sleep $VOW_INTERVAL; done ) & i=$((i+1)); done; wait; ` +
  `cat /tmp/k/w.* 2>/dev/null > /tmp/k/all; ` +
  `tot=$(awk 'END {print NR}' /tmp/k/all); ` +
  `ok=$(awk '$1>=200 && $1<300 {n++} END {print n+0}' /tmp/k/all); ` +
  `ps=$(awk -v s=$s -v d=$VOW_DURATION '{n=$3-s+1; if (n>=1 && n<=d) c[n]++} END {for (i=1;i<=d;i++) printf "%d%s", c[i]+0, (i<d?",":"")} ' /tmp/k/all); ` +
  `if [ "$tot" -gt 0 ]; then avg=$(awk '{t+=$2} END {printf "%.1f", t/NR*1000}' /tmp/k/all); ` +
  `p95=$(awk '{print $2}' /tmp/k/all | sort -n | awk -v n=$tot '{a[NR]=$1} END {k=int(n*0.95); if (n*0.95>k) k++; if (k<1) k=1; printf "%.1f", a[k]*1000}'); ` +
  `else avg=null; p95=null; fi; ` +
  `echo "VOW_KEDA_SUMMARY {\\"totalRequests\\":$tot,\\"successfulRequests\\":$ok,\\"failedRequests\\":$((tot-ok)),\\"avgLatencyMs\\":$avg,\\"p95LatencyMs\\":$p95,\\"perSecond\\":[$ps]}"`;

/**
 * Validate the loader inputs and return the loader script. The
 * script itself is the constant `LOADER_SCRIPT` — the config and url
 * are validated here (and again in `loaderEnvVars`) but never
 * interpolated into shell code, so no caller value can become a
 * command. Throws on any invalid input.
 */
export function buildLoaderScript(config: SyntheticLoadConfig, url: string): string {
  validateLoadConfig(config);
  assertLoaderUrl(url);
  return LOADER_SCRIPT;
}

/**
 * The pod environment for the loader run, as name/value pairs.
 * Values travel as Pod-manifest fields (see
 * `buildLoaderPodManifest`), never as shell code or kubectl argv:
 * the URL, the worker count, the duration, the per-worker sleep
 * (seconds, 3 decimals), and the pattern. Validates the same way as
 * `buildLoaderScript`.
 */
export function loaderEnvVars(
  config: SyntheticLoadConfig,
  url: string
): Array<{ name: string; value: string }> {
  validateLoadConfig(config);
  assertLoaderUrl(url);
  const interval = Math.max(0.001, config.virtualUsers / config.targetRps).toFixed(3);
  return [
    { name: 'VOW_URL', value: url },
    { name: 'VOW_VU', value: String(config.virtualUsers) },
    { name: 'VOW_DURATION', value: String(config.durationSeconds) },
    { name: 'VOW_INTERVAL', value: interval },
    { name: 'VOW_PATTERN', value: config.pattern },
  ];
}

/**
 * The loader pod as a Pod manifest (YAML string) for
 * `kubectl apply -f -` over stdin — the `kubectl run --restart=Never`
 * equivalent as a bare Pod: one `loader` container on the curl image,
 * running the constant `LOADER_SCRIPT` via `sh -c`, with the load
 * parameters as env fields.
 *
 * The manifest is built as an object and serialised — the URL, the
 * numerics and the pattern never appear in kubectl argv, so no
 * request-derived value can reach a shell command (CodeQL CWE-78:
 * the old `kubectl run --env` form carried the validated numerics as
 * argv tokens, which the analyser could not prove safe). The
 * namespace is DNS-validated here, like the URL.
 */
export function buildLoaderPodManifest(
  config: SyntheticLoadConfig,
  url: string,
  podName: string,
  namespace: string
): string {
  const env = loaderEnvVars(config, url);
  assertDnsSubdomainName(namespace, 'namespace');
  return stringifyYaml({
    apiVersion: 'v1',
    kind: 'Pod',
    metadata: { name: podName, namespace },
    spec: {
      restartPolicy: 'Never',
      containers: [
        {
          name: 'loader',
          image: KEDA_LOADER_IMAGE,
          command: ['sh', '-c', LOADER_SCRIPT],
          env,
        },
      ],
    },
  });
}

interface LoaderSummary {
  totalRequests: number;
  successfulRequests: number;
  failedRequests: number;
  avgLatencyMs: number | null;
  p95LatencyMs: number | null;
  perSecond: number[];
}

/** Parse the loader pod's VOW_KEDA_SUMMARY line; throws when absent or malformed. */
function parseLoaderSummary(logs: string): LoaderSummary {
  const line = logs.split('\n').find((l) => l.includes('VOW_KEDA_SUMMARY'));
  if (!line) {
    throw new Error(
      'Loader pod completed but produced no VOW_KEDA_SUMMARY line in its logs; no load measurements are available.'
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(line.slice(line.indexOf('{'))) as unknown;
  } catch {
    throw new Error('Loader pod produced an unparseable VOW_KEDA_SUMMARY line.');
  }
  const obj = asRecord(parsed);
  const totalRequests = asNumber(obj?.totalRequests);
  const successfulRequests = asNumber(obj?.successfulRequests);
  const failedRequests = asNumber(obj?.failedRequests);
  const avgRaw = obj?.avgLatencyMs;
  const p95Raw = obj?.p95LatencyMs;
  const perSecondRaw = obj?.perSecond;
  // Latencies are number-or-null in the summary JSON; anything else
  // (e.g. a string) is malformed, not silently null.
  const avgOk = avgRaw === null || typeof avgRaw === 'number';
  const p95Ok = p95Raw === null || typeof p95Raw === 'number';
  if (
    totalRequests === null ||
    successfulRequests === null ||
    failedRequests === null ||
    !avgOk ||
    !p95Ok ||
    !Array.isArray(perSecondRaw) ||
    !perSecondRaw.every((n) => typeof n === 'number' && Number.isFinite(n))
  ) {
    throw new Error('Loader pod produced a malformed VOW_KEDA_SUMMARY line.');
  }
  return {
    totalRequests,
    successfulRequests,
    failedRequests,
    avgLatencyMs: avgRaw === null ? null : (avgRaw as number),
    p95LatencyMs: p95Raw === null ? null : (p95Raw as number),
    perSecond: perSecondRaw as number[],
  };
}

function validateLoadConfig(config: SyntheticLoadConfig): void {
  if (!config.targetWorkload || typeof config.targetWorkload !== 'string') {
    throw new Error('targetWorkload is required');
  }
  // The workload name is the lookup key for a real ScaledObject AND
  // part of the loader URL: it must be a DNS name before any kubectl
  // call, so a value carrying shell metacharacters fails here.
  assertDnsSubdomainName(config.targetWorkload, 'targetWorkload');
  if (!Number.isInteger(config.virtualUsers) || config.virtualUsers <= 0) {
    throw new Error('virtualUsers must be a positive integer');
  }
  if (!Number.isInteger(config.durationSeconds) || config.durationSeconds < 5 || config.durationSeconds > 60) {
    throw new Error('durationSeconds must be an integer between 5 and 60');
  }
  if (!Number.isInteger(config.targetRps) || config.targetRps <= 0) {
    throw new Error('targetRps must be a positive integer');
  }
  if (config.pattern !== 'SPIKE' && config.pattern !== 'RAMP' && config.pattern !== 'CONSTANT') {
    throw new Error('pattern must be SPIKE, RAMP or CONSTANT');
  }
}

export async function executeSyntheticLoad(
  config: SyntheticLoadConfig,
  deps: KedaDeps = {}
): Promise<LoadTestResult | null> {
  validateLoadConfig(config);
  const probeCluster = deps.probeCluster ?? defaultProbeCluster;
  if (!(await probeCluster())) {
    throw new ClusterUnavailableError();
  }
  const run = deps.run ?? defaultRun;
  const sleep = deps.sleep ?? defaultSleep;
  const projectRoot = deps.projectRoot ?? findProjectRoot();
  await ensureKedaInstalled(run, projectRoot);
  const parsed = await fetchScaledObjects(run, projectRoot);

  // C4: an unknown workload is a miss (null), never silently run —
  // and bill — another ScaledObject's target. The miss is decided
  // from the real CR list, so with no cluster / no KEDA the call
  // throws above instead of returning null.
  const target = parsed.find((s) => s.targetWorkload === config.targetWorkload);
  if (!target) return null;
  if (target.targetKind !== 'deployment' && target.targetKind !== 'statefulset') {
    throw new Error(
      `ScaledObject ${target.name} targets a ${target.targetKind} (${target.targetWorkload}); ` +
        'the load test only reads Deployment / StatefulSet replica counts.'
    );
  }
  // The CR-sourced names below are interpolated into the loader URL
  // and passed as kubectl argv. Kubernetes enforces DNS names on
  // them, but prove it here in code anyway: a name carrying shell
  // metacharacters must fail before any further kubectl call uses it.
  assertDnsSubdomainName(target.targetWorkload, 'targetWorkload');
  assertDnsSubdomainName(target.namespace, 'namespace');

  // The loader pod needs an HTTP endpoint: the Service named after
  // the workload, first port. No Service → no endpoint to hit → fail
  // honestly (a queue worker / DB replica has nothing to curl).
  const svc = await kubectlGetJsonOrNull(
    ['get', 'svc', target.targetWorkload, '-n', target.namespace, '-o', 'json'],
    run,
    projectRoot
  );
  if (svc === null) {
    throw new Error(
      `No Service named "${target.targetWorkload}" in namespace "${target.namespace}": ` +
        'the loader pod has no HTTP endpoint to hit, so no load can be generated for this workload.'
    );
  }
  const ports = Array.isArray(asRecord(svc.spec)?.ports) ? (asRecord(svc.spec)?.ports as unknown[]) : [];
  const port = asNumber(asRecord(ports[0])?.port);
  if (port === null) {
    throw new Error(
      `Service "${target.targetWorkload}" in namespace "${target.namespace}" exposes no port; no load can be generated.`
    );
  }
  const url = `http://${target.targetWorkload}.${target.namespace}.svc.cluster.local:${port}/`;

  const initialReplicas = await readWorkloadReplicas(
    target.targetKind,
    target.targetWorkload,
    target.namespace,
    run,
    projectRoot
  );
  if (initialReplicas === null) {
    throw new Error(
      `Target workload "${target.targetWorkload}" not found in namespace "${target.namespace}"; nothing to load-test.`
    );
  }

  const podName = `vow-keda-load-${randomBytes(6).toString('hex')}`;
  // The pod is created from a manifest over stdin (never `kubectl
  // run` argv): the load parameters travel as env fields, so no
  // request-derived value reaches a shell command (CodeQL CWE-78).
  const manifest = buildLoaderPodManifest(config, url, podName, target.namespace);
  let podCreated = false;
  try {
    const createRes = await run('kubectl', ['apply', '-f', '-'], {
      cwd: projectRoot, cwdRoot: projectRoot,
      input: manifest,
    });
    assertKubectlSuccess(createRes, `kubectl apply loader pod ${podName}`);
    podCreated = true;

    // Poll the loader pod to completion, sampling the target's
    // replicas on every tick. Samples are keyed by poll tick
    // (LOAD_POLL_SECONDS each), so the history below is real
    // observations, not a simulated loop.
    const samples: Array<{ second: number; replicas: number }> = [];
    let phase = '';
    const maxTicks = Math.ceil((config.durationSeconds + 120) / LOAD_POLL_SECONDS);
    for (let tick = 0; tick <= maxTicks; tick++) {
      const pod = await kubectlGetJsonOrNull(
        ['get', 'pod', podName, '-n', target.namespace, '-o', 'json'],
        run,
        projectRoot
      );
      if (pod === null) {
        throw new Error(`Loader pod ${podName} disappeared while the load test was running.`);
      }
      phase = asString(asRecord(pod.status)?.phase);
      const replicas = await readWorkloadReplicas(
        target.targetKind,
        target.targetWorkload,
        target.namespace,
        run,
        projectRoot
      );
      if (replicas !== null) {
        samples.push({ second: tick * LOAD_POLL_SECONDS, replicas });
      }
      if (phase === 'Succeeded' || phase === 'Failed') break;
      if (tick === maxTicks) break;
      await sleep(LOAD_POLL_SECONDS * 1000);
    }
    if (phase !== 'Succeeded' && phase !== 'Failed') {
      throw new Error(
        `Loader pod ${podName} did not complete within ${config.durationSeconds + 120}s; no load measurements are available.`
      );
    }

    const logsRes = await run('kubectl', ['logs', podName, '-n', target.namespace], {
      cwd: projectRoot, cwdRoot: projectRoot,
    });
    if (phase === 'Failed') {
      throw new Error(
        `Loader pod ${podName} failed: ${(logsRes.stdout || logsRes.stderr || '').trim().slice(0, 500) || `exit ${logsRes.code}`}`
      );
    }
    assertKubectlSuccess(logsRes, `kubectl logs ${podName}`);
    const summary = parseLoaderSummary(logsRes.stdout);

    // Scale-to-zero is OBSERVED, never derived from minReplicas: true
    // only when a sample actually read 0 — during the load, or during
    // a bounded 60 s settle poll afterwards for minReplicas: 0
    // targets (KEDA's cooldown can outlast the window; false then
    // means "not observed", not "cannot scale to zero").
    let scaleToZeroVerified = samples.some((s) => s.replicas === 0);
    if (!scaleToZeroVerified && target.minReplicas === 0) {
      for (let i = 0; i < SETTLE_POLLS; i++) {
        await sleep(SETTLE_POLL_MS);
        const replicas = await readWorkloadReplicas(
          target.targetKind,
          target.targetWorkload,
          target.namespace,
          run,
          projectRoot
        );
        if (replicas !== null) {
          samples.push({ second: config.durationSeconds + (i + 1) * 5, replicas });
          if (replicas === 0) {
            scaleToZeroVerified = true;
            break;
          }
        }
      }
    }

    const perSecond: number[] = [];
    for (let i = 0; i < config.durationSeconds; i++) {
      perSecond.push(summary.perSecond[i] ?? 0);
    }
    const peakRps = perSecond.reduce((max, n) => Math.max(max, n), 0);
    const peakReplicas = samples.reduce((max, s) => Math.max(max, s.replicas), initialReplicas);
    const history = perSecond.map((currentRps, i) => {
      const second = i + 1;
      let replicas = initialReplicas;
      for (const sample of samples) {
        if (sample.second <= second) replicas = sample.replicas;
        else break;
      }
      return { second, replicas, currentRps };
    });

    return {
      executedAt: new Date().toISOString(),
      targetWorkload: target.targetWorkload,
      totalRequests: summary.totalRequests,
      successfulRequests: summary.successfulRequests,
      failedRequests: summary.failedRequests,
      avgLatencyMs: summary.avgLatencyMs,
      p95LatencyMs: summary.p95LatencyMs,
      peakRps,
      initialReplicas,
      peakReplicas,
      scaleToZeroVerified,
      replicaScalingHistory: history,
    };
  } finally {
    // The loader pod is ephemeral: always clean it up, even when the
    // load failed or timed out. Best-effort — a failed delete must not
    // mask the load result (or its error).
    if (podCreated) {
      try {
        await run('kubectl', ['delete', 'pod', podName, '-n', target.namespace, '--wait=false'], {
          cwd: projectRoot, cwdRoot: projectRoot,
        });
      } catch {
        // Best-effort cleanup only.
      }
    }
  }
}
