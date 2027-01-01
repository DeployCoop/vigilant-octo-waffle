import { NextResponse } from 'next/server';
import { readJsonBodyWithLimit } from '@/lib/request-body';
import { createPairingSession, validatePairingToken } from '@vow/orchestrator';
import { authorizeRequest } from '@/lib/authz';
import { routeError } from '@/lib/route-error';

export const dynamic = 'force-dynamic';

export async function GET(req: Request) {
  // Creating a pairing session mints remote-access credentials, so it is
  // guarded by the critical remote:exec permission. (Validating a pairing
  // token via POST below is the redemption endpoint and stays open.)
  const denied = await authorizeRequest(req, 'remote:exec');
  if (denied) return denied;

  try {
    const url = new URL(req.url);
    const port = parseInt(url.port) || 3000;
    const session = createPairingSession(port);
    return NextResponse.json(session);
  } catch (err) {
    return routeError(err, { route: 'GET /api/remote', fallbackMessage: 'Failed to create remote pairing session' });
  }
}

export async function POST(req: Request) {
  // Pairing-token redemption: deliberately unauthenticated (the token
  // itself is the credential, minted by the guarded GET above). This is
  // the one handler on the coverage test's per-handler allowlist
  // (api/coverage.test.ts, M9) — do not add other open handlers here.
  try {
    const parsed = await readJsonBodyWithLimit(req, 4 * 1024, { allowInvalidJson: true });
    if (parsed.response) return parsed.response;
    const body = parsed.body as Record<string, any>;
    const { token } = body ?? {};

    if (typeof token !== 'string' || token.trim() === '') {
      return NextResponse.json({ valid: false });
    }

    const isValid = validatePairingToken(token);
    return NextResponse.json({ valid: isValid });
  } catch (err) {
    return routeError(err, { route: 'POST /api/remote', fallbackMessage: 'Pairing token validation failed' });
  }
}
