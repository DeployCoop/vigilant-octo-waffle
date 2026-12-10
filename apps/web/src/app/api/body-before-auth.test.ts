import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const hoisted = vi.hoisted(() => ({
  load: { status: 'disabled' } as import('@vow/orchestrator').AuthzStoreLoad,
  root: '',
}));

vi.mock('@vow/orchestrator', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@vow/orchestrator')>();
  return {
    ...actual,
    loadAuthzStore: () => hoisted.load,
  };
});

vi.mock('@/lib/project', () => ({ getProjectRoot: () => hoisted.root }));

import {
  generatePrincipalToken,
  hashToken,
  type Principal,
} from '@vow/orchestrator';
import { POST as aiDiagnosePOST } from './ai/diagnose/route';
import { POST as appsIdPOST } from './apps/[id]/route';
import { POST as appsCustomPOST } from './apps/custom/route';
import { POST as appsPOST } from './apps/route';
import { POST as argoDiffPOST } from './argo/diff/route';
import { POST as chaosPOST } from './chaos/route';
import { POST as clusterK3sPOST } from './cluster/k3s/route';
import { POST as clusterNodesPOST } from './cluster/nodes/route';
import { POST as dataSqlPOST } from './data/sql/route';
import { POST as driftPOST } from './drift/route';
import { POST as fluxPOST } from './flux/route';
import { POST as guardPOST } from './guard/route';
import { POST as helmPOST } from './helm/route';
import { POST as k8sExecPOST } from './k8s/exec/route';
import { POST as migratePOST } from './migrate/route';
import { POST as networkPOST } from './network/route';
import { POST as rewindPOST } from './rewind/route';
import { POST as rolloutsPOST } from './rollouts/route';
import { DELETE as tasksDELETE } from './tasks/route';

/**
 * Regression tests for Batch F, F5 (body parsed before authorization).
 *
 * Every reordered route must answer an unauthenticated request with a
 * malformed body with 401/403 — never with the 400/500 the body parse
 * itself would produce. That is the observable proof that the auth
 * check runs before the handler's body parse. The owner control proves
 * the request then reaches the parse (auth passed, so the status is
 * whatever the parse failure yields, not 401/403) without executing
 * any downstream effect: a malformed body throws before any action
 * branch runs. The viewer control pins the precise permission check
 * (not just authentication) running before the parse, on the routes
 * whose gate the viewer lacks.
 *
 * Two routes have a different viewer outcome by design, and the table
 * records it rather than papering over it:
 * - POST /api/apps/[id] with an unknown action has no permission, so
 *   it runs the authentication-only gate: an authenticated viewer
 *   passes the gate and reaches the 400 'Invalid action'.
 * - POST /api/guard with a malformed body derives the read gate from
 *   the (empty) clone body, which the viewer holds — so the request
 *   reaches the real parse and fails with 500 'Invalid request body'.
 */

const viewerToken = generatePrincipalToken();
const ownerToken = generatePrincipalToken();

const viewer: Principal = {
  id: 'p_view', name: 'Vic Viewer', kind: 'human', role: 'viewer',
  tokenHash: hashToken(viewerToken),
};
const owner: Principal = {
  id: 'p_owner', name: 'Olivia Owner', kind: 'human', role: 'owner',
  tokenHash: hashToken(ownerToken),
};

function readyStore() {
  hoisted.load = {
    status: 'ready',
    store: { version: 1, principals: [viewer, owner] },
  };
}

function malformedReq(routePath: string, method: string, token?: string) {
  return new Request(`http://localhost:3000${routePath}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: '{malformed json',
  });
}

interface RouteCase {
  name: string;
  path: string;
  method: string;
  call: (req: Request) => Promise<Response>;
  /** Status a viewer (authenticated, lacking the route's gate) gets. */
  viewerStatus: number;
}

const routes: RouteCase[] = [
  {
    name: 'POST /api/ai/diagnose', path: '/api/ai/diagnose', method: 'POST',
    call: (req) => aiDiagnosePOST(req), viewerStatus: 403,
  },
  {
    name: 'POST /api/apps/[id]', path: '/api/apps/argocd', method: 'POST',
    call: (req) => appsIdPOST(req, { params: Promise.resolve({ id: 'argocd' }) }),
    viewerStatus: 400,
  },
  {
    name: 'POST /api/apps/custom', path: '/api/apps/custom', method: 'POST',
    call: (req) => appsCustomPOST(req), viewerStatus: 403,
  },
  {
    name: 'POST /api/apps', path: '/api/apps', method: 'POST',
    call: (req) => appsPOST(req), viewerStatus: 403,
  },
  {
    name: 'POST /api/argo/diff', path: '/api/argo/diff', method: 'POST',
    call: (req) => argoDiffPOST(req), viewerStatus: 403,
  },
  {
    name: 'POST /api/chaos', path: '/api/chaos', method: 'POST',
    call: (req) => chaosPOST(req), viewerStatus: 403,
  },
  {
    name: 'POST /api/cluster/k3s', path: '/api/cluster/k3s', method: 'POST',
    call: (req) => clusterK3sPOST(req), viewerStatus: 403,
  },
  {
    name: 'POST /api/cluster/nodes', path: '/api/cluster/nodes', method: 'POST',
    call: (req) => clusterNodesPOST(req), viewerStatus: 403,
  },
  {
    name: 'POST /api/data/sql', path: '/api/data/sql', method: 'POST',
    call: (req) => dataSqlPOST(req), viewerStatus: 403,
  },
  {
    name: 'POST /api/drift', path: '/api/drift', method: 'POST',
    call: (req) => driftPOST(req), viewerStatus: 403,
  },
  {
    name: 'POST /api/flux', path: '/api/flux', method: 'POST',
    call: (req) => fluxPOST(req), viewerStatus: 403,
  },
  {
    name: 'POST /api/guard', path: '/api/guard', method: 'POST',
    call: (req) => guardPOST(req), viewerStatus: 500,
  },
  {
    name: 'POST /api/helm', path: '/api/helm', method: 'POST',
    call: (req) => helmPOST(req), viewerStatus: 403,
  },
  {
    name: 'POST /api/k8s/exec', path: '/api/k8s/exec', method: 'POST',
    call: (req) => k8sExecPOST(req), viewerStatus: 403,
  },
  {
    name: 'POST /api/migrate', path: '/api/migrate', method: 'POST',
    call: (req) => migratePOST(req), viewerStatus: 403,
  },
  {
    name: 'POST /api/network', path: '/api/network', method: 'POST',
    call: (req) => networkPOST(req), viewerStatus: 403,
  },
  {
    name: 'POST /api/rewind', path: '/api/rewind', method: 'POST',
    call: (req) => rewindPOST(req), viewerStatus: 403,
  },
  {
    name: 'POST /api/rollouts', path: '/api/rollouts', method: 'POST',
    call: (req) => rolloutsPOST(req), viewerStatus: 403,
  },
  {
    name: 'DELETE /api/tasks', path: '/api/tasks', method: 'DELETE',
    call: (req) => tasksDELETE(req), viewerStatus: 403,
  },
];

beforeEach(() => {
  hoisted.root = fs.mkdtempSync(path.join(os.tmpdir(), 'vow-f5-'));
  readyStore();
});

for (const route of routes) {
  describe(route.name, () => {
    it('unauthenticated caller with a malformed body gets 401, not 400', async () => {
      const res = await route.call(malformedReq(route.path, route.method));
      expect(res.status).toBe(401);
    });

    it('owner with a malformed body passes auth (no 401/403)', async () => {
      const res = await route.call(malformedReq(route.path, route.method, ownerToken));
      expect(res.status).not.toBe(401);
      expect(res.status).not.toBe(403);
    });

    it(`viewer with a malformed body gets ${route.viewerStatus}`, async () => {
      const res = await route.call(malformedReq(route.path, route.method, viewerToken));
      expect(res.status).toBe(route.viewerStatus);
    });
  });
}
