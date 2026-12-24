/**
 * eBPF studio (Phase 2) — REAL flow data from Hubble Relay.
 *
 * The old implementation fabricated six hardcoded pods/flows (including
 * a DROPPED flow blamed on a NetworkPolicy that was never observed) and
 * fully hardcoded DNS numbers, even with no cluster at all. This version
 * reads flows from Hubble Relay via the `hubble` CLI (see hubble.ts)
 * and DNS telemetry from CoreDNS metrics, with Hubble DNS flows as the
 * fallback. When neither source answers, it throws
 * ClusterUnavailableError — the route maps that to 503 — instead of
 * inventing data.
 *
 * Honest limits, by field:
 * - `packetRate` is a real aggregate: flows in the same
 *   (sourcePod, targetPod, port, protocol) group, divided by the
 *   observed window (the span between the earliest and latest flow
 *   timestamps, minimum 1s).
 * - `throughputKbps` is null: Hubble flow records carry no byte
 *   counts, so throughput is not measurable from them.
 * - `latencyMs` is null: a flow record is one packet event at one
 *   observation point; request/response latency cannot be derived
 *   from individual records.
 * - DNS `avgLatencyMs`/`p95LatencyMs` are real when CoreDNS metrics
 *   answer (mean = sum/count, p95 from the duration histogram) and
 *   null when only the Hubble fallback is available (flow records
 *   carry no per-query latency). Per-domain latency is likewise null.
 * - DNS counts are cumulative-since-CoreDNS-start when CoreDNS
 *   metrics answer; in the Hubble fallback they are windowed counts
 *   over the observed flow sample.
 */
import { processManager, type CommandWaitResult, type RunCommandOptions } from './executor.js';
import { observeHubbleFlows, type HubbleClientDeps, type HubbleFlow } from './hubble.js';
import { K8sClient, PodInfo } from './k8s.js';
import { scanNetworkPolicies, type NetworkPolicyReport } from './netpol.js';

export interface NetworkFlowRecord {
  id: string;
  timestamp: string;
  sourceNamespace: string;
  sourcePod: string;
  sourceIp: string;
  targetNamespace: string;
  targetPod: string;
  targetIp: string;
  port: number;
  protocol: 'HTTP/1.1' | 'HTTP/2' | 'gRPC' | 'PostgreSQL' | 'Redis' | 'DNS' | 'TCP' | 'UDP';
  packetRate: number; // packets per second, aggregated over the observed window
  /** Null: throughput is not measurable from Hubble flow records (no byte counts). */
  throughputKbps: number | null;
  /** Null: per-flow latency is not measurable from Hubble flow records. */
  latencyMs: number | null;
  status: 'ESTABLISHED' | 'SYN_SENT' | 'RESET' | 'DROPPED' | 'TIMED_OUT';
  dropReason?: string;
}

export interface DnsTelemetry {
  /** Null when only the Hubble fallback is available (no per-query latency in flow records). */
  avgLatencyMs: number | null;
  /** Null when only the Hubble fallback is available. */
  p95LatencyMs: number | null;
  totalQueries: number;
  successRate: number;
  nxdomainCount: number;
  servfailCount: number;
  topDomains: Array<{ domain: string; count: number; latencyMs: number | null; status: string }>;
}

export interface FlowInspectionResult {
  sourcePod: string;
  targetPod: string;
  port: number;
  canConnect: boolean;
  reason: string;
  policyBlocking?: string;
  /** Null: policy evaluation sends no packet, so no latency is measured. */
  latencyMs: number | null;
}

/** Injectable seams for the eBPF studio (Batch C pattern). */
export interface EbpfDeps {
  /** Observe flows from Hubble Relay (default: observeHubbleFlows). */
  observeFlows?: (opts: {
    namespace?: string;
    protocol?: string;
    last?: number;
  }) => Promise<HubbleFlow[]>;
  /** Hubble client deps, passed through to the default observeFlows. */
  hubbleDeps?: HubbleClientDeps;
  /** Run kubectl (default: processManager.runCommandAndWait). CoreDNS metrics fetch only. */
  runKubectl?: (args: string[], options: RunCommandOptions) => Promise<CommandWaitResult>;
}

function defaultRunKubectl(
  args: string[],
  options: RunCommandOptions
): Promise<CommandWaitResult> {
  return processManager.runCommandAndWait('kubectl', args, options);
}

function round(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

/** Map a Hubble L7/L4 record to the studio's protocol label. */
export function hubbleProtocolOf(flow: HubbleFlow): NetworkFlowRecord['protocol'] {
  const l7 = (flow.l7Type || '').toUpperCase();
  if (l7 === 'DNS') return 'DNS';
  if (l7 === 'HTTP') return flow.httpProtocol === 'HTTP/2' ? 'HTTP/2' : 'HTTP/1.1';
  if (l7 === 'GRPC') return 'gRPC';
  if (l7 === 'KAFKA') return 'TCP';
  if (flow.port === 5432) return 'PostgreSQL';
  if (flow.port === 6379) return 'Redis';
  // No L7 type: fall back to the transport the record carries.
  if (flow.l4Protocol === 'UDP') return 'UDP';
  return flow.port === 53 ? 'DNS' : 'TCP';
}

/** Map a Hubble verdict (+ TCP flags) to the studio's flow status. */
export function hubbleStatusOf(flow: HubbleFlow): NetworkFlowRecord['status'] {
  switch (flow.verdict) {
    case 'DROPPED':
      return 'DROPPED';
    case 'ERROR':
      return 'RESET';
    case 'FORWARDED':
    case 'AUDIT':
    case 'REDIRECTED':
    case 'TRACED':
      // A lone SYN with no ACK and no reply is a connection attempt that
      // has not established yet — the only SYN_SENT state derivable from
      // a flow record.
      if (flow.tcpFlags?.syn && !flow.tcpFlags.ack && !flow.isReply) return 'SYN_SENT';
      return 'ESTABLISHED';
    default:
      return 'ESTABLISHED';
  }
}

/**
 * Aggregate raw Hubble flows into NetworkFlowRecords. `packetRate` is
 * the count of flows in the same (sourcePod, targetPod, port, protocol)
 * group divided by the observed window — the span between the earliest
 * and latest flow timestamps, floored at 1s so a single flow still
 * yields a finite rate.
 */
export function aggregateHubbleFlows(flows: HubbleFlow[]): NetworkFlowRecord[] {
  if (flows.length === 0) return [];
  const times = flows
    .map((f) => Date.parse(f.time))
    .filter((t) => Number.isFinite(t));
  const windowSeconds =
    times.length >= 2 ? Math.max(1, (Math.max(...times) - Math.min(...times)) / 1000) : 1;

  const groups = new Map<string, HubbleFlow[]>();
  for (const flow of flows) {
    const key = [
      flow.sourcePod,
      flow.targetPod,
      flow.port,
      hubbleProtocolOf(flow),
    ].join('|');
    const group = groups.get(key);
    if (group) group.push(flow);
    else groups.set(key, [flow]);
  }

  const records: NetworkFlowRecord[] = [];
  flows.forEach((flow, index) => {
    const key = [
      flow.sourcePod,
      flow.targetPod,
      flow.port,
      hubbleProtocolOf(flow),
    ].join('|');
    const group = groups.get(key) ?? [flow];
    records.push({
      id: `hubble-${index}`,
      timestamp: flow.time,
      sourceNamespace: flow.sourceNamespace,
      sourcePod: flow.sourcePod,
      sourceIp: flow.sourceIp,
      targetNamespace: flow.targetNamespace,
      targetPod: flow.targetPod,
      targetIp: flow.targetIp,
      port: flow.port,
      protocol: hubbleProtocolOf(flow),
      packetRate: round(group.length / windowSeconds, 2),
      throughputKbps: null,
      latencyMs: null,
      status: hubbleStatusOf(flow),
      dropReason: flow.dropReason,
    });
  });
  return records;
}

/**
 * Capture live flows from Hubble Relay. Throws ClusterUnavailableError
 * when the cluster is down, Hubble Relay is not running, or the relay
 * is unreachable — never a fabricated row. An empty result means no
 * flows were observed in the window.
 *
 * The namespace filter is passed to `hubble observe --namespace`,
 * which matches flows whose source OR destination is in the namespace.
 */
export async function captureLiveFlows(
  filterNamespace?: string,
  deps: EbpfDeps = {}
): Promise<NetworkFlowRecord[]> {
  const observeFlows =
    deps.observeFlows ?? ((opts) => observeHubbleFlows(opts, deps.hubbleDeps));
  const flows = await observeFlows(
    filterNamespace ? { namespace: filterNamespace } : {}
  );
  return aggregateHubbleFlows(flows);
}

interface CoreDnsMetrics {
  totalQueries: number;
  successRate: number;
  nxdomainCount: number;
  servfailCount: number;
  avgLatencyMs: number | null;
  p95LatencyMs: number | null;
}

/**
 * Parse CoreDNS Prometheus metrics (text format) into aggregate DNS
 * telemetry. Handles both the current `coredns_dns_requests_total`
 * and the legacy `coredns_dns_request_count_total` names. Returns null
 * when the text carries no recognizable CoreDNS metrics at all.
 */
export function parseCoreDnsMetrics(text: string): CoreDnsMetrics | null {
  const counts = new Map<string, number>();
  const buckets: Array<{ le: number; count: number }> = [];
  let durationSum: number | null = null;
  let durationCount: number | null = null;

  const metricRe =
    /^(coredns_dns_requests_total|coredns_dns_request_count_total|coredns_dns_request_duration_seconds_bucket|coredns_dns_request_duration_seconds_sum|coredns_dns_request_duration_seconds_count)(?:\{([^}]*)\})?\s+([0-9.eE+-]+)$/;
  const labelRe = /(\w+)="([^"]*)"/g;

  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const match = metricRe.exec(trimmed);
    if (!match) continue;
    const [, name, labelsRaw, valueRaw] = match;
    const value = Number(valueRaw);
    if (!Number.isFinite(value)) continue;
    const labels: Record<string, string> = {};
    for (const labelMatch of (labelsRaw ?? '').matchAll(labelRe)) {
      const labelName = labelMatch[1];
      const labelValue = labelMatch[2];
      if (labelName !== undefined && labelValue !== undefined) {
        labels[labelName] = labelValue;
      }
    }
    if (name === 'coredns_dns_requests_total' || name === 'coredns_dns_request_count_total') {
      const rcode = labels.rcode || 'UNKNOWN';
      counts.set(rcode, (counts.get(rcode) ?? 0) + value);
    } else if (name === 'coredns_dns_request_duration_seconds_bucket') {
      const le = labels.le === '+Inf' ? Infinity : Number(labels.le);
      if (Number.isFinite(le)) buckets.push({ le, count: value });
    } else if (name === 'coredns_dns_request_duration_seconds_sum') {
      durationSum = value;
    } else if (name === 'coredns_dns_request_duration_seconds_count') {
      durationCount = value;
    }
  }

  if (counts.size === 0 && buckets.length === 0 && durationSum === null && durationCount === null) {
    return null;
  }

  let total = 0;
  for (const count of counts.values()) total += count;
  const noerror = counts.get('NOERROR') ?? 0;
  const nxdomain = counts.get('NXDOMAIN') ?? 0;
  const servfail = counts.get('SERVFAIL') ?? 0;

  let avgLatencyMs: number | null = null;
  if (durationSum !== null && durationCount !== null && durationCount > 0) {
    avgLatencyMs = round((durationSum / durationCount) * 1000, 2);
  }
  let p95LatencyMs: number | null = null;
  if (buckets.length > 0 && total > 0) {
    const sorted = [...buckets].sort((a, b) => a.le - b.le);
    const threshold = 0.95 * total;
    const hit = sorted.find((b) => b.count >= threshold && Number.isFinite(b.le));
    if (hit) p95LatencyMs = round(hit.le * 1000, 2);
  }

  return {
    totalQueries: Math.round(total),
    successRate: total > 0 ? round((noerror / total) * 100, 1) : 100,
    nxdomainCount: Math.round(nxdomain),
    servfailCount: Math.round(servfail),
    avgLatencyMs,
    p95LatencyMs,
  };
}

const COREDNS_METRICS_RAW =
  '/api/v1/namespaces/kube-system/services/kube-dns:9153/proxy/metrics';

/**
 * Fetch CoreDNS metrics via the API server proxy. Returns null when the
 * fetch fails or carries no recognizable metrics — the caller falls
 * back to Hubble DNS flows. A failure here is a source failure, not a
 * cluster failure (the cluster was already probed by observeFlows).
 */
async function fetchCoreDnsMetrics(deps: EbpfDeps): Promise<CoreDnsMetrics | null> {
  const runKubectl = deps.runKubectl ?? defaultRunKubectl;
  let res: CommandWaitResult;
  try {
    res = await runKubectl(['get', '--raw', COREDNS_METRICS_RAW], {
      cwd: process.cwd(),
      persist: false,
      timeoutMs: 15000,
    });
  } catch {
    return null;
  }
  if (res.code !== 0) return null;
  return parseCoreDnsMetrics(res.stdout);
}

/**
 * Aggregate Hubble DNS flows into per-domain counts. `latencyMs` is
 * null: per-domain latency is not measurable from flow records.
 */
export function aggregateDnsDomains(flows: HubbleFlow[]): DnsTelemetry['topDomains'] {
  const byDomain = new Map<string, { count: number; rcodes: Map<string, number> }>();
  for (const flow of flows) {
    if (!flow.dnsQuery) continue;
    const entry = byDomain.get(flow.dnsQuery) ?? { count: 0, rcodes: new Map() };
    entry.count += 1;
    const rcode = flow.dnsRcode || 'UNKNOWN';
    entry.rcodes.set(rcode, (entry.rcodes.get(rcode) ?? 0) + 1);
    byDomain.set(flow.dnsQuery, entry);
  }
  return [...byDomain.entries()]
    .sort((a, b) => b[1].count - a[1].count)
    .slice(0, 7)
    .map(([domain, entry]) => {
      const status = [...entry.rcodes.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 'UNKNOWN';
      return { domain, count: entry.count, latencyMs: null, status };
    });
}

/**
 * Real DNS telemetry: CoreDNS metrics for aggregate counters and
 * latency, Hubble DNS flows for the per-domain breakdown. Falls back
 * to Hubble-derived aggregates when CoreDNS metrics are unreachable
 * (the fallback is between two REAL sources, never invented numbers).
 * Throws ClusterUnavailableError when the cluster/relay is
 * unreachable — the observeFlows call probes both before anything
 * else.
 */
export async function getDnsTelemetry(deps: EbpfDeps = {}): Promise<DnsTelemetry> {
  const observeFlows =
    deps.observeFlows ?? ((opts) => observeHubbleFlows(opts, deps.hubbleDeps));
  const dnsFlows = await observeFlows({ protocol: 'dns' });
  const topDomains = aggregateDnsDomains(dnsFlows);

  const coreDns = await fetchCoreDnsMetrics(deps);
  if (coreDns) {
    return {
      avgLatencyMs: coreDns.avgLatencyMs,
      p95LatencyMs: coreDns.p95LatencyMs,
      totalQueries: coreDns.totalQueries,
      successRate: coreDns.successRate,
      nxdomainCount: coreDns.nxdomainCount,
      servfailCount: coreDns.servfailCount,
      topDomains,
    };
  }

  // Hubble fallback: windowed counts over the observed DNS flow sample.
  const totalQueries = dnsFlows.length;
  let noerror = 0;
  let nxdomain = 0;
  let servfail = 0;
  for (const flow of dnsFlows) {
    if (flow.dnsRcode === 'NOERROR') noerror += 1;
    else if (flow.dnsRcode === 'NXDOMAIN') nxdomain += 1;
    else if (flow.dnsRcode === 'SERVFAIL') servfail += 1;
  }
  return {
    avgLatencyMs: null,
    p95LatencyMs: null,
    totalQueries,
    // 100 with zero queries means "no failures observed", not "all succeeded".
    successRate: totalQueries > 0 ? round((noerror / totalQueries) * 100, 1) : 100,
    nxdomainCount: nxdomain,
    servfailCount: servfail,
    topDomains,
  };
}

/**
 * Injectable seams for `simulatePacketDropInspection` (Batch C, C8). The
 * defaults hit the real cluster; tests pass fakes. `getPods` failures
 * propagate — a failed lookup must not be papered over with an answer.
 */
export interface PacketDropInspectionDeps {
  getPods?: () => Promise<PodInfo[]>;
  scanPolicies?: () => Promise<NetworkPolicyReport>;
}

/**
 * Evaluate a packet-drop inspection against real NetworkPolicy state
 * (Batch C, C8), replacing the old `targetPod.includes('postgres')`
 * substring heuristic.
 *
 * - Unknown target pod: deny with a not-found reason.
 * - No Ingress policy in the target namespace: allow (default-allow),
 *   and say so.
 * - An Ingress policy selecting all pods with zero ingress rules:
 *   deny, naming the policy (default-deny).
 * - An Ingress policy with rules: deny fail-closed — the report carries
 *   no pod labels or port rules, so whether the source is permitted
 *   cannot be verified.
 * - A label-scoped Ingress policy with zero rules: deny fail-closed —
 *   whether it selects the target pod cannot be determined from the
 *   report (pod labels are not in it).
 *
 * The port is echoed but not evaluated: the report carries no port data.
 * The source pod is not resolved either; policy evaluation here depends
 * only on the target namespace's policies.
 */
export async function simulatePacketDropInspection(
  sourcePod: string,
  targetPod: string,
  port: number,
  deps: PacketDropInspectionDeps = {}
): Promise<FlowInspectionResult> {
  const getPods = deps.getPods ?? (async () => new K8sClient().getPods());
  const scanPolicies = deps.scanPolicies ?? scanNetworkPolicies;

  const pods = await getPods();
  const target = pods.find((p) => p.name === targetPod);
  if (!target) {
    return {
      sourcePod,
      targetPod,
      port,
      canConnect: false,
      reason: `Target pod ${targetPod} not found in cluster.`,
      latencyMs: null,
    };
  }

  const report = await scanPolicies();
  const ingressPolicies = report.policies.filter(
    (p) => p.namespace === target.namespace && p.policyTypes.includes('Ingress')
  );

  if (ingressPolicies.length === 0) {
    return {
      sourcePod,
      targetPod,
      port,
      canConnect: true,
      reason: `No Ingress NetworkPolicy selects pods in namespace ${target.namespace}; default-allow. Port ${port} is not evaluated against policy port rules.`,
      latencyMs: null,
    };
  }

  const deny = (policyName: string, reason: string): FlowInspectionResult => ({
    sourcePod,
    targetPod,
    port,
    canConnect: false,
    reason,
    policyBlocking: `${target.namespace}/${policyName}`,
    latencyMs: null,
  });

  const allPodsDefaultDeny = ingressPolicies.find(
    (p) => p.podSelector === 'all pods' && p.ingressRuleCount === 0
  );
  if (allPodsDefaultDeny) {
    return deny(
      allPodsDefaultDeny.name,
      `Ingress denied by NetworkPolicy ${allPodsDefaultDeny.name}: it selects all pods in namespace ${target.namespace} and defines no ingress rules (default-deny).`
    );
  }

  const withRules = ingressPolicies.find((p) => p.ingressRuleCount > 0);
  if (withRules) {
    return deny(
      withRules.name,
      `Cannot verify source pod ${sourcePod} is permitted by NetworkPolicy ${withRules.name} in namespace ${target.namespace}: ingress rules are not evaluated against pod labels, so the connection is denied by default.`
    );
  }

  const labelScopedDefaultDeny = ingressPolicies[0];
  if (!labelScopedDefaultDeny) {
    // Unreachable: the empty-list case returned default-allow above.
    return {
      sourcePod,
      targetPod,
      port,
      canConnect: true,
      reason: `No Ingress NetworkPolicy selects pods in namespace ${target.namespace}; default-allow. Port ${port} is not evaluated against policy port rules.`,
      latencyMs: null,
    };
  }
  return deny(
    labelScopedDefaultDeny.name,
    `Cannot verify NetworkPolicy ${labelScopedDefaultDeny.name} in namespace ${target.namespace} selects target pod ${targetPod}: label-scoped policies are not evaluated against pod labels, so the connection is denied by default.`
  );
}
