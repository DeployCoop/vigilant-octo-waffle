/**
 * Prometheus HTTP API client (track 4, #160 follow-up).
 *
 * Reads REAL SLO telemetry from the main kube-prometheus-stack
 * Prometheus: sloth's burn-rate recording rules, the measured
 * period error budget, and live p99 latency from histogram metrics.
 *
 * Reachability, in order (the hubble.ts pattern):
 *   1. The Prometheus Service's ClusterIP (discovered via the
 *      Kubernetes API). The orchestrator runs on the k3s host, and
 *      Cilium's kube-proxy replacement makes ClusterIP services
 *      reachable from the host (`enable-host-reachable-services`).
 *   2. `localhost:9090` — the operator port-forward address, for an
 *      operator who runs
 *      `kubectl port-forward -n monitoring svc/prometheus-kube-prometheus-prometheus 9090:9090`.
 *
 * Service identity, confirmed from a real helm-template of
 * kube-prometheus-stack 93.11.0 (release `prometheus`, namespace
 * `monitoring` — see argo/kube-prometheus-stack/argocd.yaml):
 *   Service `prometheus-kube-prometheus-prometheus`, namespace
 *   `monitoring`, port 9090 (`http-web`). The Prometheus CR has the
 *   same name, so the operator's StatefulSet pods are
 *   `prometheus-prometheus-kube-prometheus-prometheus-0`.
 *
 * Sloth metric names, determined from a real sloth v0.12.0
 * generation (the image the sloth 0.16.0 chart deploys) with the
 * chart's config — optimized rules on, default 30d period — over
 * sample SLO specs for the four SLO_TARGETS services. Sloth
 * generates the same 15 recording rules per SLO (availability and
 * latency SLOs alike; only the labels differ):
 *   - `slo:sli_error:ratio_rate5m|30m|1h|2h|6h|1d|3d|30d`
 *     (labels `sloth_id`, `sloth_service`, `sloth_slo`,
 *     `sloth_window`; the 30d rule is the optimized one, an average
 *     of the 5m samples over 30d)
 *   - `slo:objective:ratio`, `slo:error_budget:ratio`,
 *     `slo:time_period:days`, `slo:current_burn_rate:ratio`
 *     (5m error ratio / budget), `slo:period_burn_rate:ratio`
 *     (30d error ratio / budget),
 *     `slo:period_error_budget_remaining:ratio` (1 - period burn)
 *   - `sloth_slo_info`
 * The `sloth_id` label is `<service>-<slo-name>` (e.g.
 * `keycloak-availability`); the queries in slo.ts select on it.
 * The SLI *expressions* inside the rules are the sloth track's
 * specs — this client only depends on the rule names + labels.
 *
 * Failure contract: anything that means "no real telemetry can be
 * read" throws. `ClusterUnavailableError` when the cluster is down,
 * no Prometheus pod is Running, or no base answers at all; a plain
 * Error when a base answers but the query fails (e.g. bad PromQL —
 * that is a code bug, and it must fail loudly, never silently fall
 * back to invented values). A query that succeeds but matches no
 * series returns null (the metric is absent — the caller keeps its
 * previous behaviour for that field), never a fabricated value.
 *
 * Injectable seams (Batch C pattern): defaults hit the real cluster;
 * tests pass fakes. `fetchFn` must behave like `fetch`.
 */
import { ClusterUnavailableError } from './errors.js';
import { K8sClient, type PodInfo } from './k8s.js';

export const PROMETHEUS_NAMESPACE = 'monitoring';
export const PROMETHEUS_SERVICE = 'prometheus-kube-prometheus-prometheus';
export const PROMETHEUS_PORT = 9090;
/** Pod name prefix of the operator's Prometheus StatefulSet. */
export const PROMETHEUS_POD_NAME_PREFIX =
  'prometheus-prometheus-kube-prometheus-prometheus-';
export const PROMETHEUS_LOCAL_FORWARD = 'localhost:9090';
export const PROMETHEUS_REQUEST_TIMEOUT_MS = 10000;

export const PROMETHEUS_UNAVAILABLE_HINT =
  'Prometheus is not reachable. Check the kube-prometheus-stack release in namespace monitoring ' +
  '(ArgoCD app `prometheus`), or expose it with `kubectl port-forward -n monitoring ' +
  'svc/prometheus-kube-prometheus-prometheus 9090:9090`.';

/** One sample of a Prometheus range-query result. */
export interface PrometheusSample {
  /** Unix timestamp in seconds (may carry a fractional part). */
  timestamp: number;
  value: number;
}

/** A connected Prometheus session: bases already resolved. */
export interface PrometheusSession {
  /** Instant query; null when the query matches no series. */
  queryInstant: (query: string) => Promise<number | null>;
  /**
   * Range query; [] when the query matches no series. `step` is a
   * Prometheus duration string (e.g. `15m`).
   */
  queryRange: (
    query: string,
    start: Date,
    end: Date,
    step: string
  ) => Promise<PrometheusSample[]>;
}

export interface PrometheusClientDeps {
  /** Cluster probe (default: new K8sClient().getTelemetry().isConnected). */
  probeCluster?: () => Promise<boolean>;
  /** List pods in a namespace (default: new K8sClient().getPods(ns)). */
  listPods?: (namespace: string) => Promise<PodInfo[]>;
  /** Read a Service's ClusterIP (default: new K8sClient().getServiceClusterIP(ns, name)). */
  getServiceClusterIP?: (namespace: string, name: string) => Promise<string | null>;
  /** HTTP fetch (default: globalThis.fetch). */
  fetchFn?: typeof fetch;
  /** Pre-resolved base URLs; when absent they are resolved via getServiceClusterIP. */
  baseUrls?: string[];
}

function defaultProbeCluster(): Promise<boolean> {
  return new K8sClient().getTelemetry().then((t) => t.isConnected);
}

function defaultListPods(namespace: string): Promise<PodInfo[]> {
  return new K8sClient().getPods(namespace);
}

function defaultGetServiceClusterIP(namespace: string, name: string): Promise<string | null> {
  return new K8sClient().getServiceClusterIP(namespace, name);
}

/**
 * Verify Prometheus pods are Running. Throws ClusterUnavailableError
 * when the cluster is down or no Prometheus pod is Running (with the
 * install hint in the message). Returns the count of Running
 * Prometheus pods.
 */
export async function ensurePrometheusRunning(
  deps: PrometheusClientDeps = {}
): Promise<number> {
  const probeCluster = deps.probeCluster ?? defaultProbeCluster;
  if (!(await probeCluster())) {
    throw new ClusterUnavailableError();
  }
  const listPods = deps.listPods ?? defaultListPods;
  const pods = await listPods(PROMETHEUS_NAMESPACE);
  const running = pods.filter(
    (p) => p.name.startsWith(PROMETHEUS_POD_NAME_PREFIX) && p.status === 'Running'
  );
  if (running.length === 0) {
    throw new ClusterUnavailableError(PROMETHEUS_UNAVAILABLE_HINT);
  }
  return running.length;
}

/**
 * Discover Prometheus' reachable base URLs: the Service ClusterIP
 * first, then the localhost port-forward address. The port-forward
 * is always included — it is the operator fallback, tried second.
 */
export async function resolvePrometheusBaseUrls(
  deps: PrometheusClientDeps = {}
): Promise<string[]> {
  const getServiceClusterIP = deps.getServiceClusterIP ?? defaultGetServiceClusterIP;
  const bases: string[] = [];
  // A failed Service read must not kill the lookup: the localhost
  // port-forward is still a live base. (Hubble's resolver lets the
  // error propagate; here the caller degrades to snapshot values on
  // ClusterUnavailableError, so discovery must fail soft.)
  let clusterIp: string | null;
  try {
    clusterIp = await getServiceClusterIP(PROMETHEUS_NAMESPACE, PROMETHEUS_SERVICE);
  } catch {
    clusterIp = null;
  }
  if (clusterIp) bases.push(`http://${clusterIp}:${PROMETHEUS_PORT}`);
  bases.push(`http://${PROMETHEUS_LOCAL_FORWARD}`);
  return bases;
}

async function fetchJson(
  url: string,
  fetchFn: typeof fetch
): Promise<{ ok: boolean; status: number; body: unknown }> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), PROMETHEUS_REQUEST_TIMEOUT_MS);
  try {
    const res = await fetchFn(url, { signal: controller.signal });
    let body: unknown = null;
    try {
      body = await res.json();
    } catch {
      // A 200 with a non-JSON body is a malformed answer, not a
      // network failure — the caller records it as "answered".
      body = null;
    }
    return { ok: res.ok, status: res.status, body };
  } finally {
    clearTimeout(timeout);
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object';
}

/**
 * Parse a `/api/v1/query` response. Returns the first series' latest
 * value, or null when the query matches no series (metric absent) or
 * the value is not a finite number. Throws a plain Error on a
 * Prometheus `error` status or a malformed body.
 */
export function parseInstantResponse(body: unknown): number | null {
  if (!isObject(body)) throw new Error('Prometheus returned a malformed response (not an object).');
  if (body.status === 'error') {
    throw new Error(
      `Prometheus query failed: ${typeof body.error === 'string' ? body.error : 'unknown error'}`
    );
  }
  if (body.status !== 'success' || !isObject(body.data) || !Array.isArray(body.data.result)) {
    throw new Error('Prometheus returned a malformed response (no result array).');
  }
  const first = body.data.result[0];
  if (!first || !isObject(first) || !Array.isArray(first.value) || first.value.length < 2) {
    return null;
  }
  const value = Number(first.value[1]);
  return Number.isFinite(value) ? value : null;
}

/**
 * Parse a `/api/v1/query_range` response. Returns the first series'
 * samples, or [] when the query matches no series. Throws a plain
 * Error on a Prometheus `error` status or a malformed body.
 */
export function parseRangeResponse(body: unknown): PrometheusSample[] {
  if (!isObject(body)) throw new Error('Prometheus returned a malformed response (not an object).');
  if (body.status === 'error') {
    throw new Error(
      `Prometheus query failed: ${typeof body.error === 'string' ? body.error : 'unknown error'}`
    );
  }
  if (body.status !== 'success' || !isObject(body.data) || !Array.isArray(body.data.result)) {
    throw new Error('Prometheus returned a malformed response (no result array).');
  }
  const first = body.data.result[0];
  if (!first || !isObject(first) || !Array.isArray(first.values)) {
    return [];
  }
  const samples: PrometheusSample[] = [];
  for (const pair of first.values) {
    if (!Array.isArray(pair) || pair.length < 2) continue;
    const timestamp = Number(pair[0]);
    const value = Number(pair[1]);
    if (Number.isFinite(timestamp) && Number.isFinite(value)) {
      samples.push({ timestamp, value });
    }
  }
  return samples;
}

function buildQueryUrl(base: string, path: string, params: Record<string, string>): string {
  const url = new URL(path, base);
  for (const [key, value] of Object.entries(params)) {
    url.searchParams.set(key, value);
  }
  return url.toString();
}

async function queryAcrossBases<T>(
  bases: string[],
  path: string,
  params: Record<string, string>,
  parse: (body: unknown) => T,
  deps: PrometheusClientDeps
): Promise<T> {
  const fetchFn = deps.fetchFn ?? globalThis.fetch;
  let answered = false;
  const failures: string[] = [];
  for (const base of bases) {
    const url = buildQueryUrl(base, path, params);
    let res: { ok: boolean; status: number; body: unknown };
    try {
      res = await fetchJson(url, fetchFn);
    } catch (err) {
      // Network failure / abort / DNS: this base does not answer.
      // Try the next one; ClusterUnavailableError is decided below.
      failures.push(`${base}: ${err instanceof Error ? err.message : String(err)}`);
      continue;
    }
    answered = true;
    if (!res.ok) {
      failures.push(`${base}: HTTP ${res.status}`);
      continue;
    }
    if (res.body === null) {
      failures.push(`${base}: non-JSON response`);
      continue;
    }
    return parse(res.body);
  }
  if (answered) {
    // At least one base answered: Prometheus is reachable, the query
    // (or the response) is at fault. Fail loudly, never fall back to
    // invented values.
    throw new Error(`Prometheus query failed (${failures.join('; ') || 'no detail'}).`);
  }
  throw new ClusterUnavailableError(
    `${PROMETHEUS_UNAVAILABLE_HINT} (${failures.join('; ') || 'no detail'})`
  );
}

async function resolveBases(deps: PrometheusClientDeps): Promise<string[]> {
  return deps.baseUrls ?? resolvePrometheusBaseUrls(deps);
}

/**
 * Instant query against `/api/v1/query`. Returns the latest sample
 * value, or null when the query matches no series. Throws
 * ClusterUnavailableError when no Prometheus base answers; throws a
 * plain Error when a base answers but the query fails.
 */
export async function queryPrometheusInstant(
  query: string,
  deps: PrometheusClientDeps = {}
): Promise<number | null> {
  const bases = await resolveBases(deps);
  return queryAcrossBases(bases, '/api/v1/query', { query }, parseInstantResponse, deps);
}

/**
 * Range query against `/api/v1/query_range`. Returns the first
 * series' samples, or [] when the query matches no series. Throws
 * ClusterUnavailableError when no Prometheus base answers; throws a
 * plain Error when a base answers but the query fails.
 */
export async function queryPrometheusRange(
  query: string,
  start: Date,
  end: Date,
  step: string,
  deps: PrometheusClientDeps = {}
): Promise<PrometheusSample[]> {
  const bases = await resolveBases(deps);
  return queryAcrossBases(
    bases,
    '/api/v1/query_range',
    {
      query,
      start: String(Math.floor(start.getTime() / 1000)),
      end: String(Math.floor(end.getTime() / 1000)),
      step,
    },
    parseRangeResponse,
    deps
  );
}

/**
 * Connect to Prometheus: verify pods are Running, then resolve the
 * base URLs once and return a session whose queries reuse them.
 * Throws ClusterUnavailableError when the cluster is down, no
 * Prometheus pod is Running, or the Service cannot be read and no
 * port-forward answers (the first query decides that last case).
 * The session's queries still throw ClusterUnavailableError if
 * Prometheus stops answering mid-session.
 */
export async function connectPrometheus(
  deps: PrometheusClientDeps = {}
): Promise<PrometheusSession> {
  await ensurePrometheusRunning(deps);
  const bases = await resolvePrometheusBaseUrls(deps);
  const sessionDeps: PrometheusClientDeps = { ...deps, baseUrls: bases };
  return {
    queryInstant: (query: string) => queryPrometheusInstant(query, sessionDeps),
    queryRange: (query: string, start: Date, end: Date, step: string) =>
      queryPrometheusRange(query, start, end, step, sessionDeps),
  };
}
