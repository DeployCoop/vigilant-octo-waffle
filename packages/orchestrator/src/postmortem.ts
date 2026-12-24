/**
 * Postmortem studio (Phase 2) — timelines rebuilt from real cluster
 * events, root cause heuristic-labelled, never invented.
 *
 * The old implementation kept a hardcoded seed incident (an invented
 * SEV-1 OOM narrative) and generated a 4-event timeline with fixed
 * offsets, a fixed 25-minute duration, and a markdown report asserting
 * failover "restored full SLA availability within 25 minutes" — from
 * inputs (a title, workload names, a severity) that carried no incident
 * data at all. This version reads real data and nothing else:
 *
 * - Timeline: `kubectl get events -A -o json` through the hardened
 *   executor (read-only `get`; the executor policy permits it and
 *   forbids exec/cp/port-forward/--server). Only Warning events on
 *   Pods whose reason maps onto the IncidentEvent union are kept:
 *   OOMKilled -> OOM_KILLED, CrashLoopBackOff/BackOff -> CRASH_LOOP,
 *   Evicted -> POD_EVICTION. Other reasons (Started, Pulled, ...)
 *   are not incidents, and TRACE_LATENCY_SPIKE / CHAOS_FAULT have no
 *   kubectl-events source — they are never synthesized. An event with
 *   no parseable timestamp cannot be placed on a timeline and is
 *   dropped. The event timestamp is its first occurrence
 *   (firstTimestamp); recurrence is carried by the event's own count.
 * - Pod logs: the existing K8sClient.getPodLogs() (read-only use).
 * - Root cause: ai.ts heuristicAnalysis over the real event text +
 *   pod logs. It is a HEURISTIC and is labelled as such in the
 *   markdown and on the page — never an asserted fact. With no event
 *   or log evidence there is no root cause at all (null). One
 *   exception: for an Evicted event the root cause quotes the
 *   kubelet's own recorded eviction reason from the event message
 *   (the generic crash heuristic would mislabel an eviction as a
 *   process crash); the markdown says so.
 * - History: listHistoricalPostmortems groups the same real Warning
 *   events by (namespace, pod, reason). No incident events means an
 *   honest empty list. The seeded incident is gone. Severity is not
 *   observable from events: every historical incident is reported
 *   SEV-2 (needs attention) rather than asserting an outage (SEV-1)
 *   or a transient (SEV-3); the markdown says so.
 * - generatePostmortem with a cluster but no evidence for the named
 *   workloads returns only a templated skeleton labelled
 *   "draft — no telemetry attached": null detectedAt/resolvedAt/
 *   durationMinutes/rootCause, an empty timeline, and generic
 *   template action items. It never invents a root cause.
 * - Resolution is never observed: resolvedAt and durationMinutes are
 *   null on every report this module builds (the cluster records no
 *   end to an incident). Generated reports are returned, not stored:
 *   there is no persistent store, and an in-memory store would be
 *   process-local fiction (see the previews S3-M5 residual).
 *
 * Throws ClusterUnavailableError when the cluster is unreachable —
 * the route maps it to 503. A kubectl read failure surfaces as a
 * plain Error (route -> 500 with the generic fallback); a failed read
 * must never silently become "no telemetry". A pod-log read failure
 * likewise propagates instead of being papered over with an empty
 * string (K8sClient.getPodLogs reports a missing/deleted pod with a
 * sentinel string, which IS mapped to "no logs" — that is the normal
 * "pod is gone" path, not a failure).
 *
 * Alertmanager is NOT a source here yet: no Alertmanager Service
 * name/namespace is established anywhere in this repo (KPS 96.2.1
 * is in the catalog and the monitoring namespace is `monitoring`,
 * but the in-cluster Service name and API port are unverified
 * without a live cluster), so guessing them would trade one
 * fabrication for another. Events are the source in this slice;
 * Alertmanager alert history is the named follow-up once the
 * Service is discovered on a live cluster.
 */
import { ClusterUnavailableError } from './errors.js';
import {
  processManager,
  type CommandWaitResult,
  type RunCommandOptions,
} from './executor.js';
import { K8sClient, type PodInfo } from './k8s.js';
import { heuristicAnalysis, type IncidentAnalysis } from './ai.js';

export interface IncidentEvent {
  timestamp: string;
  eventType: 'OOM_KILLED' | 'CRASH_LOOP' | 'POD_EVICTION' | 'TRACE_LATENCY_SPIKE' | 'CHAOS_FAULT';
  workload: string;
  namespace: string;
  description: string;
}

export interface PostmortemActionItem {
  id: string;
  title: string;
  owner: string;
  status: 'OPEN' | 'IN_PROGRESS' | 'COMPLETED';
}

export interface PostmortemReport {
  id: string;
  incidentTitle: string;
  severity: 'SEV-1' | 'SEV-2' | 'SEV-3';
  /** Null: no detection time was observed (draft with no telemetry). */
  detectedAt: string | null;
  /** Null: resolution is never observed — the cluster records no end to an incident. */
  resolvedAt: string | null;
  /** Null: duration cannot be measured without an observed resolution. */
  durationMinutes: number | null;
  affectedWorkloads: string[];
  /**
   * Null: no root cause could be derived (no telemetry attached).
   * Otherwise the ai.ts heuristic headline over real event text and
   * pod logs — labelled HEURISTIC in the markdown and on the page,
   * never an asserted fact — except for an eviction, where it quotes
   * the kubelet's recorded eviction reason (see the module docstring).
   */
  rootCause: string | null;
  timeline: IncidentEvent[];
  actionItems: PostmortemActionItem[];
  fullReportMarkdown: string;
}

/** Injectable seams (Batch C pattern). Defaults hit the real cluster. */
export interface PostmortemDeps {
  /** Cluster probe (default: new K8sClient().getTelemetry().isConnected). */
  probeCluster?: () => Promise<boolean>;
  /** List all pods (default: new K8sClient().getPods()). */
  listPods?: () => Promise<PodInfo[]>;
  /** Read a pod's logs (default: new K8sClient().getPodLogs(), tail 100). */
  getPodLogs?: (params: {
    namespace: string;
    name: string;
    tailLines?: number;
  }) => Promise<string>;
  /** Run kubectl (default: processManager.runCommandAndWait). Events fetch only. */
  runKubectl?: (args: string[], options: RunCommandOptions) => Promise<CommandWaitResult>;
  /** Heuristic root-cause analysis (default: ai.ts heuristicAnalysis). */
  analyzeIncident?: (
    podName: string,
    namespace: string,
    context: { logs: string; events: string; describe: string }
  ) => IncidentAnalysis;
}

function defaultProbeCluster(): Promise<boolean> {
  return new K8sClient().getTelemetry().then((t) => t.isConnected);
}

function defaultListPods(): Promise<PodInfo[]> {
  return new K8sClient().getPods();
}

function defaultGetPodLogs(params: {
  namespace: string;
  name: string;
  tailLines?: number;
}): Promise<string> {
  return new K8sClient().getPodLogs({ ...params, tailLines: params.tailLines ?? 100 });
}

function defaultRunKubectl(
  args: string[],
  options: RunCommandOptions
): Promise<CommandWaitResult> {
  return processManager.runCommandAndWait('kubectl', args, options);
}

async function requireCluster(deps: PostmortemDeps): Promise<void> {
  const probeCluster = deps.probeCluster ?? defaultProbeCluster;
  if (!(await probeCluster())) {
    throw new ClusterUnavailableError();
  }
}

/**
 * kubectl event reasons that map onto the IncidentEvent union. Any
 * other reason has no honest mapping: TRACE_LATENCY_SPIKE and
 * CHAOS_FAULT have no kubectl-events source, and Normal lifecycle
 * reasons (Started, Pulled, Created, ...) are not incidents.
 */
const EVENT_TYPE_BY_REASON: Record<string, IncidentEvent['eventType']> = {
  OOMKilled: 'OOM_KILLED',
  OOMKilling: 'OOM_KILLED',
  CrashLoopBackOff: 'CRASH_LOOP',
  BackOff: 'CRASH_LOOP',
  Evicted: 'POD_EVICTION',
};

/** Most incident groups the history listing surfaces, newest first. */
const MAX_HISTORICAL_INCIDENTS = 20;

interface ClusterEvent {
  /** ISO timestamp of the event's first occurrence. */
  timestamp: string;
  reason: string;
  message: string;
  podName: string;
  namespace: string;
  /** Times the API server recorded this event (recurrence, not a guess). */
  count: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function slug(value: string): string {
  return (
    value
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'incident'
  );
}

/**
 * The event's first occurrence is its detection time; fall back to the
 * last occurrence, then the object's creation timestamp. An event with
 * none of these parseable cannot be placed on a timeline and is
 * dropped by the caller.
 */
function eventTimestamp(item: Record<string, unknown>): string | null {
  const metadata = isRecord(item.metadata) ? item.metadata : undefined;
  const candidates = [item.firstTimestamp, item.lastTimestamp, metadata?.creationTimestamp];
  for (const candidate of candidates) {
    if (typeof candidate !== 'string') continue;
    const ms = Date.parse(candidate);
    if (Number.isFinite(ms)) return new Date(ms).toISOString();
  }
  return null;
}

/**
 * Parse `kubectl get events -o json` output into incident-grade
 * events. Only Warning events on Pods with a mappable reason survive;
 * everything else is dropped (see EVENT_TYPE_BY_REASON). Returns the
 * events newest-first. Throws on unparseable JSON — a failed read
 * must never silently become "no telemetry".
 */
export function parseClusterEvents(stdout: string): ClusterEvent[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout) as unknown;
  } catch {
    throw new Error('kubectl returned unparseable JSON for events');
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.items)) {
    throw new Error('kubectl returned unparseable JSON for events');
  }
  const events: ClusterEvent[] = [];
  for (const raw of parsed.items) {
    if (!isRecord(raw)) continue;
    if (raw.type !== 'Warning') continue;
    const reason = asString(raw.reason);
    if (!reason || !(reason in EVENT_TYPE_BY_REASON)) continue;
    const involved = isRecord(raw.involvedObject) ? raw.involvedObject : undefined;
    if (!involved || involved.kind !== 'Pod') continue;
    const podName = asString(involved.name);
    const namespace = asString(involved.namespace);
    if (!podName || !namespace) continue;
    const timestamp = eventTimestamp(raw);
    if (!timestamp) continue;
    const message = asString(raw.message) ?? '';
    const count = typeof raw.count === 'number' ? raw.count : 1;
    events.push({ timestamp, reason, message, podName, namespace, count });
  }
  events.sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp));
  return events;
}

/**
 * Fetch cluster events via the hardened executor. A non-zero kubectl
 * exit throws: a failed read must never silently become "no telemetry".
 */
async function fetchClusterEvents(
  runKubectl: NonNullable<PostmortemDeps['runKubectl']>
): Promise<ClusterEvent[]> {
  const res = await runKubectl(['get', 'events', '-A', '-o', 'json'], {
    cwd: process.cwd(),
    persist: false,
    timeoutMs: 15000,
  });
  if (res.code !== 0) {
    throw new Error(`Failed to read cluster events (kubectl exit code ${res.code})`);
  }
  return parseClusterEvents(res.stdout);
}

/**
 * Read a pod's current logs. K8sClient.getPodLogs reports a missing
 * pod / API failure as a sentinel string, not a throw — that is the
 * normal "pod is gone" path and maps to "no logs". A real throw
 * propagates (fail closed).
 */
async function readPodLogs(
  deps: PostmortemDeps,
  pod: { name: string; namespace: string }
): Promise<string> {
  const getPodLogs = deps.getPodLogs ?? defaultGetPodLogs;
  const text = await getPodLogs({ namespace: pod.namespace, name: pod.name, tailLines: 100 });
  if (
    text.startsWith('Kubernetes API not connected') ||
    text.startsWith('Failed to fetch logs')
  ) {
    return '';
  }
  return text;
}

/** A named workload matches its pod(s): exact pod name, or a workload prefix (`keycloak` -> `keycloak-0`). */
function workloadMatchesPod(workload: string, podName: string): boolean {
  return podName === workload || podName.startsWith(`${workload}-`);
}

function toIncidentEvent(event: ClusterEvent): IncidentEvent {
  const description =
    event.message.trim() !== ''
      ? event.message
      : event.reason;
  return {
    timestamp: event.timestamp,
    // Safe: parseClusterEvents only keeps reasons present in the map.
    eventType: EVENT_TYPE_BY_REASON[event.reason] as IncidentEvent['eventType'],
    workload: event.podName,
    namespace: event.namespace,
    description:
      event.count > 1 ? `${description} (observed ${event.count} times)` : description,
  };
}

function eventContextText(events: ClusterEvent[]): string {
  return events.map((e) => `${e.reason}: ${e.message}`).join('\n');
}

/**
 * Run the ai.ts heuristic over real evidence. Returns null when there
 * is no evidence at all — the heuristic must never run on empty
 * context and return its generic-crash fallback as a "root cause".
 * Pod describe is not collected in this slice: the heuristic matches
 * on event text and logs, which is what is passed here.
 */
function runHeuristic(
  deps: PostmortemDeps,
  podName: string,
  namespace: string,
  logs: string,
  events: ClusterEvent[]
): IncidentAnalysis | null {
  if (logs.trim() === '' && events.length === 0) return null;
  const analyze = deps.analyzeIncident ?? heuristicAnalysis;
  return analyze(podName, namespace, {
    logs,
    events: eventContextText(events),
    describe: '',
  });
}

type RootCauseNote = 'heuristic' | 'eviction' | 'none';

interface RootCauseResult {
  rootCause: string | null;
  note: RootCauseNote;
  explanation: string | null;
  suggestedFix: string | null;
}

/**
 * Derive the report's root cause. `events` is earliest-first. For an
 * eviction the kubelet's own recorded reason (the earliest event's
 * message) is quoted — the generic crash heuristic would mislabel an
 * eviction as a process crash. Otherwise the heuristic headline, or
 * null when there is no analysis.
 */
function rootCauseOf(
  reason: string | null,
  events: ClusterEvent[],
  analysis: IncidentAnalysis | null
): RootCauseResult {
  if (reason === 'Evicted') {
    const message = events[0]?.message.trim() ? events[0].message : reason;
    return {
      rootCause: `Pod evicted: ${message}`,
      note: 'eviction',
      explanation: null,
      suggestedFix: null,
    };
  }
  if (!analysis) {
    return { rootCause: null, note: 'none', explanation: null, suggestedFix: null };
  }
  return {
    rootCause: analysis.rootCause,
    note: 'heuristic',
    explanation: analysis.explanation,
    suggestedFix: analysis.suggestedFix,
  };
}

function actionItemsFor(id: string, suggestedFix: string | null): PostmortemActionItem[] {
  const items: PostmortemActionItem[] = [];
  if (suggestedFix) {
    items.push({ id: `${id}-1`, title: suggestedFix, owner: 'Unassigned', status: 'OPEN' });
  } else {
    items.push({
      id: `${id}-1`,
      title: 'Review the recorded event message and the pod/node resource state',
      owner: 'Unassigned',
      status: 'OPEN',
    });
  }
  items.push({
    id: `${id}-2`,
    title: 'Confirm resolution by re-checking pod status and cluster events',
    owner: 'Unassigned',
    status: 'OPEN',
  });
  return items;
}

function buildMarkdown(input: {
  id: string;
  incidentTitle: string;
  severity: string;
  severityNote: string | null;
  detectedAt: string | null;
  rootCause: string | null;
  rootCauseNote: RootCauseNote;
  explanation: string | null;
  suggestedFix: string | null;
  timeline: IncidentEvent[];
  actionItems: PostmortemActionItem[];
  draft: boolean;
  affectedWorkloads: string[];
}): string {
  const lines: string[] = [];
  lines.push(
    input.draft
      ? `# Blameless Post-Mortem (draft — no telemetry attached): ${input.incidentTitle}`
      : `# Blameless Incident Post-Mortem: ${input.incidentTitle}`
  );
  lines.push(
    `**ID:** ${input.id} | **Severity:** ${input.severity}${input.severityNote ? ` (${input.severityNote})` : ''} | **Detected:** ${input.detectedAt ?? 'Not observed'} | **Resolved:** Not observed | **Duration:** Not measurable`
  );
  lines.push('');
  lines.push(`**Affected workloads:** ${input.affectedWorkloads.join(', ')}`);
  lines.push('');
  if (input.draft) {
    lines.push('## 1. Status');
    lines.push(
      'No cluster events or pod logs were observed for the named workloads, so this report is a templated skeleton. No root cause is stated and no timeline is asserted. Attach telemetry (pod events, logs) and regenerate to derive a timeline and a heuristic root cause.'
    );
    lines.push('');
    lines.push('## 2. Action Items');
  } else {
    lines.push('## 1. Source');
    lines.push(
      'Timeline rebuilt from live cluster events (`kubectl get events -A -o json`) and pod logs. No timestamps, durations, or resolutions are asserted beyond what the cluster recorded.'
    );
    lines.push('');
    lines.push('## 2. Root Cause Analysis');
    if (input.rootCauseNote === 'heuristic') {
      lines.push(
        '*(Heuristic — derived from cluster events and pod logs by ai.ts pattern matching, not a confirmed diagnosis.)*'
      );
      lines.push('');
    } else if (input.rootCauseNote === 'eviction') {
      lines.push(
        "*(Quoted from the kubelet's recorded eviction reason in the cluster event — not an inferred diagnosis.)*"
      );
      lines.push('');
    }
    lines.push(input.rootCause ?? 'No root cause determined.');
    if (input.explanation) {
      lines.push('');
      lines.push(input.explanation);
    }
    if (input.suggestedFix) {
      lines.push('');
      lines.push(`Suggested fix: ${input.suggestedFix}`);
    }
    lines.push('');
    lines.push(
      `## 3. Timeline (${input.timeline.length} event${input.timeline.length === 1 ? '' : 's'})`
    );
    if (input.timeline.length === 0) {
      lines.push(
        'No mappable cluster events were observed; the timeline is empty. (Only Warning pod events with an OOMKilled, CrashLoopBackOff/BackOff, or Evicted reason are shown.)'
      );
    } else {
      for (const evt of input.timeline) {
        lines.push(
          `- ${evt.timestamp} [${evt.eventType}] ${evt.workload} (${evt.namespace}): ${evt.description}`
        );
      }
    }
    lines.push('');
    lines.push('## 4. Action Items');
  }
  for (const item of input.actionItems) {
    lines.push(`- [ ] ${item.title} (owner: ${item.owner})`);
  }
  lines.push('');
  return lines.join('\n');
}

/**
 * Historical incidents, derived live from cluster Warning events:
 * one report per (namespace, pod, reason) group, newest first, capped
 * at MAX_HISTORICAL_INCIDENTS. No incident events means an honest
 * empty list — never a seeded row.
 */
export async function listHistoricalPostmortems(
  deps: PostmortemDeps = {}
): Promise<PostmortemReport[]> {
  await requireCluster(deps);
  const runKubectl = deps.runKubectl ?? defaultRunKubectl;
  const events = await fetchClusterEvents(runKubectl);
  if (events.length === 0) return [];

  const groups = new Map<string, ClusterEvent[]>();
  for (const event of events) {
    const key = `${event.namespace}/${event.podName}/${event.reason}`;
    const group = groups.get(key) ?? [];
    group.push(event);
    groups.set(key, group);
  }
  const latestOf = (group: ClusterEvent[]): number =>
    Math.max(...group.map((e) => Date.parse(e.timestamp)));
  const ordered = [...groups.values()]
    .sort((a, b) => latestOf(b) - latestOf(a))
    .slice(0, MAX_HISTORICAL_INCIDENTS);

  const reports: PostmortemReport[] = [];
  for (const group of ordered) {
    const sorted = [...group].sort(
      (a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp)
    );
    const first = sorted[0];
    if (!first) continue;
    const podName = first.podName;
    const namespace = first.namespace;
    const reason = first.reason;
    const id = `pm-${Date.parse(first.timestamp)}-${slug(`${namespace}-${podName}-${reason.toLowerCase()}`)}`;
    const timeline = sorted.map(toIncidentEvent);
    // Current pod logs, when the pod still exists, feed the heuristic.
    // A deleted pod has no logs; readPodLogs maps that to ''.
    const logs = await readPodLogs(deps, { name: podName, namespace });
    const analysis = runHeuristic(deps, podName, namespace, logs, sorted);
    const cause = rootCauseOf(reason, sorted, analysis);
    const actionItems = actionItemsFor(id, cause.suggestedFix);
    reports.push({
      id,
      incidentTitle: `${reason} on ${podName}`,
      // Severity is not observable from events: every historical
      // incident is SEV-2 (needs attention), never an asserted
      // outage (SEV-1) or transient (SEV-3).
      severity: 'SEV-2',
      detectedAt: first.timestamp,
      resolvedAt: null,
      durationMinutes: null,
      affectedWorkloads: [podName],
      rootCause: cause.rootCause,
      timeline,
      actionItems,
      fullReportMarkdown: buildMarkdown({
        id,
        incidentTitle: `${reason} on ${podName}`,
        severity: 'SEV-2',
        severityNote:
          'severity is a heuristic mapping from the event reason — it is not observable from cluster events',
        detectedAt: first.timestamp,
        rootCause: cause.rootCause,
        rootCauseNote: cause.note,
        explanation: cause.explanation,
        suggestedFix: cause.suggestedFix,
        timeline,
        actionItems,
        draft: false,
        affectedWorkloads: [podName],
      }),
    });
  }
  return reports;
}

/**
 * Generate a postmortem for the named workloads from real cluster
 * evidence: Warning events involving those workloads plus their
 * current pod logs. With no evidence at all, returns only a templated
 * skeleton labelled "draft — no telemetry attached" — never a root
 * cause, never a timeline. The caller-supplied severity is the
 * operator's own assertion, not a measurement.
 */
export async function generatePostmortem(
  params: {
    incidentTitle: string;
    affectedWorkloads: string[];
    severity: 'SEV-1' | 'SEV-2' | 'SEV-3';
  },
  deps: PostmortemDeps = {}
): Promise<PostmortemReport> {
  await requireCluster(deps);
  const listPods = deps.listPods ?? defaultListPods;
  const runKubectl = deps.runKubectl ?? defaultRunKubectl;

  const pods = await listPods();
  const matchedPods = pods.filter((p) =>
    params.affectedWorkloads.some((w) => workloadMatchesPod(w, p.name))
  );
  const events = (await fetchClusterEvents(runKubectl)).filter((e) =>
    params.affectedWorkloads.some((w) => workloadMatchesPod(w, e.podName))
  );
  let logs = '';
  for (const pod of matchedPods) {
    const text = await readPodLogs(deps, pod);
    if (text) logs += `\n--- ${pod.namespace}/${pod.name} ---\n${text}`;
  }
  logs = logs.trim();

  const id = `pm-${Date.now()}`;
  const sortedEvents = [...events].sort(
    (a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp)
  );
  const timeline = sortedEvents.map(toIncidentEvent);

  if (timeline.length === 0 && logs === '') {
    const actionItems: PostmortemActionItem[] = [
      {
        id: `${id}-1`,
        title: `Collect pod events and logs for ${params.affectedWorkloads.join(', ')} (kubectl get events; kubectl logs)`,
        owner: 'Unassigned',
        status: 'OPEN',
      },
      {
        id: `${id}-2`,
        title: 'Confirm whether the incident is still occurring before writing a root cause',
        owner: 'Unassigned',
        status: 'OPEN',
      },
    ];
    return {
      id,
      incidentTitle: params.incidentTitle,
      severity: params.severity,
      detectedAt: null,
      resolvedAt: null,
      durationMinutes: null,
      affectedWorkloads: params.affectedWorkloads,
      rootCause: null,
      timeline: [],
      actionItems,
      fullReportMarkdown: buildMarkdown({
        id,
        incidentTitle: params.incidentTitle,
        severity: params.severity,
        severityNote: null,
        detectedAt: null,
        rootCause: null,
        rootCauseNote: 'none',
        explanation: null,
        suggestedFix: null,
        timeline: [],
        actionItems,
        draft: true,
        affectedWorkloads: params.affectedWorkloads,
      }),
    };
  }

  // Detection is the earliest observed event; with logs only there is
  // no detection time (log lines are not a detection).
  const firstEvent = timeline[0];
  const detectedAt = firstEvent ? firstEvent.timestamp : null;
  const firstMatchedPod = matchedPods[0];
  const primaryPod = firstEvent
    ? { name: firstEvent.workload, namespace: firstEvent.namespace }
    : firstMatchedPod
      ? { name: firstMatchedPod.name, namespace: firstMatchedPod.namespace }
      : null;
  const analysis = primaryPod
    ? runHeuristic(deps, primaryPod.name, primaryPod.namespace, logs, sortedEvents)
    : null;
  const primaryReason = timeline.length > 0 ? sortedEvents[0]?.reason ?? null : null;
  const cause = rootCauseOf(primaryReason, sortedEvents, analysis);
  const actionItems = actionItemsFor(id, cause.suggestedFix);
  return {
    id,
    incidentTitle: params.incidentTitle,
    severity: params.severity,
    detectedAt,
    resolvedAt: null,
    durationMinutes: null,
    affectedWorkloads: params.affectedWorkloads,
    rootCause: cause.rootCause,
    timeline,
    actionItems,
    fullReportMarkdown: buildMarkdown({
      id,
      incidentTitle: params.incidentTitle,
      severity: params.severity,
      severityNote: null,
      detectedAt,
      rootCause: cause.rootCause,
      rootCauseNote: cause.note,
      explanation: cause.explanation,
      suggestedFix: cause.suggestedFix,
      timeline,
      actionItems,
      draft: false,
      affectedWorkloads: params.affectedWorkloads,
    }),
  };
}
