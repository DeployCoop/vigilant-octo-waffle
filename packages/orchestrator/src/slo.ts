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
 */
interface SloTarget {
  id: string;
  serviceName: string;
  namespace: string;
  workload: string;
  availabilityTarget: number;
  latencyTargetP99Ms: number;
}

export const SLO_TARGETS: SloTarget[] = [
  {
    id: 'slo-keycloak',
    serviceName: 'Keycloak SSO & Auth',
    namespace: 'keycloak',
    workload: 'keycloak',
    availabilityTarget: 99.9,
    latencyTargetP99Ms: 250,
  },
  {
    id: 'slo-nextcloud',
    serviceName: 'Nextcloud Files',
    namespace: 'nextcloud',
    workload: 'nextcloud',
    availabilityTarget: 99.5,
    latencyTargetP99Ms: 500,
  },
  {
    id: 'slo-postgres',
    serviceName: 'PostgreSQL Relational DB',
    namespace: 'postgres',
    workload: 'postgres-postgresql',
    availabilityTarget: 99.99,
    latencyTargetP99Ms: 50,
  },
  {
    id: 'slo-traefik',
    serviceName: 'Traefik API Gateway',
    namespace: 'traefik',
    workload: 'traefik',
    availabilityTarget: 99.95,
    latencyTargetP99Ms: 100,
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
  listPods: (namespace: string) => Promise<PodInfo[]>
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
  const budgetRate = 100 - target.availabilityTarget;
  const burnRate = budgetRate > 0 ? round(errorRate / budgetRate, 2) : 0;

  const errorBudgetTotalMinutes = round((budgetRate / 100) * BUDGET_WINDOW_MINUTES, 2);
  // Snapshot extrapolation, not measured history: the budget the
  // service would consume if the current error rate held for the
  // whole 30-day window.
  const consumedMinutes = round((errorRate / 100) * BUDGET_WINDOW_MINUTES, 2);
  const errorBudgetRemainingPct =
    errorBudgetTotalMinutes > 0
      ? Math.min(100, Math.max(0, round((1 - consumedMinutes / errorBudgetTotalMinutes) * 100, 1)))
      : 100;

  let status: ServiceSloRecord['status'];
  // Status comes from the live burn signal. With snapshot-extrapolated
  // consumption, remaining = 100 × (1 − burn), so a remaining<=0 check
  // would swallow every burn>=1 case; EXHAUSTED is reserved for
  // measured cumulative consumption (Prometheus client follow-up) and
  // is unreachable from a snapshot.
  if (circuitBreakerTripped) {
    status = 'CRITICAL_BURN';
  } else if (burnRate >= 5) {
    status = 'CRITICAL_BURN';
  } else if (burnRate >= 2) {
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
    currentLatencyP99Ms: null,
    errorBudgetRemainingPct,
    errorBudgetTotalMinutes,
    consumedMinutes,
    burnRate1h: burnRate,
    burnRate6h: burnRate,
    burnRate24h: burnRate,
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

  const records: ServiceSloRecord[] = [];
  for (const target of SLO_TARGETS) {
    const record = await buildSloRecord(target, deps, listPods);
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
