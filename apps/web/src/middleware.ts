import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';

/**
 * Security Middleware for Vigilant Octo Waffle Control Plane
 *
 * 1. Restricts mutating requests (POST, PUT, DELETE, PATCH) on /api/* routes
 * 2. Enforces CSRF validation: Sec-Fetch-Site must not be cross-site or
 *    same-site, and an Origin header, when present, must match the Host
 *    exactly (host and port). A localhost origin is accepted only when the
 *    Host is also localhost-family on the same port (dev convenience).
 * 3. Enforces optional token authentication if VOW_API_TOKEN is defined
 *    (constant-time comparison)
 * 4. Defers /api/argo/webhook to its own service token when VOW_WEBHOOK_TOKEN is defined
 *
 * NOTE (bug hunt B9): the authorization layer's "local board"
 * (loopback) concept is derived from the client-controlled Host header
 * (see isLocalBoardRequest), NOT from the socket peer address — the App
 * Router cannot see the peer. Host-derived loopback is therefore not a
 * network control: it only means anything because the deployment binds
 * port 3000 to 127.0.0.1 (see docker-compose.yaml and the README
 * localhost-only warning). If the port is ever reachable beyond
 * loopback, Host-based loopback detection must be treated as
 * untrusted, and bootstrap additionally requires VOW_API_TOKEN when one
 * is configured (see api/authz/init/route.ts).
 */
const LOCALHOST_HOSTNAMES = ['localhost', '127.0.0.1', '::1', '[::1]'];

/**
 * Constant-time string comparison (L1). Middleware runs in the Edge
 * runtime, where node:crypto's timingSafeEqual is unavailable, so this
 * compares every character without early exit and folds the length
 * difference into the result. (JS engines do not guarantee true
 * constant time, but this removes the obvious early-exit oracle of
 * `!==`, matching the intent of webhook-auth's timingSafeEqual.)
 */
function constantTimeEqual(a: string, b: string): boolean {
  const length = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < length; i++) {
    diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  }
  return diff === 0;
}

function tokenMatches(presented: string | null, required: string): boolean {
  return presented !== null && constantTimeEqual(presented, required);
}

/** Port of a Host header value, '' when absent (default port). */
function hostPort(host: string): string {
  const bracketed = host.match(/^\[[^\]]+\](?::(\d+))?$/);
  if (bracketed) return bracketed[1] ?? '';
  const colon = host.lastIndexOf(':');
  return colon === -1 ? '' : host.slice(colon + 1);
}

/** Hostname of a Host header value, without port or IPv6 brackets. */
function hostName(host: string): string {
  return host.replace(/:\d+$/, '').replace(/^\[|\]$/g, '').toLowerCase();
}

/**
 * CSRF check for a mutating request (L1). Returns a 403 response when the
 * request is cross-site, or null when it may proceed.
 *
 * - Sec-Fetch-Site: cross-site / same-site (a sibling subdomain is still
 *   a different origin) is rejected outright. Browsers send this on
 *   fetch/form requests, so a forged cross-site POST is caught even if
 *   Origin were somehow absent.
 * - Origin, when present, must equal the Host exactly — hostname AND
 *   port. The one exception: a localhost-family origin against a
 *   localhost-family Host on the same port (e.g. page on
 *   localhost:3000 calling 127.0.0.1:3000 in dev). A localhost origin
 *   against a non-localhost Host, or on a different port, is rejected.
 * - Neither header present: a non-browser client (curl, automation).
 *   Browsers always send Origin on mutating fetch/form requests, so
 *   absence is not a browser CSRF vector; the token gate below and the
 *   per-route guards (see coverage.test.ts) still apply.
 */
function csrfRejection(request: NextRequest): NextResponse | null {
  const forbidden = (message: string) =>
    NextResponse.json({ error: message }, { status: 403 });

  const fetchSite = request.headers.get('sec-fetch-site');
  if (fetchSite === 'cross-site' || fetchSite === 'same-site') {
    return forbidden('Forbidden: Cross-site request rejected by CSRF fetch-site guard');
  }

  const origin = request.headers.get('origin');
  if (!origin) return null;

  const host = request.headers.get('host');
  if (!host) {
    return forbidden('Forbidden: Missing host header on cross-origin check');
  }

  let originUrl: URL;
  try {
    originUrl = new URL(origin);
  } catch {
    return forbidden('Forbidden: Malformed request origin header');
  }

  if (originUrl.host === host.toLowerCase()) return null;

  const originIsLocalhost = LOCALHOST_HOSTNAMES.includes(originUrl.hostname);
  const hostIsLocalhost = LOCALHOST_HOSTNAMES.includes(hostName(host));
  if (originIsLocalhost && hostIsLocalhost && originUrl.port === hostPort(host)) {
    return null;
  }

  return forbidden('Forbidden: Cross-site request rejected by CSRF origin guard');
}

export function middleware(request: NextRequest) {
  const { pathname } = request.nextUrl;

  // Protect mutating API endpoints
  if (pathname.startsWith('/api/') && ['POST', 'PUT', 'DELETE', 'PATCH'].includes(request.method)) {
    // 0. ArgoCD webhook accelerator: when VOW_WEBHOOK_TOKEN is configured, the
    // route enforces its own service token (see api/argo/webhook/route.ts), so
    // the shared-token and origin gates here defer to it. This lets external
    // automation call the webhook with only its least-privilege credential.
    if (pathname === '/api/argo/webhook' && process.env.VOW_WEBHOOK_TOKEN) {
      return NextResponse.next();
    }

    // 1. CSRF & Origin Verification. Runs before the token gate so the
    // vow_ principal-token deferral below cannot skip it: the session
    // cookie is an ambient credential, and a cross-site form/fetch must
    // be rejected regardless of what token headers it carries.
    const csrf = csrfRejection(request);
    if (csrf) return csrf;

    // 2. Optional API Token Gate
    const requiredToken = process.env.VOW_API_TOKEN;
    if (requiredToken) {
      const authHeader = request.headers.get('authorization');
      const customTokenHeader = request.headers.get('x-vow-token');
      const bearerToken = authHeader?.startsWith('Bearer ') ? authHeader.substring(7) : null;

      if (!tokenMatches(bearerToken, requiredToken) && !tokenMatches(customTokenHeader, requiredToken)) {
        // Principal tokens (vow_-prefixed) are verified by the route guards
        // against the authz store, which Edge middleware cannot read — defer
        // to them. This bypasses only the shared-token gate (CSRF above has
        // already run), and only into route guards: the per-handler coverage
        // test (api/coverage.test.ts, M9) asserts every exported handler
        // carries a guard or an explicit allowlist entry, so an invalid
        // principal token still ends in a 401/403 from the route itself.
        const presented = bearerToken ?? customTokenHeader;
        if (presented && presented.startsWith('vow_')) {
          return NextResponse.next();
        }
        return NextResponse.json(
          { error: 'Unauthorized: Missing or invalid API token' },
          { status: 401 }
        );
      }
    }
  }

  return NextResponse.next();
}

export const config = {
  matcher: '/api/:path*',
};
