import { NextResponse } from 'next/server';
import {
  listHistoricalSnapshots,
  compareSnapshotWithLive,
  rewindToSnapshot,
  rewindActionSchema,
} from '@vow/orchestrator';
import { authorizeRequest } from '@/lib/authz';
import { apiError, routeError } from '@/lib/route-error';

export const dynamic = 'force-dynamic';

export async function GET(req: Request) {
  const denied = await authorizeRequest(req, 'cluster:read');
  if (denied) return denied;

  try {
    const snapshots = await listHistoricalSnapshots();
    return NextResponse.json({ snapshots });
  } catch (err) {
    return routeError(err, {
      route: 'GET /api/rewind',
      fallbackMessage: 'Failed to list cluster snapshots',
    });
  }
}

export async function POST(req: Request) {
  // F5: the permission depends on body.action (compare → cluster:read,
  // rewind → cluster:manage, anything else → argo:sync) — so derive it
  // from a clone (a malformed body falls back to {}, i.e. the argo:sync
  // gate) and authorize before the handler's own body parse. An
  // unauthenticated caller with a malformed body gets 401/403, never
  // 400.
  const { action: authAction } = await req
    .clone()
    .json()
    .catch(() => ({}));

  // BUG FIX (bug hunt B6): comparing a snapshot is a read, but
  // rewinding the cluster to one is a cluster-wide rollback, not a
  // sync — the old single argo:sync gate let any operator roll the
  // cluster back. Unknown actions keep the previous gate, then 400.
  const denied = await authorizeRequest(
    req,
    authAction === 'compare'
      ? 'cluster:read'
      : authAction === 'rewind'
        ? 'cluster:manage'
        : 'argo:sync'
  );
  if (denied) return denied;

  try {
    const body = await req.json();
    const { action } = body;

    // C7: snapshotId validated inside the branches, after the per-action
    // gate, preserving the B6 gate ordering. C8: unknown snapshots 404.
    if (action === 'compare') {
      const { snapshotId } = rewindActionSchema.parse(body);
      const result = await compareSnapshotWithLive(snapshotId);
      if (!result) return apiError(404, `Snapshot ${snapshotId} not found.`);
      return NextResponse.json({ success: true, comparison: result });
    } else if (action === 'rewind') {
      const { snapshotId } = rewindActionSchema.parse(body);
      const result = await rewindToSnapshot(snapshotId);
      // C8: null is an unknown snapshot (404). A non-null failure is
      // a sync that ran and failed — a 500, not a 404: the old code
      // mapped every success:false to 404, hiding real sync failures
      // as not-founds.
      if (!result) return apiError(404, `Snapshot ${snapshotId} not found.`);
      if (!result.success) return apiError(500, result.message);
      return NextResponse.json(result);
    } else {
      return apiError(400, `Unknown action: ${action}`);
    }
  } catch (err) {
    return routeError(err, {
      route: 'POST /api/rewind',
      fallbackMessage: 'Cluster rewind operation failed',
    });
  }
}
