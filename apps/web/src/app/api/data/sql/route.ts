import { NextResponse } from 'next/server';
import { readJsonBodyWithLimit } from '@/lib/request-body';
import { executePostgresQuery } from '@vow/orchestrator';
import { authorizeRequest } from '@/lib/authz';
import { apiError, routeError } from '@/lib/route-error';

export const dynamic = 'force-dynamic';

export async function POST(req: Request) {
  // F5: the data:query grant is scoped to the target namespace, which
  // comes from the body — so derive it from a clone (a malformed body
  // falls back to {}) and authorize before the handler's own body
  // parse. An unauthenticated caller with a malformed body gets
  // 401/403, never 400.
  const { namespace: authNamespace } = (await readJsonBodyWithLimit(req.clone(), 64 * 1024, { allowInvalidJson: true })).body as Record<string, any>;

  // Critical permission: arbitrary SQL against cluster databases.
  const denied = await authorizeRequest(req, 'data:query', {
    namespace: authNamespace,
  });
  if (denied) return denied;

  try {
    const body = await req.json();
    const { query, database, namespace } = body;

    if (!query || typeof query !== 'string') {
      return apiError(400, 'query string is required');
    }

    const result = await executePostgresQuery(query, { database, namespace });
    return NextResponse.json({ success: true, ...result });
  } catch (err) {
    return routeError(err, { route: 'POST /api/data/sql', status: 400, fallbackMessage: 'Database query execution failed' });
  }
}
