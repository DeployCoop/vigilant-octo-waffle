import { describe, it, expect, vi, beforeEach } from 'vitest';

const hoisted = vi.hoisted(() => ({
  load: { status: 'disabled' } as import('@vow/orchestrator').AuthzStoreLoad,
  root: '',
  runFullDeployment: vi.fn(),
  startCluster: vi.fn(),
}));

vi.mock('@vow/orchestrator', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@vow/orchestrator')>();
  return {
    ...actual,
    loadAuthzStore: () => hoisted.load,
    ClusterOrchestrator: class {
      runFullDeployment = hoisted.runFullDeployment;
      startCluster = hoisted.startCluster;
    },
    K8sClient: class {
      getTelemetry = async () => ({ isConnected: false });
    },
  };
});

vi.mock('@/lib/project', () => ({ getProjectRoot: () => hoisted.root }));

import { generatePrincipalToken, hashToken, type Principal } from '@vow/orchestrator';
import { POST } from './route';

/**
 * Behavior tests for POST /api/cluster (Batch F4, S2-L2). The route is a
 * thin dispatcher over ClusterOrchestrator; the execution seams are
 * stubbed at the module boundary so no cluster work is ever spawned,
 * while the authz guard runs for real against a stubbed store.
 */

const ownerToken = generatePrincipalToken();
const viewerToken = generatePrincipalToken();

const owner: Principal = {
  id: 'p_owner',
  name: 'Olivia Owner',
  kind: 'human',
  role: 'owner',
  tokenHash: hashToken(ownerToken),
};
const viewer: Principal = {
  id: 'p_view',
  name: 'Vic Viewer',
  kind: 'human',
  role: 'viewer',
  tokenHash: hashToken(viewerToken),
};

function postReq(body: unknown, token?: string) {
  return new Request('http://localhost:3000/api/cluster', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  hoisted.load = { status: 'ready', store: { version: 1, principals: [owner, viewer] } };
  hoisted.root = '/tmp/vow-cluster-route-test';
  hoisted.runFullDeployment.mockReset();
  hoisted.startCluster.mockReset();
  hoisted.runFullDeployment.mockReturnValue({ id: 'task-up-1', command: 'bash', args: ['up'] });
  hoisted.startCluster.mockReturnValue({ id: 'task-start-1', command: 'bash', args: ['start'] });
});

describe('POST /api/cluster', () => {
  it("dispatches 'up' to runFullDeployment", async () => {
    const res = await POST(postReq({ action: 'up' }, ownerToken), {});
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ success: true, taskId: 'task-up-1' });
    expect(hoisted.runFullDeployment).toHaveBeenCalledTimes(1);
    expect(hoisted.startCluster).not.toHaveBeenCalled();
  });

  it("dispatches 'start' to startCluster", async () => {
    const res = await POST(postReq({ action: 'start' }, ownerToken), {});
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ success: true, taskId: 'task-start-1' });
    expect(hoisted.startCluster).toHaveBeenCalledTimes(1);
    expect(hoisted.runFullDeployment).not.toHaveBeenCalled();
  });

  it('rejects an unknown action with 400 and starts nothing', async () => {
    const res = await POST(postReq({ action: 'explode' }, ownerToken), {});
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(JSON.stringify(body)).toMatch(/Unknown action/);
    expect(hoisted.runFullDeployment).not.toHaveBeenCalled();
    expect(hoisted.startCluster).not.toHaveBeenCalled();
  });

  it('rejects a missing action with 400 and starts nothing', async () => {
    const res = await POST(postReq({}, ownerToken), {});
    expect(res.status).toBe(400);
    expect(hoisted.runFullDeployment).not.toHaveBeenCalled();
    expect(hoisted.startCluster).not.toHaveBeenCalled();
  });

  it('still requires cluster:manage', async () => {
    const res = await POST(postReq({ action: 'up' }, viewerToken), {});
    expect(res.status).toBe(403);
    expect(hoisted.runFullDeployment).not.toHaveBeenCalled();
    expect(hoisted.startCluster).not.toHaveBeenCalled();
  });
});
