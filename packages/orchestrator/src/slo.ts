/**
 * SLO studio (Phase 2) — LIVE values from the cluster.
 *
 * The old implementation returned four hardcoded SLO records and
 * flipped an in-memory boolean while claiming to halt Argo Rollouts
 * canary promotion. This version computes every value from real
 * cluster state:
 *
 * - Targets (service, namespace, workload, availability/latency
 *   targets) stay a config file below; everything else is computed.
 * - `currentAvailability` is the LIVE ready ratio: ready containers /
 *   total containers across the service's pods, from `getPods()`.
 *   A service with no pods on the cluster is omitted from the list
 *   (it is not monitored — never shown with invented numbers).
 * - Burn rates are derived from that snapshot: instantaneous burn =
 *   error rate / budget rate. All three windows (1h/6h/24h) carry the
 *   same snapshot-derived value, because there is no time series to
 *   window over yet — a Prometheus API client is the named follow-up.
 *   The three fields are kept separate so that client can fill them
 *   independently later.
 * - `errorBudgetTotalMinutes` is the standard 30-day window
 *   ((100 − target)/100 × 43,200). `consumedMinutes` is a snapshot
 *   EXTRAPOLATION (current error rate × 30 days), not measured
 *   history — it is the budget the service would consume if the
 *   current error rate held for the whole window.
 * - `currentLatencyP99Ms` is null: no source for live p99 latency
 *   exists without the Prometheus client. (It was a hardcoded
 *   number before; a null is honest.)
 *
 * Prometheus wiring (track 4): when the main KPS Prometheus is
 * reachable, `getServiceSlos` asks it once per call (via
 * `prometheus.ts` `connectPrometheus`) and each record is filled
 * from sloth's recording rules instead of the snapshot:
 * - Per-window burn rates from `slo:sli_error:ratio_rate1h|6h|1d`
 *   (sloth has a 1d rule, not a 24h one) divided by the deployed
 *   error budget (`slo:error_budget:ratio` when present, else the
 *   local target). A window whose rule has no series keeps the
 *   snapshot-derived burn for that window.
 * - REAL cumulative consumption from
 *   `slo:period_error_budget_remaining:ratio`: consumed =
 *   (1 − remaining) × budget, remaining = remaining × 100. This is
 *   what makes EXHAUSTED reachable — it fires ONLY on measured
 *   remaining ≤ 0, never on snapshot extrapolation (with a
 *   snapshot, remaining = 100 × (1 − burn), so a remaining≤0 check
 *   would swallow every burn≥1 case — the same trap the Phase 2
 *   tests pin).
 * - Live p99 latency from the service's histogram query where one
 *   is configured (traefik only — see SLO_TARGETS); null elsewhere.
 * When Prometheus is unreachable, or a rule has no series yet, the
 * record keeps the Phase 2 snapshot behaviour for that field —
 * never an invented value, and never a 503 for the page: only a
 * down cluster throws ClusterUnavailableError.
 *
 * KPS retention is 30d (see
 * argo/kube-prometheus-stack/argocd.yaml), matching sloth's 30d
 * `ratio_rate30d` / period-burn windows — the measured consumption
 * is real over the full 30d of history. (Raised from 10d, which
 * covered only ~10d of the 30d window.)
 * - The circuit breaker is a REAL Rollout pause: trip pauses the
 *   workload (`kubectl argo rollouts pause` for Rollout CRs,
 *   `kubectl rollout pause` for plain workloads), reset resumes it,
 *   and both are verified by re-reading `spec.paused` before the
 *   result is returned. `circuitBreakerTripped` is read live from
 *   the same paused state.
 *
 * Throws ClusterUnavailableError when the cluster is unreachable.
 */
import { ClusterUnavailableError } from './errors.js';
import { K8sClient, type PodInfo } from './k8s.js';
import {
  connectPrometheus,
  type PrometheusClientDeps,
  type PrometheusSession,
} from './prometheus.js';
import {
  getRolloutTarget,
  pauseRollout,
  resumeRollout,
  type RolloutsDeps,
} from './rollouts.js';

export interface ServiceSloRecord {
  id: string;
  serviceName: string;
  namespace: string;
  availabilityTarget: number; // e.g. 99.9 (%)
  currentAvailability: number; // e.g. 99.94 (%) — live ready ratio snapshot
  latencyTargetP99Ms: number; // e.g. 200 (ms)
  /** Null: no source for live p99 latency exists without a Prometheus client. */
  currentLatencyP99Ms: number | null;
  errorBudgetRemainingPct: number; // e.g. 84.2 (%)
  errorBudgetTotalMinutes: number; // e.g. 43.2 min (for 30-day window)
  consumedMinutes: number;
  burnRate1h: number; // 1.0 = burning at sustainable rate (snapshot-derived)
  burnRate6h: number;
  burnRate24h: number;
  status: 'HEALTHY' | 'WARNING' | 'CRITICAL_BURN' | 'EXHAUSTED';
  circuitBreakerTripped: boolean;
}

export interface BurnRateTelemetry {
  serviceId: string;
  burnRate1h: number;
  burnRate6h: number;
  burnRate24h: number;
  timeToExhaustionHours: number;
  circuitBreakerActive: boolean;
  recommendation: string;
}

/**
 * SLO targets: the config half of the wiring contract. The workload
 * name is the Deployment/StatefulSet/Rollout the circuit breaker
 * pauses — the names are the catalog apps' workload names as deployed
 * (keycloak StatefulSet, nextcloud Deployment, postgres-postgresql
 * StatefulSet, traefik Deployment). A wrong workload name does not
 * fabricate a breaker: the toggle reports "workload not found".
 *
 * `slothId` is the `sloth_id` label of the service's sloth SLO
 * (`<service>-<slo-name>`, from the sloth specs — service +
 * availability-SLO name). If the sloth track names an SLO
 * differently, this is the one-line reconciliation point; the
 * recording-rule metric names themselves are fixed by sloth.
 *
 * `latencyHistogramQuery` is the full PromQL for the service's live
 * p99 in SECONDS (converted to ms on read), or undefined when the
 * service exposes no latency histogram. Only traefik has one:
 * Traefik's Prometheus metrics are on by default and it exposes
 * `traefik_entrypoint_request_duration_seconds_bucket`; the query
 * excludes the `metrics` entrypoint (the scrape endpoint itself).
 * Keycloak has no KC_METRICS_ENABLED, nextcloud's exporter is
 * disabled (and exposes no histogram anyway), postgres has no
 * exporter — their p99 stays honestly null.
 */
interface SloTarget {
  id: string;
  serviceName: string;
  namespace: string;
  workload: string;
  availabilityTarget: number;
  latencyTargetP99Ms: number;
  slothId: string;
  latencyHistogramQuery?: string;
}

export const SLO_TARGETS: SloTarget[] = [
  {
    id: 'slo-keycloak',
    serviceName: 'Keycloak SSO & Auth',
    namespace: 'keycloak',
    workload: 'keycloak',
    availabilityTarget: 99.9,
    latencyTargetP99Ms: 250,
    slothId: 'keycloak-availability',
  },
  {
    id: 'slo-nextcloud',
    serviceName: 'Nextcloud Files',
    namespace: 'nextcloud',
    workload: 'nextcloud',
    availabilityTarget: 99.5,
    latencyTargetP99Ms: 500,
    slothId: 'nextcloud-availability',
  },
  {
    id: 'slo-postgres',
    serviceName: 'PostgreSQL Relational DB',
    namespace: 'postgres',
    workload: 'postgres-postgresql',
    availabilityTarget: 99.99,
    latencyTargetP99Ms: 50,
    slothId: 'postgres-availability',
  },
  {
    id: 'slo-traefik',
    serviceName: 'Traefik API Gateway',
    namespace: 'traefik',
    workload: 'traefik',
    availabilityTarget: 99.95,
    latencyTargetP99Ms: 100,
    slothId: 'traefik-availability',
    latencyHistogramQuery:
      'histogram_quantile(0.99, sum by (le) (rate(traefik_entrypoint_request_duration_seconds_bucket{entrypoint!="metrics"}[5m])))',
  },
];

/** 30-day error-budget window, in minutes. */
const BUDGET_WINDOW_MINUTES = 30 * 24 * 60;

/** Injectable seams (Batch C pattern). Defaults hit the real cluster. */
export interface SloDeps {
  /** Cluster probe (default: new K8sClient().getTelemetry().isConnected). */
  probeCluster?: () => Promise<boolean>;
  /** List pods in a namespace (default: new K8sClient().getPods(ns)). */
  listPods?: (namespace: string) => Promise<PodInfo[]>;
  /** Resolve a workload's paused state (default: rollouts.getRolloutTarget). */
  getRolloutTarget?: (
    name: string,
    namespace: string,
    deps?: RolloutsDeps
  ) => Promise<{ paused: boolean } | null>;
  /** Pause a workload (default: rollouts.pauseRollout). */
  pauseRollout?: (
    name: string,
    namespace: string,
    deps?: RolloutsDeps
  ) => Promise<{ success: boolean; paused: boolean; message: string }>;
  /** Resume a workload (default: rollouts.resumeRollout). */
  resumeRollout?: (
    name: string,
    namespace: string,
    deps?: RolloutsDeps
  ) => Promise<{ success: boolean; paused: boolean; message: string }>;
  /** Rollouts deps, passed through to the default rollouts functions. */
  rolloutsDeps?: RolloutsDeps;
  /**
   * Connect to Prometheus (default: prometheus.connectPrometheus).
   * Tests inject a fake session; a fake that throws
   * ClusterUnavailableError exercises the degrade-to-snapshot path.
   */
  connectPrometheus?: (deps?: PrometheusClientDeps) => Promise<PrometheusSession>;
  /** Prometheus client deps, passed through to the default connect. */
  prometheusDeps?: PrometheusClientDeps;
}

/**
 * Per-service Prometheus telemetry, as read from sloth's recording
 * rules. Every field is nullable: null means that rule had no series
 * (sloth rule not deployed yet for this service), and the caller
 * keeps the snapshot behaviour for that field.
 */
export interface PrometheusSloTelemetry {
  /** Per-window burn rates (error ratio / budget ratio). */
  burnRate1h: number | null;
  burnRate6h: number | null;
  burnRate24h: number | null;
  /** Deployed error-budget ratio (`slo:error_budget:ratio`). */
  errorBudgetRate: number | null;
  /** Measured remaining budget ratio (`slo:period_error_budget_remaining:ratio`). */
  errorBudgetRemaining: number | null;
  /** Live p99 latency in ms, from the service's histogram query. */
  latencyP99Ms: number | null;
}

/**
 * The exact PromQL this module queries, per sloth SLO id. Sloth
 * recording-rule names are fixed by sloth v0.12.0 (verified by a
 * real local generation — see prometheus.ts); only the `sloth_id`
 * label value varies per service.
 */
export function slothBurnRateQuery(slothId: string, window: '1h' | '6h' | '1d'): string {
  return `slo:sli_error:ratio_rate${window}{sloth_id="${slothId}"}`;
}

export function slothErrorBudgetQuery(slothId: string): string {
  return `slo:error_budget:ratio{sloth_id="${slothId}"}`;
}

export function slothBudgetRemainingQuery(slothId: string): string {
  return `slo:period_error_budget_remaining:ratio{sloth_id="${slothId}"}`;
}

/**
 * Fetch one service's Prometheus telemetry. Returns null when
 * Prometheus stops answering mid-call (ClusterUnavailableError) —
 * the caller degrades that service to snapshot values. Any other
 * error (e.g. a bad query) propagates: it is a code bug and must
 * fail loudly, never silently show snapshot values as live ones.
 */
export async function fetchPrometheusSloTelemetry(
  target: SloTarget,
  session: PrometheusSession,
  localBudgetRate: number
): Promise<PrometheusSloTelemetry | null> {
  const queries: Array<Promise<number | null>> = [
    session.queryInstant(slothBurnRateQuery(target.slothId, '1h')),
    session.queryInstant(slothBurnRateQuery(target.slothId, '6h')),
    session.queryInstant(slothBurnRateQuery(target.slothId, '1d')),
    session.queryInstant(slothErrorBudgetQuery(target.slothId)),
    session.queryInstant(slothBudgetRemainingQuery(target.slothId)),
  ];
  if (target.latencyHistogramQuery) {
    queries.push(session.queryInstant(target.latencyHistogramQuery));
  }
  let results: Array<number | null>;
  try {
    results = await Promise.all(queries);
  } catch (err) {
    if (err instanceof ClusterUnavailableError) return null;
    throw err;
  }
  const [rate1h, rate6h, rate1d, deployedBudgetRate, remaining, p99Seconds] = results;
  // The deployed objective wins when sloth reports one; otherwise
  // the local target is the budget rate (identical when the specs
  // match SLO_TARGETS, as they should).
  const budgetRate =
    deployedBudgetRate !== null && deployedBudgetRate !== undefined && deployedBudgetRate > 0
      ? deployedBudgetRate
      : localBudgetRate;
  const toBurn = (rate: number | null | undefined): number | null =>
    rate === null || rate === undefined || budgetRate <= 0 ? null : round(rate / budgetRate, 2);
  return {
    burnRate1h: toBurn(rate1h),
    burnRate6h: toBurn(rate6h),
    burnRate24h: toBurn(rate1d),
    errorBudgetRate: deployedBudgetRate ?? null,
    errorBudgetRemaining: remaining ?? null,
    latencyP99Ms:
      p99Seconds === null || p99Seconds === undefined
        ? null
        : round(p99Seconds * 1000, 1),
  };
}

function defaultProbeCluster(): Promise<boolean> {
  return new K8sClient().getTelemetry().then((t) => t.isConnected);
}

function defaultListPods(namespace: string): Promise<PodInfo[]> {
  return new K8sClient().getPods(namespace);
}

function round(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

/**
 * Live ready ratio for a namespace's pods: ready containers / total
 * containers. Falls back to parsing the `ready` ("x/y") string for
 * pods with no container detail. Returns null when there are no pods
 * (the service is not deployed — the caller omits it).
 */
function readyRatio(pods: PodInfo[]): number | null {
  let ready = 0;
  let total = 0;
  for (const pod of pods) {
    if (pod.containers.length > 0) {
      for (const container of pod.containers) {
        total += 1;
        if (container.ready) ready += 1;
      }
    } else {
      const match = /^(\d+)\/(\d+)$/.exec(pod.ready);
      if (match) {
        ready += Number(match[1]);
        total += Number(match[2]);
      }
    }
  }
  if (total === 0) return null;
  return ready / total;
}

async function buildSloRecord(
  target: SloTarget,
  deps: SloDeps,
  listPods: (namespace: string) => Promise<PodInfo[]>,
  prometheus: PrometheusSession | null
): Promise<ServiceSloRecord | null> {
  const pods = await listPods(target.namespace);
  const ratio = readyRatio(pods);
  if (ratio === null) {
    // No pods (or no countable containers) in the namespace: the
    // service is not deployed. Omit it — never show invented numbers.
    return null;
  }

  const getRolloutTargetFn = deps.getRolloutTarget ?? getRolloutTarget;
  const workload = await getRolloutTargetFn(
    target.workload,
    target.namespace,
    deps.rolloutsDeps
  );
  const circuitBreakerTripped = workload?.paused ?? false;

  const currentAvailability = round(ratio * 100, 2);
  const errorRate = 100 - currentAvailability;
  const localBudgetRate = 100 - target.availabilityTarget;
  const snapshotBurnRate = localBudgetRate > 0 ? round(errorRate / localBudgetRate, 2) : 0;

  // Prometheus telemetry, when the session exists: per-field, with
  // snapshot fallback for any field whose rule has no series yet.
  const telemetry = prometheus
    ? await fetchPrometheusSloTelemetry(target, prometheus, localBudgetRate / 100)
    : null;
  // The deployed budget rate wins when sloth reports one; the total
  // budget window follows it, so consumed/remaining stay consistent
  // with the deployed SLO. A deployed rate of 0 (objective 100%,
  // not a real SLO) falls back to the local target.
  const budgetRate =
    telemetry?.errorBudgetRate !== null &&
    telemetry?.errorBudgetRate !== undefined &&
    telemetry.errorBudgetRate > 0
      ? telemetry.errorBudgetRate
      : localBudgetRate / 100;
  const errorBudgetTotalMinutes = round(budgetRate * BUDGET_WINDOW_MINUTES, 2);

  let consumedMinutes: number;
  let errorBudgetRemainingPct: number;
  if (telemetry?.errorBudgetRemaining !== null && telemetry?.errorBudgetRemaining !== undefined) {
    // REAL cumulative consumption over the 30d window, measured by
    // sloth — not the snapshot extrapolation below.
    const remaining = telemetry.errorBudgetRemaining;
    consumedMinutes = round((1 - remaining) * errorBudgetTotalMinutes, 2);
    errorBudgetRemainingPct = Math.min(100, Math.max(0, round(remaining * 100, 1)));
  } else {
    // Snapshot extrapolation, not measured history: the budget the
    // service would consume if the current error rate held for the
    // whole 30-day window.
    consumedMinutes = round((errorRate / 100) * BUDGET_WINDOW_MINUTES, 2);
    errorBudgetRemainingPct =
      errorBudgetTotalMinutes > 0
        ? Math.min(100, Math.max(0, round((1 - consumedMinutes / errorBudgetTotalMinutes) * 100, 1)))
        : 100;
  }

  // EXHAUSTED fires ONLY on measured cumulative consumption: the
  // sloth period-budget rule says the 30d budget is gone. A
  // snapshot-extrapolated remaining of 0 must never trigger it
  // (remaining = 100 × (1 − burn) there, so it would swallow every
  // burn≥1 case).
  const measuredExhausted =
    telemetry?.errorBudgetRemaining !== null &&
    telemetry?.errorBudgetRemaining !== undefined &&
    telemetry.errorBudgetRemaining <= 0;

  let status: ServiceSloRecord['status'];
  if (measuredExhausted) {
    status = 'EXHAUSTED';
  } else if (circuitBreakerTripped) {
    status = 'CRITICAL_BURN';
  } else if ((telemetry?.burnRate1h ?? snapshotBurnRate) >= 5) {
    status = 'CRITICAL_BURN';
  } else if ((telemetry?.burnRate1h ?? snapshotBurnRate) >= 2) {
    status = 'WARNING';
  } else {
    status = 'HEALTHY';
  }

  return {
    id: target.id,
    serviceName: target.serviceName,
    namespace: target.namespace,
    availabilityTarget: target.availabilityTarget,
    currentAvailability,
    latencyTargetP99Ms: target.latencyTargetP99Ms,
    currentLatencyP99Ms: telemetry?.latencyP99Ms ?? null,
    errorBudgetRemainingPct,
    errorBudgetTotalMinutes,
    consumedMinutes,
    burnRate1h: telemetry?.burnRate1h ?? snapshotBurnRate,
    burnRate6h: telemetry?.burnRate6h ?? snapshotBurnRate,
    burnRate24h: telemetry?.burnRate24h ?? snapshotBurnRate,
    status,
    circuitBreakerTripped,
  };
}

export async function getServiceSlos(deps: SloDeps = {}): Promise<ServiceSloRecord[]> {
  const probeCluster = deps.probeCluster ?? defaultProbeCluster;
  if (!(await probeCluster())) {
    throw new ClusterUnavailableError();
  }
  const listPods = deps.listPods ?? defaultListPods;

  // One Prometheus session for the whole call (pod check + Service
  // discovery once, not once per service). Prometheus being down is
  // NOT a 503 for this page: the records fall back to the Phase 2
  // snapshot behaviour. Only a down cluster throws, above.
  let prometheus: PrometheusSession | null;
  try {
    const connect = deps.connectPrometheus ?? connectPrometheus;
    const prometheusDeps: PrometheusClientDeps = {
      ...deps.prometheusDeps,
      probeCluster: deps.prometheusDeps?.probeCluster ?? deps.probeCluster,
      listPods: deps.prometheusDeps?.listPods ?? deps.listPods,
    };
    prometheus = await connect(prometheusDeps);
  } catch (err) {
    if (err instanceof ClusterUnavailableError) {
      prometheus = null;
    } else {
      throw err;
    }
  }

  const records: ServiceSloRecord[] = [];
  for (const target of SLO_TARGETS) {
    const record = await buildSloRecord(target, deps, listPods, prometheus);
    if (record) records.push(record);
  }
  return records;
}

export async function calculateBurnRates(
  serviceId: string,
  deps: SloDeps = {}
): Promise<BurnRateTelemetry | null> {
  // C4: an unknown service is a miss (null), never another service's
  // burn rates. The targets are a local config, so this is decided
  // WITHOUT probing the cluster — an unknown id is a 404 even when
  // the cluster is down; a known id with no cluster throws
  // ClusterUnavailableError from getServiceSlos below.
  if (!SLO_TARGETS.some((t) => t.id === serviceId)) return null;
  const slos = await getServiceSlos(deps);
  const slo = slos.find((s) => s.id === serviceId);
  if (!slo) return null;
  const timeToExhaustion =
    slo.burnRate1h > 0
      ? Math.round(((slo.errorBudgetRemainingPct / 100) * 720) / slo.burnRate1h)
      : 9999;

  let recommendation = 'Error budget burn rate is healthy. Continuous deployments allowed.';
  if (slo.burnRate1h >= 5.0) {
    recommendation = slo.circuitBreakerTripped
      ? 'CRITICAL: Fast burn rate detected (>5.0x). The circuit breaker has halted canary promotion on this workload (verified).'
      : 'CRITICAL: Fast burn rate detected (>5.0x). The circuit breaker has NOT been tripped — trip it to halt canary promotion on this workload.';
  } else if (slo.burnRate1h >= 2.0) {
    recommendation = 'WARNING: Elevated error rate detected. Review latest deployment diff.';
  }

  return {
    serviceId: slo.id,
    burnRate1h: slo.burnRate1h,
    burnRate6h: slo.burnRate6h,
    burnRate24h: slo.burnRate24h,
    timeToExhaustionHours: timeToExhaustion,
    circuitBreakerActive: slo.circuitBreakerTripped,
    recommendation,
  };
}

export async function toggleSloCircuitBreaker(
  serviceId: string,
  tripped: boolean,
  deps: SloDeps = {}
): Promise<{ success: boolean; tripped: boolean; message: string }> {
  const target = SLO_TARGETS.find((t) => t.id === serviceId);
  if (!target) {
    return { success: false, tripped: false, message: `SLO target ${serviceId} not found.` };
  }

  const probeCluster = deps.probeCluster ?? defaultProbeCluster;
  if (!(await probeCluster())) {
    throw new ClusterUnavailableError();
  }

  const getRolloutTargetFn = deps.getRolloutTarget ?? getRolloutTarget;
  const workload = await getRolloutTargetFn(
    target.workload,
    target.namespace,
    deps.rolloutsDeps
  );
  if (!workload) {
    return {
      success: false,
      tripped: false,
      message: `No workload named "${target.workload}" found in namespace "${target.namespace}"; nothing to ${tripped ? 'halt' : 'resume'}.`,
    };
  }

  const pauseFn = deps.pauseRollout ?? pauseRollout;
  const resumeFn = deps.resumeRollout ?? resumeRollout;
  const result = tripped
    ? await pauseFn(target.workload, target.namespace, deps.rolloutsDeps)
    : await resumeFn(target.workload, target.namespace, deps.rolloutsDeps);
  return {
    success: result.success,
    tripped: result.paused,
    message: result.message,
  };
}
