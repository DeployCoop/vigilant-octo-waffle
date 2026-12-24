import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PERMISSIONS } from '@vow/orchestrator';

/**
 * Coverage guarantee for the authz rollout: every API route file must be
 * governed by a real permission from the orchestrator's catalog — not
 * merely contain a guard-shaped string.
 *
 * The old test only asserted that each route file contained one of the
 * marker strings (`authorizeRequest`, `withAuthz`, ...). That passed
 * routes whose guard lived only in a comment, routes guarding with a
 * typo'd or non-existent permission, and routes that never called a
 * permission check at all while mentioning `resolveAuthzContext` — which
 * is exactly how the wrong-permission findings (B3/B4/B6) shipped.
 *
 * This test asserts the permission matrix itself:
 *
 * 1. Every permission-shaped literal in every route file (comments and
 *    import specifiers stripped first, so neither can fake a guard) is a
 *    member of the PERMISSIONS catalog — the single source of truth,
 *    imported here rather than re-listed.
 * 2. Every route file carries at least one such literal, unless it is on
 *    the explicit NO_PERMISSION_ROUTES allowlist with a documented
 *    reason. A route that drops its guard fails here.
 * 3. The full route → permissions matrix is snapshotted. Any change to
 *    which permission governs a route fails until the snapshot is
 *    deliberately updated — so a permission change is a reviewed diff,
 *    not a silent edit.
 * 4. Per-handler guard coverage (M9): every exported handler
 *    (GET/POST/PUT/PATCH/DELETE) must itself reach an auth guard call,
 *    directly or through a same-file helper, or sit on the explicit
 *    UNGUARDED_HANDLERS allowlist with a reason. The per-file matrix
 *    alone passed a file with one guarded and one open handler — the
 *    exact shape api/remote/route.ts had (guarded GET, open POST).
 *
 * What this does NOT assert: whether a given permission is the *right*
 * policy choice for its route (e.g. a GET guarded by a `…:manage` key —
 * the S2-L1 class). That needs a per-route policy table, not a scanner;
 * the snapshot makes such choices visible in review instead.
 */

const API_DIR = path.dirname(fileURLToPath(import.meta.url));

const PERMISSION_SET = new Set<string>(PERMISSIONS);

/** Permission-shaped quoted string: `scope:action` (single or double quotes). */
const PERMISSION_LITERAL_RE = /['"]([a-z][a-z0-9_]*:[a-z][a-z0-9_:]*)['"]/g;

/**
 * Routes that deliberately carry no permission gate. Each entry needs a
 * reason; if the route gains a permission literal it must leave this list.
 */
const NO_PERMISSION_ROUTES = new Map<string, string>([
  [
    'authz/me/route.ts',
    'Self-info endpoint: it authenticates via resolveAuthzContext and ' +
      'returns only the caller\'s own principal, so no permission applies.',
  ],
]);

function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1');
}

function stripImports(source: string): string {
  return source
    .replace(/^\s*import\b.*$/gm, '')
    .replace(/\bfrom\s+['"][^'"]*['"]/g, '')
    .replace(/\bimport\s*\(\s*['"][^'"]*['"]/g, 'import(')
    .replace(/\brequire\s*\(\s*['"][^'"]*['"]/g, 'require(');
}

/** The permission literals a route file actually governs itself with. */
function routePermissions(source: string): string[] {
  const code = stripImports(stripComments(source));
  const found = new Set<string>();
  for (const match of code.matchAll(PERMISSION_LITERAL_RE)) {
    const permission = match[1];
    if (permission) found.add(permission);
  }
  return [...found].sort();
}

const HANDLER_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;
type HandlerMethod = (typeof HANDLER_METHODS)[number];

/**
 * Authentication/authorization entry points (M9). A handler counts as
 * guarded when its own body calls one of these, or calls a same-file
 * helper that (transitively) does — e.g. the session route's DELETE
 * delegating to its guarded targetedRevoke helper. A permission literal
 * alone does not count: it must reach an actual check.
 */
const GUARD_CALL_RE =
  /\b(authorizeRequest|withAuthz|requirePermission|checkPermission|callerCan|resolveAuthzContext|authorizeWebhookRequest|decide|findPrincipalByToken|verifyPasswordHash|webhookTokensEqual)\s*\(/;

/**
 * Handlers that deliberately carry no guard, keyed `route.ts METHOD`.
 * Each entry needs a reason; if the handler gains a guard it must leave
 * this list (asserted below), so the allowlist cannot silently grow to
 * cover a handler that was guarded when it was added.
 */
const UNGUARDED_HANDLERS = new Map<string, string>([
  [
    'remote/route.ts POST',
    'Pairing-token redemption endpoint: unauthenticated by design, the ' +
      'pairing token minted by the guarded GET is itself the credential. ' +
      'It only answers whether a presented token is valid.',
  ],
]);

/**
 * Index of the bracket matching the one at `openIndex`, skipping string
 * and template literals. Returns the last index when unbalanced (the
 * handler-body slice then runs to EOF, which can only over-count guard
 * calls in malformed source that would not compile anyway).
 */
function scanMatching(source: string, openIndex: number, open: string, close: string): number {
  let depth = 0;
  let quote: string | null = null;
  for (let i = openIndex; i < source.length; i++) {
    const ch = source[i];
    if (quote) {
      if (ch === '\\') i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') quote = ch;
    else if (ch === open) depth++;
    else if (ch === close) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return source.length - 1;
}

/**
 * Body of the function whose parameter list opens at `parenIndex`
 * (the first `{…}` after the closing paren, skipping a return-type
 * object literal such as `: Promise<{ ok: boolean }>`).
 */
function functionBody(source: string, parenIndex: number): string {
  let pos = scanMatching(source, parenIndex, '(', ')') + 1;
  for (;;) {
    const brace = source.indexOf('{', pos);
    if (brace === -1) return '';
    const between = source.slice(pos, brace).trim();
    if (/^:\s*(Promise\s*<\s*)?$/.test(between)) {
      // Return-type object literal, not the body — skip past it.
      pos = scanMatching(source, brace, '{', '}') + 1;
      continue;
    }
    return source.slice(brace, scanMatching(source, brace, '{', '}') + 1);
  }
}

/** Every top-level function/arrow-helper in a route file: name → body. */
function parseFunctions(source: string): Map<string, string> {
  const functions = new Map<string, string>();
  const declRe =
    /(?:^|\n)\s*(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(/g;
  for (const match of source.matchAll(declRe)) {
    const name = match[1];
    if (!name) continue;
    const paren = source.indexOf('(', match.index);
    functions.set(name, functionBody(source, paren));
  }
  const arrowRe =
    /(?:^|\n)\s*(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*(?::[^=\n]+)?=\s*(?:async\s*)?\(/g;
  for (const match of source.matchAll(arrowRe)) {
    const name = match[1];
    if (!name) continue;
    const paren = source.indexOf('(', (match.index ?? 0) + match[0].indexOf('='));
    const afterParams = scanMatching(source, paren, '(', ')') + 1;
    const arrow = source.indexOf('=>', afterParams);
    if (arrow === -1) continue;
    const brace = source.indexOf('{', arrow);
    const semicolon = source.indexOf(';', arrow);
    if (brace !== -1 && (semicolon === -1 || brace < semicolon)) {
      functions.set(name, source.slice(brace, scanMatching(source, brace, '{', '}') + 1));
    } else if (semicolon !== -1) {
      functions.set(name, source.slice(arrow, semicolon));
    }
  }
  return functions;
}

/**
 * Exported route handlers in a route file: method → handler body (or
 * the defining expression for `export const GET = withAuthz(…)`).
 * Re-exported handlers (`export { GET }`) get an empty body: their
 * guard lives elsewhere, so they must be allowlisted explicitly
 * rather than passing on a sibling handler's guard.
 */
function parseHandlers(source: string): Map<HandlerMethod, string> {
  const handlers = new Map<HandlerMethod, string>();
  const code = stripImports(stripComments(source));

  const declRe = new RegExp(
    `\\bexport\\s+(?:async\\s+)?function\\s+(${HANDLER_METHODS.join('|')})\\s*\\(`,
    'g'
  );
  for (const match of code.matchAll(declRe)) {
    const paren = code.indexOf('(', match.index);
    handlers.set(match[1] as HandlerMethod, functionBody(code, paren));
  }

  const constRe = new RegExp(
    `\\bexport\\s+const\\s+(${HANDLER_METHODS.join('|')})\\s*(?::[^=\\n]+)?=`,
    'g'
  );
  for (const match of code.matchAll(constRe)) {
    const start = (match.index ?? 0) + match[0].length;
    const nextExport = code.indexOf('\nexport ', start);
    handlers.set(
      match[1] as HandlerMethod,
      code.slice(start, nextExport === -1 ? undefined : nextExport)
    );
  }

  for (const match of code.matchAll(/\bexport\s*\{([^}]*)\}/g)) {
    for (const name of (match[1] ?? '').split(',').map((part) => part.trim().split(/\s+as\s+/).pop())) {
      if ((HANDLER_METHODS as readonly string[]).includes(name ?? '')) {
        const method = name as HandlerMethod;
        if (!handlers.has(method)) handlers.set(method, '');
      }
    }
  }
  return handlers;
}

/** Names of same-file helpers whose body reaches a guard call. */
function guardedHelpers(source: string): Set<string> {
  const functions = parseFunctions(stripImports(stripComments(source)));
  for (const method of HANDLER_METHODS) functions.delete(method);
  const guarded = new Set<string>();
  let grew = true;
  while (grew) {
    grew = false;
    for (const [name, body] of functions) {
      if (guarded.has(name)) continue;
      if (GUARD_CALL_RE.test(body) || callsAny(body, guarded)) {
        guarded.add(name);
        grew = true;
      }
    }
  }
  return guarded;
}

function callsAny(body: string, names: Set<string>): boolean {
  for (const name of names) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (new RegExp(`\\b${escaped}\\s*\\(`).test(body)) return true;
  }
  return false;
}

function handlerIsGuarded(body: string, helpers: Set<string>): boolean {
  return GUARD_CALL_RE.test(body) || callsAny(body, helpers);
}

function collectRouteFiles(dir: string, prefix = ''): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      out.push(...collectRouteFiles(path.join(dir, entry.name), rel));
    } else if (entry.name === 'route.ts') {
      out.push(rel);
    }
  }
  return out.sort();
}

describe('API route authorization coverage', () => {
  const routes = collectRouteFiles(API_DIR);
  const matrix: Record<string, string[]> = {};
  for (const rel of routes) {
    matrix[rel] = routePermissions(fs.readFileSync(path.join(API_DIR, rel), 'utf-8'));
  }

  it('finds the route tree', () => {
    expect(routes.length).toBeGreaterThan(40);
  });

  it('every permission literal is a real catalog permission', () => {
    const unknown: string[] = [];
    for (const [rel, perms] of Object.entries(matrix)) {
      for (const perm of perms) {
        if (!PERMISSION_SET.has(perm)) unknown.push(`${rel}: ${perm}`);
      }
    }
    expect(unknown).toEqual([]);
  });

  it('every route is governed by at least one permission (or is allowlisted)', () => {
    const ungoverned = routes.filter(
      (rel) => (matrix[rel] ?? []).length === 0 && !NO_PERMISSION_ROUTES.has(rel)
    );
    expect(ungoverned).toEqual([]);
  });

  it('the no-permission allowlist stays accurate', () => {
    for (const [rel, reason] of NO_PERMISSION_ROUTES) {
      expect(reason.length, rel).toBeGreaterThan(0);
      const file = path.join(API_DIR, rel);
      expect(fs.existsSync(file), rel).toBe(true);
      // If an allowlisted route gains a permission gate, it no longer
      // belongs here — remove it from the list instead of letting the
      // allowlist silently cover a governed route.
      expect(matrix[rel], rel).toEqual([]);
    }
  });

  // Per-handler coverage (M9). Computed once for the three tests below.
  const handlersByRoute = new Map<string, Map<HandlerMethod, string>>();
  const helpersByRoute = new Map<string, Set<string>>();
  for (const rel of routes) {
    const source = fs.readFileSync(path.join(API_DIR, rel), 'utf-8');
    handlersByRoute.set(rel, parseHandlers(source));
    helpersByRoute.set(rel, guardedHelpers(source));
  }

  it('every route file exports at least one handler', () => {
    const handlerless = routes.filter((rel) => handlersByRoute.get(rel)?.size === 0);
    expect(handlerless).toEqual([]);
  });

  it('every exported handler is guarded (or is allowlisted)', () => {
    const unguarded: string[] = [];
    for (const rel of routes) {
      const helpers = helpersByRoute.get(rel) ?? new Set<string>();
      for (const [method, body] of handlersByRoute.get(rel) ?? []) {
        if (!handlerIsGuarded(body, helpers) && !UNGUARDED_HANDLERS.has(`${rel} ${method}`)) {
          unguarded.push(`${rel} ${method}`);
        }
      }
    }
    expect(unguarded).toEqual([]);
  });

  it('the unguarded-handler allowlist stays accurate', () => {
    for (const [key, reason] of UNGUARDED_HANDLERS) {
      expect(reason.length, key).toBeGreaterThan(0);
      const [rel, method] = key.split(' ') as [string, HandlerMethod];
      const body = handlersByRoute.get(rel)?.get(method);
      // The allowlisted handler must still exist…
      expect(body, key).toBeDefined();
      // …and must still be unguarded. If it gains a guard, it no longer
      // belongs here — remove it instead of letting the allowlist
      // silently cover a guarded handler.
      const helpers = helpersByRoute.get(rel) ?? new Set<string>();
      expect(handlerIsGuarded(body ?? '', helpers), key).toBe(false);
    }
  });

  it('the route → permission matrix is pinned', () => {
    expect(matrix).toMatchSnapshot();
  });
});
