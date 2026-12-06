import { NextResponse } from 'next/server';
import { scanNetworkPolicies, scaffoldZeroTrustPolicy } from '@vow/orchestrator';
import { authorizeRequest } from '@/lib/authz';
import { apiError, routeError } from '@/lib/route-error';

export const dynamic = 'force-dynamic';

export async function GET(req: Request) {
  const denied = await authorizeRequest(req, 'network:manage');
  if (denied) return denied;

  try {
    const report = await scanNetworkPolicies();
    return NextResponse.json(report);
  } catch (err) {
    return routeError(err, {
      route: 'GET /api/network',
      fallbackMessage: 'Failed to scan network policies',
    });
  }
}

export async function POST(req: Request) {
  // F5: the network:manage grant is scoped to the target namespace and
  // app id, which come from the body — so derive them from a clone (a
  // malformed body falls back to {}, i.e. the default namespace) and
  // authorize before the handler's own body parse. An unauthenticated
  // caller with a malformed body gets 401/403, never 400.
  const {
    appId: authAppId,
    namespace: authNamespace = 'default',
  } = await req
    .clone()
    .json()
    .catch(() => ({}));
  const denied = await authorizeRequest(req, 'network:manage', {
    namespace: authNamespace,
    appId: authAppId,
  });
  if (denied) return denied;

  try {
    const body = await req.json();
    const { action, appId, namespace = 'default', allowedCallers = [] } = body;

    if (action === 'scaffold') {
      if (!appId) {
        return apiError(400, 'appId is required to scaffold network policy');
      }
      const manifest = scaffoldZeroTrustPolicy(appId, namespace, allowedCallers);
      return NextResponse.json({ success: true, manifest });
    }

    return apiError(400, `Unknown network action: ${action}`);
  } catch (err) {
    return routeError(err, {
      route: 'POST /api/network',
      fallbackMessage: 'Network action failed',
    });
  }
}
