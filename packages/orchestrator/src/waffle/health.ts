/**
 * Waffle step health verification (Plan III §7.3 split of
 * waffle/runner.ts). Behavior-preserving file motion only — WaffleRunner
 * delegates to this function with the per-step log.
 */
import { processManager, assertCommandSuccess } from '../executor.js';
import { getWaffleExecutionEnv, type WaffleLogFn } from './shared.js';
import { type WaffleStep } from './schema.js';

/**
 * Verifies health of deployed resources.
 *
 * Q8: kubectl runs through the task executor (validator + task log)
 * instead of execFileAsync, which bypassed both. `cwd` is the
 * pipeline base directory when the runner knows it (task-store
 * auto-attach); it defaults to the process cwd for direct callers.
 */
export async function verifyStepHealth(
  step: WaffleStep,
  namespace: string,
  log: WaffleLogFn,
  cwd: string = process.cwd()
): Promise<void> {
  const health = step.healthCheck;
  if (!health) {
    // Default health check: wait for pods in namespace with app label
    const rollout = await processManager.runCommandAndWait(
      'kubectl',
      ['rollout', 'status', `deployment/${step.releaseName || step.id}`, '-n', namespace, '--timeout=60s'],
      { cwd, cwdRoot: cwd, env: getWaffleExecutionEnv() }
    );
    if (rollout.code === 0) {
      log('Deployment rollout status confirmed ready.');
    } else if (/notfound|not found/i.test(rollout.stderr)) {
      // D5: only a genuinely absent deployment (chart with no single
      // deployment of this name) is tolerable. Any other failure —
      // unready rollout, RBAC, unreachable API — fails the step.
      log(
        `Notice: no deployment/${step.releaseName || step.id} in namespace "${namespace}" to verify (chart may name its workloads differently).`
      );
    } else {
      throw new Error(
        `Rollout health check failed for deployment/${step.releaseName || step.id} in namespace "${namespace}": ${rollout.stderr.trim() || `exit code ${rollout.code}`}`
      );
    }
    return;
  }

  if (health.type === 'storageClass' && health.name) {
    log(`Checking StorageClass: "${health.name}"...`);
    const sc = await processManager.runCommandAndWait(
      'kubectl',
      ['get', 'sc', health.name],
      { cwd, cwdRoot: cwd, env: getWaffleExecutionEnv() }
    );
    assertCommandSuccess(sc, `kubectl get sc ${health.name}`);
    log(`StorageClass "${health.name}" is verified.`);
  } else if (health.type === 'podReady') {
    const releaseName = step.releaseName || step.id;
    log(`Waiting for pods associated with release "${releaseName}"...`);
    const wait = await processManager.runCommandAndWait(
      'kubectl',
      ['wait', '--for=condition=ready', 'pod', '-l', `app.kubernetes.io/instance=${releaseName}`, '-n', namespace, `--timeout=${health.timeout || '2m'}`],
      { cwd, cwdRoot: cwd, env: getWaffleExecutionEnv() }
    );
    // D5 fail-closed: an explicit podReady health check that times
    // out (or matches no pods) fails the step.
    assertCommandSuccess(wait, `kubectl wait podReady (${releaseName})`);
    log('Pod readiness verified.');
  }
}
