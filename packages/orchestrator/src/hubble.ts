/**
 * Hubble client (Phase 2, eBPF studio).
 *
 * Reads REAL network flows from Hubble Relay via the `hubble` CLI — the
 * client Cilium documents (`hubble observe --server <relay> --output
 * json`). The relay's client-facing port is plaintext gRPC on port 80 of
 * the `hubble-relay` Service in `kube-system`; the mTLS the Cilium docs
 * describe is between relay and agents, not between clients and relay.
 *
 * Reachability, in order:
 *   1. The relay Service's ClusterIP (discovered via the Kubernetes API).
 *      The orchestrator runs on the k3s host, and Cilium's kube-proxy
 *      replacement makes ClusterIP services reachable from the host
 *      (`enable-host-reachable-services`).
 *   2. `localhost:4245` — the documented port-forward address, for an
 *      operator who runs `cilium hubble port-forward` (or
 *      `kubectl port-forward -n kube-system svc/hubble-relay 4245:80`).
 *
 * Failure contract: anything that means "no real flows can be read"
 * throws. `ClusterUnavailableError` when the cluster is down or the
 * relay is not running / unreachable; a plain Error (with an install
 * hint) when the `hubble` CLI itself is missing. Nothing here ever
 * returns seeded or invented flows.
 *
 * The CLI is invoked only through the hardened executor
 * (`runCommandAndWait`); `hubble` is allowlisted in `executor.ts`
 * with a tight argv policy (observe only, fixed flags, no --follow,
 * no --input-file, no TLS file flags, server must be host:port).
 *
 * Injectable seams (Batch C pattern): defaults hit the real cluster;
 * tests pass fakes. `run` must behave like
 * `processManager.runCommandAndWait` (a CommandWaitResult).
 */
import { processManager, type CommandWaitResult, type RunCommandOptions } from './executor.js';
import { ClusterUnavailableError } from './errors.js';
import { K8sClient, type PodInfo } from './k8s.js';

export const HUBBLE_RELAY_NAMESPACE = 'kube-system';
export const HUBBLE_RELAY_SERVICE = 'hubble-relay';
export const HUBBLE_RELAY_PORT = 80;
export const HUBBLE_LOCAL_FORWARD = 'localhost:4245';
export const HUBBLE_OBSERVE_LAST = 500;
export const HUBBLE_REQUEST_TIMEOUT = '10s';

/** One Hubble flow record, normalized from the CLI's JSON output. */
export interface HubbleFlow {
  /** RFC3339 timestamp from the flow record. */
  time: string;
  sourceNamespace: string;
  sourcePod: string;
  sourceIp: string;
  targetNamespace: string;
  targetPod: string;
  targetIp: string;
  /** Destination port (0 when the record carries none). */
  port: number;
  /** L7 type as reported by Hubble (`DNS`, `HTTP`, `Kafka`, …), if any. */
  l7Type?: string;
  /** Transport protocol of the flow (`TCP` or `UDP`), when the record carries one. */
  l4Protocol?: 'TCP' | 'UDP';
  /** HTTP protocol string from the L7 record (`HTTP/1.1`, `HTTP/2`), if any. */
  httpProtocol?: string;
  /** DNS query name, for DNS flows. */
  dnsQuery?: string;
  /** DNS response code (`NOERROR`, `NXDOMAIN`, `SERVFAIL`, …), for DNS flows. */
  dnsRcode?: string;
  /** Hubble verdict: FORWARDED, DROPPED, ERROR, AUDIT, REDIRECTED, TRACED. */
  verdict: string;
  /** Drop reason (e.g. `POLICY_DENIED`), present when the verdict is DROPPED. */
  dropReason?: string;
  /** True when the flow is reply traffic (server → client). */
  isReply: boolean;
  /** TCP flags, when the flow is TCP. */
  tcpFlags?: { syn?: boolean; ack?: boolean; rst?: boolean; fin?: boolean };
}

export interface HubbleClientDeps {
  /** Cluster probe (default: new K8sClient().getTelemetry().isConnected). */
  probeCluster?: () => Promise<boolean>;
  /** List pods in a namespace (default: new K8sClient().getPods(ns)). */
  listPods?: (namespace: string) => Promise<PodInfo[]>;
  /** Read a Service's ClusterIP (default: new K8sClient().getServiceClusterIP(ns, name)). */
  getServiceClusterIP?: (namespace: string, name: string) => Promise<string | null>;
  /** Run a command (default: processManager.runCommandAndWait). */
  run?: (
    command: string,
    args: string[],
    options: RunCommandOptions
  ) => Promise<CommandWaitResult>;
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

function defaultRun(
  command: string,
  args: string[],
  options: RunCommandOptions
): Promise<CommandWaitResult> {
  return processManager.runCommandAndWait(command, args, options);
}

export const HUBBLE_INSTALL_HINT =
  'Hubble Relay is not running. Install Cilium with Hubble first: ./src/k3s_cni.sh install cilium --hubble (or Deploy Cilium Suite from the cluster page).';

export const HUBBLE_CLI_MISSING_HINT =
  'The `hubble` CLI is not installed on this host. It is installed automatically by ./src/k3s_cni.sh install cilium --hubble; see https://docs.cilium.io/en/stable/gettingstarted/hubble-setup/ for a manual install.';

/**
 * Verify Hubble Relay pods are Running. Throws ClusterUnavailableError
 * when the cluster is down or no relay pod is Running (with the install
 * hint in the message). Returns the count of Running relay pods.
 */
export async function ensureHubbleRelayRunning(deps: HubbleClientDeps = {}): Promise<number> {
  const probeCluster = deps.probeCluster ?? defaultProbeCluster;
  if (!(await probeCluster())) {
    throw new ClusterUnavailableError();
  }
  const listPods = deps.listPods ?? defaultListPods;
  const pods = await listPods(HUBBLE_RELAY_NAMESPACE);
  const relayPods = pods.filter(
    (p) => p.name.startsWith(`${HUBBLE_RELAY_SERVICE}-`) && p.status === 'Running'
  );
  if (relayPods.length === 0) {
    throw new ClusterUnavailableError(HUBBLE_INSTALL_HINT);
  }
  return relayPods.length;
}

/**
 * Discover the relay's reachable address: the Service ClusterIP, or null
 * when the Service cannot be read (the localhost port-forward address is
 * the fallback, tried by observeFlows).
 */
export async function resolveHubbleRelayServer(deps: HubbleClientDeps = {}): Promise<string | null> {
  const getServiceClusterIP = deps.getServiceClusterIP ?? defaultGetServiceClusterIP;
  const clusterIp = await getServiceClusterIP(HUBBLE_RELAY_NAMESPACE, HUBBLE_RELAY_SERVICE);
  if (!clusterIp) return null;
  return `${clusterIp}:${HUBBLE_RELAY_PORT}`;
}

/**
 * Parse one `hubble observe --output json` line into a normalized flow.
 * Returns null for lines that are not flow records (blank lines, log
 * lines, malformed JSON) — the caller counts them and fails closed when
 * NOTHING parses.
 */
export function parseHubbleFlowLine(line: string): HubbleFlow | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || !('flow' in parsed)) return null;
  const flow = (parsed as { flow: Record<string, unknown> }).flow;
  if (!flow || typeof flow !== 'object') return null;

  const str = (v: unknown): string => (typeof v === 'string' ? v : '');
  const obj = (v: unknown): Record<string, unknown> =>
    v && typeof v === 'object' ? (v as Record<string, unknown>) : {};

  const source = obj(flow.source);
  const destination = obj(flow.destination);
  const ip = obj(flow.ip);
  const l4 = obj(flow.l4);
  const l7 = obj(flow.l7);
  const tcp = obj(l4.TCP);
  const udp = obj(l4.UDP);
  const dns = obj(l7.dns);
  const http = obj(l7.http);

  const targetPort =
    typeof tcp.destination_port === 'number'
      ? tcp.destination_port
      : typeof udp.destination_port === 'number'
        ? udp.destination_port
        : 0;

  const flags = obj(tcp.flags);
  const bool = (v: unknown): boolean | undefined =>
    typeof v === 'boolean' ? v : undefined;

  return {
    time: str(flow.time),
    sourceNamespace: str(source.namespace),
    sourcePod: str(source.pod_name) || str(obj(flow.sourceService).name) || str(ip.source),
    sourceIp: str(ip.source),
    targetNamespace: str(destination.namespace),
    targetPod: str(destination.pod_name) || str(obj(flow.destinationService).name) || str(ip.destination),
    targetIp: str(ip.destination),
    port: targetPort,
    l7Type: str(l7.type) || undefined,
    l4Protocol: Object.keys(tcp).length > 0 ? 'TCP' : Object.keys(udp).length > 0 ? 'UDP' : undefined,
    httpProtocol: str(http.protocol) || undefined,
    dnsQuery: str(dns.query) || undefined,
    dnsRcode: str(dns.rcode) || undefined,
    verdict: str(flow.verdict) || 'UNKNOWN',
    dropReason: str(flow.drop_reason_desc) || undefined,
    isReply: flow.reply === true,
    tcpFlags:
      Object.keys(flags).length > 0
        ? {
            syn: bool(flags.SYN),
            ack: bool(flags.ACK),
            rst: bool(flags.RST),
            fin: bool(flags.FIN),
          }
        : undefined,
  };
}

/**
 * Observe recent flows from Hubble Relay.
 *
 * Verifies relay pods are Running first, then tries the discovered
 * ClusterIP address and falls back to the operator port-forward
 * (`localhost:4245`). Throws ClusterUnavailableError when the cluster
 * is down, the relay is not running, or no server answers; throws a
 * plain Error with the install hint when the `hubble` CLI is missing.
 * An empty result is an honest empty list (no flows observed in the
 * window) — never seeded rows.
 */
export async function observeHubbleFlows(
  opts: { namespace?: string; protocol?: string; last?: number } = {},
  deps: HubbleClientDeps = {}
): Promise<HubbleFlow[]> {
  await ensureHubbleRelayRunning(deps);
  const run = deps.run ?? defaultRun;
  const last = opts.last ?? HUBBLE_OBSERVE_LAST;

  const servers: string[] = [];
  const discovered = await resolveHubbleRelayServer(deps);
  if (discovered) servers.push(discovered);
  servers.push(HUBBLE_LOCAL_FORWARD);

  const failures: string[] = [];
  for (const server of servers) {
    const args = [
      'observe',
      '--server',
      server,
      '--output',
      'json',
      '--last',
      String(last),
      '--request-timeout',
      HUBBLE_REQUEST_TIMEOUT,
    ];
    if (opts.namespace) args.push('--namespace', opts.namespace);
    if (opts.protocol) args.push('--protocol', opts.protocol);

    let res: CommandWaitResult;
    try {
      res = await run('hubble', args, {
        cwd: process.cwd(),
        persist: false,
        timeoutMs: 30000,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (/ENOENT|not found|no such file/i.test(message)) {
        throw new Error(HUBBLE_CLI_MISSING_HINT, { cause: err });
      }
      throw new Error(`hubble observe failed: ${message}`, { cause: err });
    }
    if (res.code !== 0) {
      failures.push(`${server}: ${(res.stderr || res.stdout || `exit ${res.code}`).trim().slice(0, 200)}`);
      continue;
    }

    const lines = res.stdout.split('\n').filter((l) => l.trim().length > 0);
    const flows: HubbleFlow[] = [];
    let malformed = 0;
    for (const line of lines) {
      const parsed = parseHubbleFlowLine(line);
      if (parsed) flows.push(parsed);
      else malformed += 1;
    }
    if (flows.length === 0 && lines.length > 0) {
      throw new Error(
        `Hubble Relay at ${server} returned ${lines.length} line(s) but none parsed as flow records (${malformed} malformed).`
      );
    }
    return flows;
  }

  throw new ClusterUnavailableError(
    `Hubble Relay is unreachable at ${servers.join(' and ')} (${failures.join('; ') || 'no detail'}). ` +
      'If the relay is running, expose it with `cilium hubble port-forward` (or `kubectl port-forward -n kube-system svc/hubble-relay 4245:80`).'
  );
}
