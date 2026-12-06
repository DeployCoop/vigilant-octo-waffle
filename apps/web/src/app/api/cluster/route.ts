import { NextResponse } from 'next/server';
import { getProjectRoot } from '@/lib/project';
import { ClusterOrchestrator, K8sClient } from '@vow/orchestrator';
import { authorizeRequest, withAuthz } from '@/lib/authz';
import { apiError, routeError } from '@/lib/route-error';

export async function GET(req: Request) {
  const denied = await authorizeRequest(req, 'cluster:read');
  if (denied) return denied;

  try {
    const root = getProjectRoot();
    const orchestrator = new ClusterOrchestrator(root);
    const status = orchestrator.getStatus();

    const k8s = new K8sClient();
    const telemetry = await k8s.getTelemetry();

    const effectivePlatform =
      telemetry.isConnected && telemetry.detectedPlatform !== 'unknown'
        ? telemetry.detectedPlatform
        : status.platform;

    const effectiveName =
      telemetry.isConnected && telemetry.detectedClusterName
        ? telemetry.detectedClusterName
        : status.name;

    return NextResponse.json({
      ...status,
      platform: effectivePlatform,
      name: effectiveName,
      isRunning: telemetry.isConnected,
      telemetry,
    });
  } catch (err) {
    return routeError(err, { route: 'GET /api/cluster' });
  }
}

// Critical permission: starting a cluster.
export const POST = withAuthz('cluster:manage', async (req: Request) => {
  try {
    const root = getProjectRoot();
    const body = await req.json().catch(() => ({}));
    const orchestrator = new ClusterOrchestrator(root);

    // Only the actions the dashboard sends are valid (Batch F4, S2-L2):
    // anything else used to fall through to `startCluster()`, so a typo
    // or an unknown action silently started the cluster instead of
    // failing. Unknown actions are rejected before any cluster work.
    let task;
    if (body.action === 'up') {
      task = orchestrator.runFullDeployment();
    } else if (body.action === 'start') {
      task = orchestrator.startCluster();
    } else {
      return apiError(400, `Unknown action: ${String(body.action ?? '')}. Allowed: up, start`, {
        reason: 'invalid_action',
      });
    }

    return NextResponse.json({
      success: true,
      taskId: task.id,
      command: `${task.command} ${task.args.join(' ')}`,
    });
  } catch (err) {
    return routeError(err, { route: 'POST /api/cluster' });
  }
});

// Critical permission: tearing a cluster down.
export const DELETE = withAuthz('cluster:manage', async () => {
  try {
    const root = getProjectRoot();
    const orchestrator = new ClusterOrchestrator(root);

    const k8s = new K8sClient();
    const telemetry = await k8s.getTelemetry();
    const activePlatform =
      telemetry.isConnected && telemetry.detectedPlatform !== 'unknown'
        ? telemetry.detectedPlatform
        : undefined;

    const task = orchestrator.stopCluster(activePlatform, telemetry.detectedClusterName || undefined);

    return NextResponse.json({
      success: true,
      taskId: task.id,
      command: `${task.command} ${task.args.join(' ')}`,
    });
  } catch (err) {
    return routeError(err, { route: 'DELETE /api/cluster' });
  }
});
