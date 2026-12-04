import { NextResponse } from 'next/server';
import {
  getDRScorecard,
  executeDisasterRecoveryDrill,
  ETCD_SCENARIO_REFUSAL,
  drDrillSchema,
} from '@vow/orchestrator';
import { authorizeRequest } from '@/lib/authz';
import { apiError, routeError } from '@/lib/route-error';

export const dynamic = 'force-dynamic';

export async function GET(req: Request) {
  const denied = await authorizeRequest(req, 'cluster:read');
  if (denied) return denied;

  try {
    const scorecard = await getDRScorecard();
    return NextResponse.json(scorecard);
  } catch (err) {
    return routeError(err, {
      route: 'GET /api/dr',
      fallbackMessage: 'Failed to fetch disaster recovery scorecard',
    });
  }
}

export async function POST(req: Request) {
  const denied = await authorizeRequest(req, 'cluster:manage');
  if (denied) return denied;

  try {
    const body = await req.json();
    // C7: unknown scenarios are rejected by schema (was a manual allow-list).
    const { scenario } = drDrillSchema.parse(body);

    // The etcd scenario is refused, never faked: it would require
    // src/k3s_etcd.sh against live etcd (Batch D2 stranding risk).
    // The orchestrator refuses it too; this is the user-facing 400.
    if (scenario === 'ETCD_SPLIT_BRAIN_EMULATION') {
      return apiError(400, ETCD_SCENARIO_REFUSAL, { route: 'POST /api/dr' });
    }

    const drillResult = await executeDisasterRecoveryDrill(scenario);
    return NextResponse.json({ success: true, drillResult });
  } catch (err) {
    return routeError(err, {
      route: 'POST /api/dr',
      fallbackMessage: 'Failed to execute disaster recovery drill',
    });
  }
}
