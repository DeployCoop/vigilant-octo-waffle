import { describe, it, expect, vi, beforeEach } from 'vitest';

const hoisted = vi.hoisted(() => ({
  load: { status: 'disabled' } as import('@vow/orchestrator').AuthzStoreLoad,
  root: '',
  config: {
    raw: {},
    enablers: {},
    chartsDir: 'charts',
    cluster: {
      k8sPlatform: 'k3s',
      ingress: 'traefik',
      cdRunner: 'argocd',
      clusterIssuer: 'letsencrypt-prod',
      domain: 'example.invalid',
      namespace: 'nextcloud',
      adminUser: 'admin',
      fluxNamespace: 'flux-system',
      chartsDir: 'charts',
      appDomains: {},
      extraDomains: [],
    },
  } as import('@vow/orchestrator').VowConfig,
}));

vi.mock('@vow/orchestrator', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@vow/orchestrator')>();
  return {
    ...actual,
    loadAuthzStore: () => hoisted.load,
    loadProjectConfig: () => hoisted.config,
    K8sClient: class {
      getCertificates = async () => [];
      getClusterIssuers = async () => [];
    },
  };
});

vi.mock('@/lib/project', () => ({ getProjectRoot: () => hoisted.root }));

import { generatePrincipalToken, hashToken, type Principal } from '@vow/orchestrator';
import { GET } from './route';

/**
 * Behavior tests for GET /api/dns (Batch F4, S2-L3). The `ips` query
 * parameter used to flow unvalidated into generated BIND/Cloudflare zone
 * text; every entry must now be an IPv4 literal. Generators and the
 * authz guard run for real; only config loading and the k8s client are
 * stubbed.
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

function getReq(ips: string | null, token: string = ownerToken) {
  const url =
    ips === null
      ? 'http://localhost:3000/api/dns'
      : `http://localhost:3000/api/dns?ips=${encodeURIComponent(ips)}`;
  return new Request(url, {
    method: 'GET',
    headers: { authorization: `Bearer ${token}` },
  });
}

beforeEach(() => {
  hoisted.load = { status: 'ready', store: { version: 1, principals: [owner, viewer] } };
  hoisted.root = '/tmp/vow-dns-route-test';
});

describe('GET /api/dns', () => {
  it('defaults to 1.2.3.4 when no ips are given', async () => {
    const res = await GET(getReq(null));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.bindBlock).toContain('1.2.3.4');
    expect(body.cloudflareBlock).toContain('1.2.3.4');
  });

  it('accepts a comma-separated list of IPv4 literals', async () => {
    const res = await GET(getReq('1.2.3.4, 1.2.3.5'));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.bindBlock).toContain('1.2.3.4');
    expect(body.bindBlock).toContain('1.2.3.5');
    expect(body.bindBlock).toContain('IN      A');
  });

  it('rejects garbage with 400 and generates no zone text', async () => {
    for (const bad of ['not-an-ip', '1.2.3.4; rm -rf /', '1.2.3.4\n10.0.0.1', 'example.com']) {
      const res = await GET(getReq(bad));
      expect(res.status, bad).toBe(400);
      const body = await res.json();
      expect(body.bindBlock, bad).toBeUndefined();
      expect(JSON.stringify(body), bad).toMatch(/Invalid IP address/);
    }
  });

  it('rejects CIDR notation — the records are A records, not prefixes', async () => {
    const res = await GET(getReq('10.0.0.0/24'));
    expect(res.status).toBe(400);
  });

  it('rejects IPv6 literals — the records are A records, not AAAA', async () => {
    const res = await GET(getReq('::1'));
    expect(res.status).toBe(400);
  });

  it('rejects out-of-range octets and empty entries', async () => {
    for (const bad of ['999.1.1.1', '1.2.3.256', '1.2.3.4,,5.6.7.8', '1.2.3']) {
      const res = await GET(getReq(bad));
      expect(res.status, bad).toBe(400);
    }
  });

  it('rejects one bad entry even when the rest are valid', async () => {
    const res = await GET(getReq('1.2.3.4, bogus'));
    expect(res.status).toBe(400);
    expect(hoisted.config.cluster.domain).toBe('example.invalid');
  });

  it('still requires dns:update for reads', async () => {
    const res = await GET(getReq('1.2.3.4', viewerToken));
    expect(res.status).toBe(403);
  });
});
