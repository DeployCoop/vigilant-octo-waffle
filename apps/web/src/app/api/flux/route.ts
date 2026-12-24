import { NextResponse } from 'next/server';
import { getProjectRoot } from '@/lib/project';
import { loadProjectConfig, saveEnvFile, K8sClient, FluxManager, processManager } from '@vow/orchestrator';
import { authorizeRequest } from '@/lib/authz';
import { apiError, routeError } from '@/lib/route-error';

export const dynamic = 'force-dynamic';

export async function GET(req: Request) {
  const denied = await authorizeRequest(req, 'apps:read');
  if (denied) return denied;

  try {
    const root = getProjectRoot();
    const config = loadProjectConfig(root);
    const fluxNs = config.cluster.fluxNamespace || 'flux-system';

    const k8s = new K8sClient();
    const pods = await k8s.getPods(fluxNs);

    const controllers = [
      'source-controller',
      'helm-controller',
      'kustomize-controller',
      'notification-controller',
    ].map((ctrlName) => {
      const matchingPod = pods.find((p) => p.name.includes(ctrlName));
      return {
        name: ctrlName,
        podName: matchingPod?.name || null,
        status: matchingPod?.status || 'Not Found',
        ready: matchingPod?.ready || '0/1',
        restarts: matchingPod?.restarts || 0,
      };
    });

    const isHealthy = controllers.length > 0 && controllers.every((c) => c.status === 'Running');

    return NextResponse.json({
      cdRunner: config.cluster.cdRunner,
      fluxNamespace: fluxNs,
      isHealthy,
      controllers,
      totalControllers: controllers.length,
      activeControllers: controllers.filter((c) => c.status === 'Running').length,
    });
  } catch (err) {
    return routeError(err, { route: 'GET /api/flux' });
  }
}

export async function POST(req: Request) {
  // F5: both the permission and its namespace target come from the
  // body — so derive them from a clone (a malformed body falls back to
  // {}, i.e. the default flux:sync gate) and authorize before the
  // handler's own body parse. An unauthenticated caller with a
  // malformed body gets 401/403, never 400.
  const authBody = await req
    .clone()
    .json()
    .catch(() => ({}));
  const { action: authAction, namespace: authNamespace } = authBody;

  // set-runner rewrites project config; bootstrap installs Flux itself and
  // carries its own grant (Plan II §4.3); the rest are Flux sync actions.
  const permission =
    authAction === 'set-runner'
      ? 'config:update'
      : authAction === 'bootstrap'
        ? 'flux:bootstrap'
        : 'flux:sync';
  const denied = await authorizeRequest(req, permission, {
    namespace: authNamespace,
  });
  if (denied) return denied;

  try {
    const root = getProjectRoot();
    const config = loadProjectConfig(root);
    const body = await req.json().catch(() => ({}));
    const { action, name, namespace, cdRunner } = body;

    if (action === 'set-runner' && cdRunner) {
      if (!['argocd', 'flux', 'both'].includes(cdRunner)) {
        return apiError(400, 'Invalid cdRunner value. Allowed: argocd, flux, both');
      }
      saveEnvFile(root, { ...config.raw, THIS_CD_RUNNER: cdRunner });
      return NextResponse.json({
        success: true,
        cdRunner,
        message: `GitOps CD Runner updated to: ${cdRunner}`,
      });
    }

    if (action === 'bootstrap') {
      const fluxManager = new FluxManager(root);
      const task = fluxManager.bootstrapFlux();
      return NextResponse.json({
        success: true,
        taskId: task.id,
        action: 'bootstrap',
        message: 'FluxCD bootstrap initiated via src/flux.sh',
      });
    }

    const targetNs = namespace || config.cluster.namespace || 'default';
    const now = String(Date.now());

    if (action === 'reconcile-all') {
      const task = processManager.runCommand(
        'kubectl',
        ['annotate', '--all', 'helmrelease', '-n', targetNs, `reconcile.fluxcd.io/requestedAt=${now}`, '--overwrite'],
        { cwd: root, cwdRoot: root, cwdRoot: root, env: config.raw }
      );
      return NextResponse.json({
        success: true,
        taskId: task.id,
        action: 'reconcile-all',
        message: 'Reconciliation initiated across all Flux resources',
      });
    }

    if (action === 'reconcile' && name) {
      const task = processManager.runCommand(
        'kubectl',
        ['annotate', '--overwrite', 'helmrelease', name, '-n', targetNs, `reconcile.fluxcd.io/requestedAt=${now}`],
        { cwd: root, cwdRoot: root, cwdRoot: root, env: config.raw }
      );
      return NextResponse.json({ success: true, taskId: task.id, app: name });
    }

    return apiError(400, 'Invalid action. Allowed: bootstrap, set-runner, reconcile, reconcile-all');
  } catch (err) {
    return routeError(err, { route: 'POST /api/flux' });
  }
}
