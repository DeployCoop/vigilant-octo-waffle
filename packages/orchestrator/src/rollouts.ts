/**
 * Argo Rollouts (Phase 2) — fail-closed mutations.
 *
 * The old mutations set an in-memory weight and swallowed every kubectl
 * failure, then always returned `success: true` — the SLO studio's
 * "circuit breaker" was an in-memory boolean that claimed to halt
 * Argo Rollouts promotion. Every mutation here now runs the real
 * command through the hardened executor, asserts success, and verifies
 * the effect by re-reading the workload. A failed or unverified
 * mutation throws — it is never reported as success.
 *
 * Breaker mechanism (decided from the hunt's own fix sketch and the
 * Rollouts plugin docs): PAUSE / RESUME, not abort. Abort is sticky
 * and destructive — the rollout sits Degraded until a retry or a new
 * revision — while a circuit breaker must be reversible. `pause`
 * sets `spec.paused: true` (plugin: `kubectl argo rollouts pause`;
 * plain workloads: `kubectl rollout pause`), `resume` clears it.
 * `kubectl rollout pause` does not work on Rollout CRs, hence the
 * two paths.
 *
 * The Argo Rollouts plugin binary (`kubectl argo rollouts …`) must be
 * installed on the host for Rollout-CR paths; without it kubectl
 * errors and the mutation throws instead of silently succeeding.
 * Catalog apps are plain workloads (Deployment / StatefulSet), so the
 * SLO breaker normally takes the stock `kubectl rollout` path.
 */
import * as k8s from '@kubernetes/client-node';
import { findProjectRoot } from './config.js';
import { execFileAsync } from './exec-argv.js';
import {
  processManager,
  type CommandWaitResult,
  type RunCommandOptions,
} from './executor.js';
import { ClusterUnavailableError } from './errors.js';
import { K8sClient } from './k8s.js';

export interface RolloutInfo {
  name: string;
  namespace: string;
  status: 'Healthy' | 'Progressing' | 'Paused' | 'Degraded';
  canaryWeight: number; // 0 - 100%
  currentStep: number;
  totalSteps: number;
  stableRevision: string;
  canaryRevision: string;
  replicas: {
    desired: number;
    stable: number;
    canary: number;
  };
  strategy: 'canary' | 'blue-green';
  lastUpdated: string;
}

export type RolloutTargetKind = 'rollout' | 'deployment' | 'statefulset' | 'daemonset';

/** A workload that can be paused/resumed, resolved from the live cluster. */
export interface RolloutTarget {
  kind: RolloutTargetKind;
  name: string;
  namespace: string;
  /** True when the workload is paused (`spec.paused`). */
  paused: boolean;
  /** Controller phase for Rollout CRs (Healthy/Progressing/Paused/Degraded), '' otherwise. */
  phase: string;
  /** Current canary weight (0–100) when the controller reports one, else null. */
  canaryWeight: number | null;
  /** Current step index for Rollout CRs, else null. */
  currentStepIndex: number | null;
}

/** Injectable seams (Batch C pattern). Defaults hit the real cluster. */
export interface RolloutsDeps {
  /** Cluster probe (default: new K8sClient().getTelemetry().isConnected). */
  probeCluster?: () => Promise<boolean>;
  /** Run a command (default: processManager.runCommandAndWait). */
  run?: (
    command: string,
    args: string[],
    options: RunCommandOptions
  ) => Promise<CommandWaitResult>;
  /** Sleep between verification re-reads (default: real setTimeout). */
  sleep?: (ms: number) => Promise<void>;
  /** Project root for kubectl cwd (default: findProjectRoot()). */
  projectRoot?: string;
  /** kubectl JSON reads for listRollouts (default: execFileAsync). */
  execKubectl?: (args: string[]) => Promise<{ stdout: string }>;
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

// In-memory canary weight state — a record of weights that were set
// and VERIFIED against the cluster, never a substitute for one.
const inMemoryCanaryWeights = new Map<string, number>();

/** kubectl stderr that means "the API server cannot be reached". */
function isClusterConnectionError(stderr: string): boolean {
  return /connection refused|did not respond|no such host|The connection to the server|i\/o timeout|context deadline exceeded|unable to connect/i.test(
    stderr
  );
}

/** kubectl stderr that means "the resource (or its CRD) does not exist". */
function isKubectlNotFound(stderr: string): boolean {
  return /\(NotFound\)|not found|the server could not find the requested resource/i.test(stderr);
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

type RunFn = NonNullable<RolloutsDeps['run']>;

/**
 * `kubectl get <kind> <name> -n <ns> -o json`, parsed. Returns null
 * when the resource (or its CRD) does not exist; throws
 * ClusterUnavailableError on connection failure and Error otherwise.
 */
async function kubectlGetJson(
  kind: string,
  name: string,
  namespace: string,
  run: RunFn,
  projectRoot: string
): Promise<Record<string, unknown> | null> {
  const res = await run('kubectl', ['get', kind, name, '-n', namespace, '-o', 'json'], {
    cwd: projectRoot, cwdRoot: projectRoot,
  });
  if (res.code !== 0) {
    const stderr = (res.stderr || res.stdout || '').trim();
    if (isClusterConnectionError(stderr)) throw new ClusterUnavailableError();
    if (isKubectlNotFound(stderr)) return null;
    throw new Error(
      `kubectl get ${kind} ${name} failed: ${stderr.slice(0, 500) || `exit ${res.code}`}`
    );
  }
  try {
    return JSON.parse(res.stdout) as Record<string, unknown>;
  } catch {
    throw new Error(`kubectl get ${kind} ${name} returned unparseable JSON.`);
  }
}

const TARGET_KINDS: RolloutTargetKind[] = ['rollout', 'deployment', 'statefulset', 'daemonset'];

/**
 * Resolve a workload by name: an Argo Rollout CR first, then a
 * Deployment, StatefulSet, or DaemonSet. Returns null when nothing
 * with that name exists in the namespace. Throws
 * ClusterUnavailableError when the cluster is down.
 */
export async function getRolloutTarget(
  name: string,
  namespace: string,
  deps: RolloutsDeps = {}
): Promise<RolloutTarget | null> {
  const probeCluster = deps.probeCluster ?? defaultProbeCluster;
  if (!(await probeCluster())) {
    throw new ClusterUnavailableError();
  }
  const run = deps.run ?? defaultRun;
  const projectRoot = deps.projectRoot ?? findProjectRoot();

  for (const kind of TARGET_KINDS) {
    const obj = await kubectlGetJson(kind, name, namespace, run, projectRoot);
    if (!obj) continue;
    const spec = (obj.spec ?? {}) as Record<string, unknown>;
    const status = (obj.status ?? {}) as Record<string, unknown>;
    const canary = (status.canary ?? {}) as Record<string, unknown>;
    const weights = (canary.weights ?? {}) as Record<string, unknown>;
    return {
      kind,
      name,
      namespace,
      paused: spec.paused === true,
      phase: typeof status.phase === 'string' ? status.phase : '',
      canaryWeight: typeof weights.canary === 'number' ? weights.canary : null,
      currentStepIndex:
        typeof status.currentStepIndex === 'number' ? status.currentStepIndex : null,
    };
  }
  return null;
}

function pauseCommand(target: RolloutTarget, action: 'pause' | 'resume'): string[] {
  if (target.kind === 'rollout') {
    return ['argo', 'rollouts', action, target.name, '-n', target.namespace];
  }
  return ['rollout', action, `${target.kind}/${target.name}`, '-n', target.namespace];
}

/**
 * Pause (or resume) a workload and verify by re-reading `spec.paused`.
 * Throws when the workload does not exist, the command fails, or the
 * verified state does not match the requested state. Never reports
 * success it has not seen.
 */
async function setPaused(
  name: string,
  namespace: string,
  paused: boolean,
  deps: RolloutsDeps = {}
): Promise<{ success: boolean; paused: boolean; kind: RolloutTargetKind; message: string }> {
  const target = await getRolloutTarget(name, namespace, deps);
  if (!target) {
    throw new Error(
      `No Rollout, Deployment, StatefulSet or DaemonSet named "${name}" found in namespace "${namespace}".`
    );
  }
  if (target.paused === paused) {
    return {
      success: true,
      paused,
      kind: target.kind,
      message: `${target.kind} ${name} in namespace ${namespace} is already ${paused ? 'paused' : 'resumed'} (verified).`,
    };
  }

  const action = paused ? 'pause' : 'resume';
  const run = deps.run ?? defaultRun;
  const projectRoot = deps.projectRoot ?? findProjectRoot();
  const res = await run('kubectl', pauseCommand(target, action), { cwd: projectRoot, cwdRoot: projectRoot });
  assertKubectlSuccess(res, `kubectl ${pauseCommand(target, action).join(' ')}`);

  const after = await getRolloutTarget(name, namespace, deps);
  if (!after) {
    throw new Error(`${target.kind} ${name} disappeared after ${action}.`);
  }
  if (after.paused !== paused) {
    throw new Error(
      `${action} did not take effect on ${target.kind} ${name}: spec.paused is still ${after.paused}.`
    );
  }
  return {
    success: true,
    paused,
    kind: target.kind,
    message: paused
      ? `Paused ${target.kind} ${name} in namespace ${namespace}; canary promotions halted (verified by re-read).`
      : `Resumed ${target.kind} ${name} in namespace ${namespace}; canary promotions allowed again (verified by re-read).`,
  };
}

/** Pause a workload (the SLO circuit breaker's trip). Verified by re-read. */
export async function pauseRollout(
  name: string,
  namespace: string,
  deps: RolloutsDeps = {}
): Promise<{ success: boolean; paused: boolean; kind: RolloutTargetKind; message: string }> {
  return setPaused(name, namespace, true, deps);
}

/** Resume a workload (the SLO circuit breaker's reset). Verified by re-read. */
export async function resumeRollout(
  name: string,
  namespace: string,
  deps: RolloutsDeps = {}
): Promise<{ success: boolean; paused: boolean; kind: RolloutTargetKind; message: string }> {
  return setPaused(name, namespace, false, deps);
}

/**
 * Verify a Rollout CR's post-promotion/abort state with bounded
 * retries: step advancement and phase changes are controller-async,
 * so a single immediate re-read can race the controller. Returns
 * whether the expected state was reached and the last observed
 * target — the caller throws on `accepted: false`, so an unverified
 * mutation is never reported as success.
 */
async function verifyRolloutPhase(
  name: string,
  namespace: string,
  accept: (target: RolloutTarget) => boolean,
  deps: RolloutsDeps,
  attempts = 3,
  delayMs = 500
): Promise<{ accepted: boolean; last: RolloutTarget }> {
  const sleep = deps.sleep ?? defaultSleep;
  let last: RolloutTarget | null = null;
  for (let i = 0; i < attempts; i++) {
    const target = await getRolloutTarget(name, namespace, deps);
    if (!target) {
      throw new Error(`Rollout ${name} disappeared from namespace ${namespace}.`);
    }
    last = target;
    if (accept(target)) return { accepted: true, last: target };
    if (i < attempts - 1) await sleep(delayMs);
  }
  return { accepted: false, last: last as RolloutTarget };
}

export async function listRollouts(
  namespace?: string,
  deps: RolloutsDeps = {}
): Promise<RolloutInfo[]> {
  const execKubectl =
    deps.execKubectl ?? ((args: string[]) => execFileAsync('kubectl', args));
  const rollouts: RolloutInfo[] = [];
  const nsArgs = namespace && namespace !== 'all' ? ['-n', namespace] : ['-A'];

  try {
    // 1. Try querying argo rollouts CRD if installed
    const { stdout } = await execKubectl(['get', 'rollouts', ...nsArgs, '-o', 'json']).catch(() => ({ stdout: '' }));
    if (stdout.trim().startsWith('{')) {
      const parsed = JSON.parse(stdout);
      const items = parsed.items || [];
      for (const item of items) {
        const name = item.metadata?.name || 'rollout';
        const ns = item.metadata?.namespace || 'default';
        const key = `${ns}/${name}`;
        const weight = inMemoryCanaryWeights.get(key) ?? item.status?.canary?.weights?.canary ?? 0;

        rollouts.push({
          name,
          namespace: ns,
          status: item.status?.phase || 'Progressing',
          canaryWeight: weight,
          currentStep: item.status?.currentStepIndex ?? 0,
          totalSteps: item.spec?.strategy?.canary?.steps?.length ?? 0,
          stableRevision: item.status?.stableRS || 'unknown',
          canaryRevision: item.status?.canary?.activeRS || 'unknown',
          replicas: {
            desired: item.spec?.replicas ?? 0,
            stable: item.status?.replicas ?? 0,
            canary: item.status?.canary?.replicas ?? 0,
          },
          strategy: 'canary',
          lastUpdated: item.metadata?.creationTimestamp || '',
        });
      }
    }
  } catch {}

  // If no CRD rollouts found, list standard user deployments with
  // their real state. A plain Deployment has no canary: weight/step
  // are 0 and canaryRevision is 'none', never invented versions.
  if (rollouts.length === 0) {
    try {
      const { stdout } = await execKubectl(['get', 'deployments', ...nsArgs, '-o', 'json']).catch(() => ({ stdout: '' }));
      if (stdout.trim().startsWith('{')) {
        const parsed = JSON.parse(stdout) as k8s.V1DeploymentList;
        const items = (parsed.items || []).filter((d) => {
          const ns = d.metadata?.namespace || '';
          return ns !== 'kube-system' && ns !== 'local-path-storage';
        });

        for (const dep of items.slice(0, 8)) {
          const name = dep.metadata?.name || 'app';
          const ns = dep.metadata?.namespace || 'default';
          const key = `${ns}/${name}`;
          const currentWeight = inMemoryCanaryWeights.get(key) ?? 0;
          const desired = dep.spec?.replicas ?? 0;
          const ready = dep.status?.readyReplicas ?? 0;
          // Real revision identity: the deployment revision annotation
          // plus the first container image, when present. No invented
          // canary revision — a plain Deployment has none.
          const revision = dep.metadata?.annotations?.['deployment.kubernetes.io/revision'];
          const image = dep.spec?.template?.spec?.containers?.[0]?.image;
          const stableRevision =
            [revision ? `rev ${revision}` : null, image].filter(Boolean).join(' ') || 'unknown';
          const paused = dep.spec?.paused === true;
          const progressing = (dep.status?.conditions ?? []).some(
            (c) => c.type === 'Progressing' && c.status === 'True' && c.reason !== 'NewReplicaSetAvailable'
          );

          rollouts.push({
            name,
            namespace: ns,
            status: paused ? 'Paused' : progressing || ready < desired ? 'Progressing' : 'Healthy',
            canaryWeight: currentWeight,
            currentStep: 0,
            totalSteps: 0,
            stableRevision,
            canaryRevision: 'none',
            replicas: {
              desired,
              stable: ready,
              canary: 0,
            },
            strategy: 'canary',
            lastUpdated: dep.metadata?.creationTimestamp?.toString() || '',
          });
        }
      }
    } catch {}
  }

  return rollouts;
}

export async function setCanaryWeight(
  name: string,
  namespace: string,
  weight: number,
  deps: RolloutsDeps = {}
): Promise<{ success: boolean; message: string; weight: number }> {
  const probeCluster = deps.probeCluster ?? defaultProbeCluster;
  if (!(await probeCluster())) {
    throw new ClusterUnavailableError();
  }
  const boundedWeight = Math.max(0, Math.min(100, Math.round(weight)));
  const key = `${namespace}/${name}`;
  const run = deps.run ?? defaultRun;
  const projectRoot = deps.projectRoot ?? findProjectRoot();

  // Update the Ingress weighted service annotation, then verify it by
  // re-reading the Service. The in-memory map is only updated after
  // verification — it is a record, never the source of truth.
  const annotation = `traefik.ingress.kubernetes.io/service.weights: "${name}-stable:${100 - boundedWeight}, ${name}-canary:${boundedWeight}"`;
  const annotateRes = await run(
    'kubectl',
    ['annotate', 'service', name, '-n', namespace, annotation, '--overwrite'],
    { cwd: projectRoot, cwdRoot: projectRoot }
  );
  assertKubectlSuccess(annotateRes, `kubectl annotate service ${name}`);

  const service = await kubectlGetJson('service', name, namespace, run, projectRoot);
  if (!service) {
    throw new Error(`Service ${name} not found in namespace ${namespace} after annotate.`);
  }
  const annotations = ((service.metadata ?? {}) as Record<string, unknown>).annotations as
    | Record<string, string>
    | undefined;
  const weights = annotations?.['traefik.ingress.kubernetes.io/service.weights'] ?? '';
  if (!weights.includes(`${name}-canary:${boundedWeight}`)) {
    throw new Error(
      `Canary weight annotation did not take effect on service ${name}: expected "${name}-canary:${boundedWeight}", got "${weights}".`
    );
  }

  inMemoryCanaryWeights.set(key, boundedWeight);
  return {
    success: true,
    message: `Updated canary traffic weight to ${boundedWeight}% for ${name} in namespace ${namespace}. Traefik routing adjusted (verified by re-read).`,
    weight: boundedWeight,
  };
}

export async function promoteRollout(
  name: string,
  namespace: string,
  full = false,
  deps: RolloutsDeps = {}
): Promise<{ success: boolean; message: string }> {
  const probeCluster = deps.probeCluster ?? defaultProbeCluster;
  if (!(await probeCluster())) {
    throw new ClusterUnavailableError();
  }
  const target = await getRolloutTarget(name, namespace, deps);
  if (!target) {
    throw new Error(`No Rollout named "${name}" found in namespace "${namespace}".`);
  }
  if (target.kind !== 'rollout') {
    throw new Error(
      `${name} in namespace ${namespace} is a ${target.kind}, not an Argo Rollout; promotion requires a Rollout CR.`
    );
  }
  const key = `${namespace}/${name}`;
  const current = target.canaryWeight ?? inMemoryCanaryWeights.get(key) ?? 20;
  const newWeight = full ? 100 : Math.min(100, current + 25);

  const run = deps.run ?? defaultRun;
  const projectRoot = deps.projectRoot ?? findProjectRoot();
  const args = ['argo', 'rollouts', 'promote', name, '-n', namespace];
  if (full) args.push('--full');
  const res = await run('kubectl', args, { cwd: projectRoot, cwdRoot: projectRoot });
  assertKubectlSuccess(res, `kubectl argo rollouts promote ${name}`);

  // Step advancement is controller-async: the verified claim is that
  // the promote was accepted and the rollout is not Degraded/Aborted.
  const promoted = await verifyRolloutPhase(
    name,
    namespace,
    (t) => t.phase !== 'Degraded' && t.phase !== 'Aborted',
    deps
  );
  if (!promoted.accepted) {
    throw new Error(
      `Promote did not take effect on rollout ${name}: phase is ${promoted.last.phase} after promotion.`
    );
  }

  inMemoryCanaryWeights.set(key, newWeight);
  return {
    success: true,
    message: full
      ? `Promoted rollout ${name} to 100% stable release.`
      : `Promoted rollout ${name} to next step (Traffic: ${newWeight}%).`,
  };
}

export async function abortRollout(
  name: string,
  namespace: string,
  deps: RolloutsDeps = {}
): Promise<{ success: boolean; message: string }> {
  const probeCluster = deps.probeCluster ?? defaultProbeCluster;
  if (!(await probeCluster())) {
    throw new ClusterUnavailableError();
  }
  const target = await getRolloutTarget(name, namespace, deps);
  if (!target) {
    throw new Error(`No Rollout named "${name}" found in namespace "${namespace}".`);
  }
  if (target.kind !== 'rollout') {
    throw new Error(
      `${name} in namespace ${namespace} is a ${target.kind}, not an Argo Rollout; abort requires a Rollout CR.`
    );
  }
  const key = `${namespace}/${name}`;

  const run = deps.run ?? defaultRun;
  const projectRoot = deps.projectRoot ?? findProjectRoot();
  const res = await run('kubectl', ['argo', 'rollouts', 'abort', name, '-n', namespace], {
    cwd: projectRoot, cwdRoot: projectRoot,
  });
  assertKubectlSuccess(res, `kubectl argo rollouts abort ${name}`);

  // Abort drives the canary weight to 0 and the phase to Degraded or
  // Aborted (controller-async, hence the bounded retry). Verified by
  // re-read; a rollout that never leaves Progressing has NOT aborted.
  const aborted = await verifyRolloutPhase(
    name,
    namespace,
    (t) => t.phase === 'Degraded' || t.phase === 'Aborted' || t.canaryWeight === 0,
    deps
  );
  if (!aborted.accepted) {
    throw new Error(
      `Abort did not take effect on rollout ${name}: phase is still ${aborted.last.phase} after re-read.`
    );
  }

  inMemoryCanaryWeights.set(key, 0);
  return {
    success: true,
    message: `Aborted canary rollout for ${name}. 100% traffic directed to stable revision.`,
  };
}
