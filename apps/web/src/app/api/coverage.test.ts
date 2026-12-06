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
    found.add(match[1]);
  }
  return [...found].sort();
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
      (rel) => matrix[rel].length === 0 && !NO_PERMISSION_ROUTES.has(rel)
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

  it('the route → permission matrix is pinned', () => {
    expect(matrix).toMatchSnapshot();
  });
});
