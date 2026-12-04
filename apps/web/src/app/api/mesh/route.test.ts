import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const hoisted = vi.hoisted(() => ({
  load: { status: 'disabled' } as import('@vow/orchestrator').AuthzStoreLoad,
  root: '',
  scanMeshIdentities: vi.fn(),
  getMtlsTopology: vi.fn(),
  enforceStrictMtls: vi.fn(),
}));

vi.mock('@vow/orchestrator', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@vow/orchestrator')>();
  return {
    ...actual,
    loadAuthzStore: () => hoisted.load,
    scanMeshIdentities: hoisted.scanMeshIdentities,
    getMtlsTopology: hoisted.getMtlsTopology,
    enforceStrictMtls: hoisted.enforceStrictMtls,
  };
});

vi.mock('@/lib/project', () => ({ getProjectRoot: () => hoisted.root }));

import { ClusterUnavailableError, generatePrincipalToken, hashToken, type Principal } from '@vow/orchestrator';
import { GET, POST } from './route';

/** Gate tests for /api/mesh (bug hunt B3) + no-cluster contract (Phase 2). */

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
  hoisted.load = { status: 'ready', store: { version: 1, principals: [viewer, owner] } };
}

function postReq(body: unknown, token?: string) {
  return new Request('http://localhost:3000/api/mesh', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
}

function getReq(token?: string) {
  return new Request('http://localhost:3000/api/mesh', {
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });
}

beforeEach(() => {
  hoisted.load = { status: 'disabled' };
  hoisted.root = fs.mkdtempSync(path.join(os.tmpdir(), 'vow-mesh-'));
  hoisted.scanMeshIdentities.mockReset();
  hoisted.getMtlsTopology.mockReset();
  hoisted.enforceStrictMtls.mockReset();
  hoisted.scanMeshIdentities.mockResolvedValue([]);
  hoisted.getMtlsTopology.mockResolvedValue([]);
  hoisted.enforceStrictMtls.mockResolvedValue({
    success: true,
    namespace: 'default',
    manifest: 'kind: CiliumClusterwideNetworkPolicy',
    message: 'Enforced strict mutual TLS encryption on all ingress and egress paths in namespace [default] (verified).',
  });
});

afterEach(() => {
  fs.rmSync(hoisted.root, { recursive: true, force: true });
});

describe('GET /api/mesh', () => {
  it('keeps GET on security:read (viewer passes)', async () => {
    readyStore();
    const res = await GET(getReq(viewerToken));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.identities).toEqual([]);
    expect(body.links).toEqual([]);
  });

  it('returns 503 when the cluster is unavailable (Phase 2 no-cluster contract)', async () => {
    readyStore();
    hoisted.scanMeshIdentities.mockRejectedValue(new ClusterUnavailableError());
    const res = await GET(getReq(viewerToken));
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body.error.code).toBe('cluster_unavailable');
  });
});

describe('POST /api/mesh gates (B3)', () => {
  it('denies enforcement to a viewer (security:read is not enough)', async () => {
    readyStore();
    const res = await POST(postReq({ namespace: 'default' }, viewerToken));
    expect(res.status).toBe(403);
    expect(hoisted.enforceStrictMtls).not.toHaveBeenCalled();
  });

  it('allows enforcement to the owner (security:manage)', async () => {
    readyStore();
    const res = await POST(postReq({ namespace: 'default' }, ownerToken));
    expect(res.status).toBe(200);
    expect(hoisted.enforceStrictMtls).toHaveBeenCalled();
  });

  it('returns 503 when enforcement finds no cluster', async () => {
    readyStore();
    hoisted.enforceStrictMtls.mockRejectedValue(new ClusterUnavailableError());
    const res = await POST(postReq({ namespace: 'default' }, ownerToken));
    expect(res.status).toBe(503);
  });
});

describe('POST /api/mesh validation (C7)', () => {
  it('rejects a non-label namespace with 400', async () => {
    readyStore();
    const res = await POST(postReq({ namespace: 'Bad_Ns' }, ownerToken));
    expect(res.status).toBe(400);
    expect(hoisted.enforceStrictMtls).not.toHaveBeenCalled();
  });
});
