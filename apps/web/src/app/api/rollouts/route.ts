import { NextResponse } from 'next/server';
import {
  listRollouts,
  setCanaryWeight,
  promoteRollout,
  abortRollout,
} from '@vow/orchestrator';
import { authorizeRequest } from '@/lib/authz';
import { apiError, routeError } from '@/lib/route-error';

export const dynamic = 'force-dynamic';

export async function GET(req: Request) {
  try {
    const { searchParams } = new URL(req.url);
    const namespace = searchParams.get('namespace') || undefined;

    const denied = await authorizeRequest(req, 'rollouts:manage', { namespace });
    if (denied) return denied;

    const rollouts = await listRollouts(namespace);
    return NextResponse.json({ rollouts });
  } catch (err) {
    return routeError(err, {
      route: 'GET /api/rollouts',
      fallbackMessage: 'Failed to list rollouts',
    });
  }
}

export async function POST(req: Request) {
  // F5: the rollouts:manage grant is scoped to the target namespace,
  // which comes from the body — so derive it from a clone (a malformed
  // body falls back to {}) and authorize before the handler's own body
  // parse. An unauthenticated caller with a malformed body gets
  // 401/403, never 400.
  const { namespace: authNamespace } = await req
    .clone()
    .json()
    .catch(() => ({}));
  const denied = await authorizeRequest(req, 'rollouts:manage', {
    namespace: authNamespace,
  });
  if (denied) return denied;

  try {
    const body = await req.json();
    const { action, name, namespace, weight, full } = body;

    if (!name || !namespace) {
      return apiError(400, 'name and namespace are required');
    }

    if (action === 'set_weight') {
      const res = await setCanaryWeight(name, namespace, Number(weight) || 0);
      return NextResponse.json(res);
    }

    if (action === 'promote') {
      const res = await promoteRollout(name, namespace, !!full);
      return NextResponse.json(res);
    }

    if (action === 'abort') {
      const res = await abortRollout(name, namespace);
      return NextResponse.json(res);
    }

    return apiError(400, `Unknown rollout action: ${action}`);
  } catch (err) {
    return routeError(err, {
      route: 'POST /api/rollouts',
      fallbackMessage: 'Rollout action failed',
    });
  }
}
