import { describe, it, expect, vi, beforeEach } from 'vitest';
import { must } from '@/test-utils';

const hoisted = vi.hoisted(() => ({
  load: { status: 'disabled' } as import('@vow/orchestrator').AuthzStoreLoad,
  saved: [] as import('@vow/orchestrator').AuthzStore[],
  events: [] as string[],
  ldapCfg: {
    enabled: false,
    url: 'ldap://127.0.0.1:389',
    baseDn: 'dc=axonwall,dc=local',
    userSearchBase: 'ou=users,dc=axonwall,dc=local',
    userSearchFilter: '(uid={username})',
    groupSearchBase: 'ou=groups,dc=axonwall,dc=local',
    groupSearchFilter: '(&(objectClass=posixGroup)(memberUid={username}))',
    bindDn: 'cn=svc-vow,ou=services,dc=axonwall,dc=local',
    bindPassword: 'secret',
    ownerGroups: ['axonwall-admin'],
    adminGroups: ['vow-admin'],
    operatorGroups: ['vow-operator'],
    viewerGroups: ['vow-readonly'],
    defaultRole: 'viewer',
    autoProvisionPrincipals: true,
    allowLocalBreakGlass: true,
    tlsRejectUnauthorized: false,
    connectTimeoutMs: 4000,
  } as import('@vow/orchestrator').VowLdapConfig,
  ldapAuthResult: {
    authenticated: false,
  } as import('@vow/orchestrator').VowLdapAuthResult,
}));

vi.mock('@vow/orchestrator', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@vow/orchestrator')>();
  return {
    ...actual,
    loadAuthzStore: () => hoisted.load,
    saveAuthzStore: (_root: string, store: import('@vow/orchestrator').AuthzStore) => {
      hoisted.saved.push(store);
    },
    resolveVowLdapConfig: () => hoisted.ldapCfg,
    authenticateVowLdapUser: async () => hoisted.ldapAuthResult,
  };
});

vi.mock('@/lib/authz', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/authz')>();
  return {
    ...actual,
    recordAuthEvent: (_req: Request, event: string) => {
      hoisted.events.push(event);
    },
  };
});

import {
  createSession,
  findSession,
  generatePrincipalToken,
  hashToken,
  type AuthzStore,
  type Principal,
} from '@vow/orchestrator';
import { POST, GET, DELETE } from './route';

const aliceToken = generatePrincipalToken();
const alice: Principal = {
  id: 'p_alice',
  name: 'Alice',
  kind: 'human',
  role: 'admin',
  tokenHash: hashToken(aliceToken),
};
const bobToken = generatePrincipalToken();
const bob: Principal = {
  id: 'p_bob',
  name: 'Bob',
  kind: 'human',
  role: 'viewer',
  tokenHash: hashToken(bobToken),
};
const olgaToken = generatePrincipalToken();
const olga: Principal = {
  id: 'p_olga',
  name: 'Olga',
  kind: 'human',
  role: 'owner',
  tokenHash: hashToken(olgaToken),
};
const disabledDave: Principal = {
  id: 'p_dave',
  name: 'Dave',
  kind: 'human',
  role: 'viewer',
  tokenHash: hashToken('dave-token'),
  disabled: true,
};

function post(token?: string) {
  return new Request('http://localhost:3000/api/authz/session', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(token ? { token } : {}),
  });
}

beforeEach(() => {
  hoisted.load = { status: 'ready', store: { version: 1, principals: [alice, disabledDave] } };
  hoisted.saved = [];
  hoisted.events = [];
  hoisted.ldapCfg.enabled = false;
  hoisted.ldapAuthResult = {
    authenticated: false,
  };
});

describe('/api/authz/session', () => {
  it('exchanges a valid token for an httpOnly session cookie and stores only the hash', async () => {
    const res = await POST(post(aliceToken));
    expect(res.status).toBe(200);
    const setCookie = res.headers.get('set-cookie') ?? '';
    expect(setCookie).toContain('vow_session=');
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie.toLowerCase()).toContain('samesite=strict');
    const rawId = /vow_session=([^;]+)/.exec(setCookie)?.[1];
    expect(rawId).toBeTruthy();
    expect(hoisted.saved).toHaveLength(1);
    const stored = must(hoisted.saved[0], 'saved store');
    expect(stored.sessions).toHaveLength(1);
    expect(must(stored.sessions?.[0], 'stored session').principalId).toBe('p_alice');
    expect(JSON.stringify(stored)).not.toContain(rawId);
    expect(hoisted.events).toContain('session_created');
    const body = await res.json();
    expect(body.principal.id).toBe('p_alice');
    expect(JSON.stringify(body)).not.toContain('tokenHash');
  });

  it('re-exchange revokes the presented session (rotation, Batch F4)', async () => {
    const first = await POST(post(aliceToken));
    expect(first.status).toBe(200);
    const rawId1 = /vow_session=([^;]+)/.exec(first.headers.get('set-cookie') ?? '')?.[1];
    expect(rawId1).toBeTruthy();
    expect(findSession(must(hoisted.saved[0], 'saved store'), rawId1 as string)).not.toBeNull();

    // Present the live session cookie (no token body): re-exchange.
    hoisted.load = { status: 'ready', store: must(hoisted.saved[0], 'saved store') };
    hoisted.saved = [];
    hoisted.events = [];
    const second = await POST(
      new Request('http://localhost:3000/api/authz/session', {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: `vow_session=${rawId1}` },
        body: JSON.stringify({}),
      })
    );
    expect(second.status).toBe(200);
    const rawId2 = /vow_session=([^;]+)/.exec(second.headers.get('set-cookie') ?? '')?.[1];
    expect(rawId2).toBeTruthy();
    expect(rawId2).not.toBe(rawId1);
    expect(hoisted.saved).toHaveLength(1);
    const stored = must(hoisted.saved[0], 'saved store');
    expect(stored.sessions).toHaveLength(1);
    expect(must(stored.sessions?.[0], 'stored session').principalId).toBe('p_alice');
    // The old session id is dead: it no longer resolves, the new one does.
    expect(findSession(stored, rawId1 as string)).toBeNull();
    expect(findSession(stored, rawId2 as string)).not.toBeNull();
    expect(hoisted.events).toContain('session_revoked');
  });

  it('rejects an unknown token without setting a cookie', async () => {
    const res = await POST(post('vow_bogus'));
    expect(res.status).toBe(401);
    expect(res.headers.get('set-cookie')).toBeNull();
    expect(hoisted.saved).toHaveLength(0);
  });

  it('rejects a disabled principal', async () => {
    const res = await POST(post('dave-token'));
    expect(res.status).toBe(403);
    expect(hoisted.saved).toHaveLength(0);
  });

  it('returns 409 when authz is not enabled', async () => {
    hoisted.load = { status: 'disabled' };
    const res = await POST(post(aliceToken));
    expect(res.status).toBe(409);
  });

  describe('OpenLDAP directory session exchange', () => {
    function postLdap(username: string, password: string) {
      return new Request('http://localhost:3000/api/authz/session', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username, password }),
      });
    }

    it('authenticates an OpenLDAP user, JIT-provisions a principal, and issues a session cookie', async () => {
      hoisted.ldapCfg.enabled = true;
      hoisted.ldapAuthResult = {
        authenticated: true,
        username: 'grace',
        dn: 'uid=grace,ou=users,dc=axonwall,dc=local',
        displayName: 'Grace Hopper',
        groups: ['vow-admin', 'vow-operator'],
        role: 'owner',
      };

      const res = await POST(postLdap('grace', 'cobalt-pass'));
      expect(res.status).toBe(200);
      const setCookie = res.headers.get('set-cookie') ?? '';
      expect(setCookie).toContain('vow_session=');
      expect(hoisted.events).toContain('ldap_session_created');
      const body = await res.json();
      expect(body.authSource).toBe('ldap');
      expect(body.principal.ldapUid).toBe('grace');
      expect(body.principal.role).toBe('owner');
      expect(body.groups).toEqual(['vow-admin', 'vow-operator']);
    });

    it('rejects invalid LDAP credentials with 401', async () => {
      hoisted.ldapCfg.enabled = true;
      hoisted.ldapAuthResult = {
        authenticated: false,
        username: 'grace',
        error: 'Invalid LDAP credentials',
      };

      const res = await POST(postLdap('grace', 'wrong-password'));
      expect(res.status).toBe(401);
      expect(res.headers.get('set-cookie')).toBeNull();
    });
  });

  describe('GET (Plan III §4.3)', () => {
    /** Principals alice/bob/olga; live sessions for alice + bob, one expired for alice. */
    function seededStore(): AuthzStore {
      let store: AuthzStore = { version: 1, principals: [alice, bob, olga] };
      const now = new Date();
      store = createSession(store, 'p_alice', now).store;
      store = createSession(store, 'p_bob', now).store;
      store = createSession(store, 'p_alice', new Date(now.getTime() - 13 * 3600_000)).store;
      return store;
    }

    function getReq(headers: Record<string, string> = {}) {
      return new Request('http://localhost:3000/api/authz/session', {
        method: 'GET',
        headers,
      });
    }

    beforeEach(() => {
      hoisted.load = { status: 'ready', store: seededStore() };
    });

    it('rejects unauthenticated callers with 401', async () => {
      const res = await GET(getReq());
      expect(res.status).toBe(401);
    });

    it('shows a non-manager only their own live sessions', async () => {
      const res = await GET(getReq({ authorization: `Bearer ${bobToken}` }));
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.sessions).toHaveLength(1);
      expect(body.sessions[0].principalId).toBe('p_bob');
      expect(body.sessions[0].idHashPrefix).toHaveLength(16);
      expect(body.sessions[0].createdAt).toBeTruthy();
      expect(body.sessions[0].expiresAt).toBeTruthy();
      // The full stored hash is never exposed — only its prefix.
      const stored = (hoisted.load as { store: AuthzStore }).store;
      const bobHash = stored.sessions?.find((s) => s.principalId === 'p_bob')?.idHash ?? '';
      expect(bobHash.length).toBeGreaterThan(16);
      expect(JSON.stringify(body)).not.toContain(bobHash);
      expect(body.sessions[0].idHashPrefix).toBe(bobHash.slice(0, 16));
    });

    it('shows a principals manager every live session, expired excluded', async () => {
      const res = await GET(getReq({ authorization: `Bearer ${olgaToken}` }));
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.sessions).toHaveLength(2);
      expect(body.sessions.map((s: { principalId: string }) => s.principalId).sort()).toEqual([
        'p_alice',
        'p_bob',
      ]);
    });

    it('resolves the caller from the session cookie', async () => {
      hoisted.load = { status: 'ready', store: { version: 1, principals: [alice, bob, olga] } };
      const created = await POST(post(aliceToken));
      const rawId = /vow_session=([^;]+)/.exec(created.headers.get('set-cookie') ?? '')?.[1];
      hoisted.load = { status: 'ready', store: must(hoisted.saved[0], 'saved store') };
      const res = await GET(getReq({ cookie: `vow_session=${rawId}` }));
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.sessions).toHaveLength(1);
      expect(body.sessions[0].principalId).toBe('p_alice');
    });
  });

  describe('DELETE with a target (Plan III §4.3)', () => {
    function seededStore(): AuthzStore {
      let store: AuthzStore = { version: 1, principals: [alice, bob, olga] };
      const now = new Date();
      store = createSession(store, 'p_alice', now).store;
      store = createSession(store, 'p_bob', now).store;
      return store;
    }

    function deleteReq(body: unknown, headers: Record<string, string> = {}) {
      return new Request('http://localhost:3000/api/authz/session', {
        method: 'DELETE',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify(body),
      });
    }

    beforeEach(() => {
      hoisted.load = { status: 'ready', store: seededStore() };
    });

    it('lets a caller revoke all of their own sessions by principalId', async () => {
      const res = await DELETE(
        deleteReq({ principalId: 'p_bob' }, { authorization: `Bearer ${bobToken}` })
      );
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true, revoked: 1 });
      expect(hoisted.saved).toHaveLength(1);
      const remaining = must(hoisted.saved[0], 'saved store').sessions ?? [];
      expect(remaining).toHaveLength(1);
      expect(must(remaining[0], 'remaining session').principalId).toBe('p_alice');
      expect(hoisted.events).toContain('session_revoked');
    });

    it('forbids revoking another principal’s sessions without the manage permission', async () => {
      const res = await DELETE(
        deleteReq({ principalId: 'p_alice' }, { authorization: `Bearer ${bobToken}` })
      );
      expect(res.status).toBe(403);
      expect(hoisted.saved).toHaveLength(0);
    });

    it('lets a principals manager revoke another principal’s sessions', async () => {
      const res = await DELETE(
        deleteReq({ principalId: 'p_alice' }, { authorization: `Bearer ${olgaToken}` })
      );
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true, revoked: 1 });
      expect(must(hoisted.saved[0], 'saved store').sessions?.map((s) => s.principalId)).toEqual(['p_bob']);
    });

    it('returns 404 for an unknown principalId', async () => {
      const res = await DELETE(
        deleteReq({ principalId: 'p_nobody' }, { authorization: `Bearer ${olgaToken}` })
      );
      expect(res.status).toBe(404);
      expect(hoisted.saved).toHaveLength(0);
    });

    it('revokes one session by id hash prefix', async () => {
      const stored = (hoisted.load as { store: AuthzStore }).store;
      const bobHash = stored.sessions?.find((s) => s.principalId === 'p_bob')?.idHash ?? '';
      const res = await DELETE(
        deleteReq({ idHashPrefix: bobHash.slice(0, 16) }, { authorization: `Bearer ${bobToken}` })
      );
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true, revoked: 1 });
      expect(must(hoisted.saved[0], 'saved store').sessions?.map((s) => s.principalId)).toEqual(['p_alice']);
      expect(hoisted.events).toContain('session_revoked');
    });

    it('forbids revoking another principal’s session by prefix', async () => {
      const stored = (hoisted.load as { store: AuthzStore }).store;
      const aliceHash = stored.sessions?.find((s) => s.principalId === 'p_alice')?.idHash ?? '';
      const res = await DELETE(
        deleteReq({ idHashPrefix: aliceHash.slice(0, 16) }, { authorization: `Bearer ${bobToken}` })
      );
      expect(res.status).toBe(403);
      expect(hoisted.saved).toHaveLength(0);
    });

    it('rejects a too-short id hash prefix with 400', async () => {
      const res = await DELETE(
        deleteReq({ idHashPrefix: 'sha256:ab' }, { authorization: `Bearer ${olgaToken}` })
      );
      expect(res.status).toBe(400);
      expect(hoisted.saved).toHaveLength(0);
    });

    it('rejects an unauthenticated targeted revoke with 401', async () => {
      const res = await DELETE(deleteReq({ principalId: 'p_bob' }));
      expect(res.status).toBe(401);
      expect(hoisted.saved).toHaveLength(0);
    });
  });

  it('DELETE revokes the presented session and clears the cookie', async () => {
    const created = await POST(post(aliceToken));
    const rawId = /vow_session=([^;]+)/.exec(created.headers.get('set-cookie') ?? '')?.[1];
    expect(rawId).toBeTruthy();
    hoisted.load = { status: 'ready', store: must(hoisted.saved[0], 'saved store') };
    hoisted.saved = [];
    const res = await DELETE(
      new Request('http://localhost:3000/api/authz/session', {
        method: 'DELETE',
        headers: { cookie: `vow_session=${rawId}` },
      })
    );
    expect(res.status).toBe(200);
    expect(hoisted.saved).toHaveLength(1);
    expect(must(hoisted.saved[0], 'saved store').sessions ?? []).toHaveLength(0);
    expect(res.headers.get('set-cookie') ?? '').toContain('Max-Age=0');
    expect(hoisted.events).toContain('session_revoked');
  });
});
