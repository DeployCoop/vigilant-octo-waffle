/**
 * Mesh studio tests (Phase 2).
 *
 * The old studio returned hardcoded identities/links and an enforce
 * that only touched an in-memory Set. These tests pin the replacement
 * contract: identities come from real pods + Cilium identities +
 * cert-manager Certificates with the x509 parsed from the Secret,
 * topology comes from real Services/Endpoints with the mTLS verdict
 * from Cilium policy CRs, and enforcement really applies the policy
 * and verifies by re-reading it — or reports failure. No-cluster and
 * no-Cilium are ClusterUnavailableError, never fabricated rows. No
 * test asserts on a fabricated value: expected cert fields are read
 * from the same fixture PEM the module parses.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { X509Certificate } from 'node:crypto';
import {
  buildStrictMtlsManifest,
  ciliumPolicySelectsService,
  enforceStrictMtls,
  getMtlsTopology,
  parseCiliumIdentitiesJson,
  parseCiliumPoliciesJson,
  parseEndpointsJson,
  parsePodsJson,
  parseServicesJson,
  policyRequiresAuth,
  protocolOf,
  scanMeshIdentities,
  MESH_NOT_INSTALLED_MESSAGE,
  type CiliumPolicy,
  type MeshDeps,
} from '../mesh.js';
import { ClusterUnavailableError } from '../errors.js';
import { parseYaml } from '../yaml.js';
import type { CommandWaitResult } from '../executor.js';
import type { CertificateInfo, ClusterTelemetry, PodInfo } from '../k8s.js';

/** Self-signed fixture cert (CN=mesh-test-ca, 2026-12-04 → 2027-12-04). */
const TEST_PEM = `-----BEGIN CERTIFICATE-----
MIIDDzCCAfegAwIBAgIUcn758p3QltjPck6Bbxc+vvRn9TAwDQYJKoZIhvcNAQEL
BQAwFzEVMBMGA1UEAwwMbWVzaC10ZXN0LWNhMB4XDTI2MTIwNDAwNTIzNVoXDTI3
MTIwNDAwNTIzNVowFzEVMBMGA1UEAwwMbWVzaC10ZXN0LWNhMIIBIjANBgkqhkiG
9w0BAQEFAAOCAQ8AMIIBCgKCAQEAxGuRRoONgRa9qHa8dOs9PIgafoXFSbfxSZNd
vie7XrorgTsZPwW4H5siLf/VoSJSy3H7QT5LIMGtYEhCVhxvXU51vsvs1mF73oRa
UikzR+EnPQNydzqspzSHi6XEk9hp4bMr3FC06dYPTt0b5UA7C6DOJw0eUYmAuWqD
VQMR/9mZxobNrY0mLkMgBfyIuCVjahzxR1MEblqJk+NYnAPZ1A6NY3vvbxDYk5fh
30bmNVmEpSZrkyA0vsceyzHw/Gf+lEOmnKfVMPppkSaYsApQkUOr+aQzNiTAisnl
DoGJ5KT8k3+qpTP7/k5ooj73K+U/JBTYi4YHBilTGhIHBN0UWwIDAQABo1MwUTAd
BgNVHQ4EFgQUJj9PZDhxNM97botZeQtUjwql368wHwYDVR0jBBgwFoAUJj9PZDhx
NM97botZeQtUjwql368wDwYDVR0TAQH/BAUwAwEB/zANBgkqhkiG9w0BAQEFAAOC
AQEAVZZZhXmkvzYAIlrnqCt+f3hsPO8l6k92uLKuAjIVZxz85QwmSIxViabncPBC
n17T3AEhS7Dy5VK7AAfM7LFdDZ8Ropv9j/XAZK7InD/ccmiGUgXQjB0cHsLoq/1T
vj/0h4hOibMYm6zhhurr/XeCKX0ht/OcPMbgWZ/zukmYAdjNUKmdSTC6c/yBCp6h
wSOUsDLmEmj/bNdvSU76C/Ua2cMpiuk+iqA3rdnGkXCOieyJIbfKT4G5fWWttaRz
6Ziq93KheisrjWwVKm71QRPuc36WuqMBA9lVXhGwTzdGuRgaZfvK/J/xEHrltIFS
OB8DI5myhZsR/T+hehpSMtDZNA==
-----END CERTIFICATE-----`;

const TEST_CERT = new X509Certificate(TEST_PEM);
const TEST_CERT_B64 = Buffer.from(TEST_PEM, 'utf-8').toString('base64');
const NOW_MS = Date.parse('2026-12-03T00:00:00.000Z');

function okResult(stdout: string): CommandWaitResult {
  return { code: 0, status: 'completed', logs: [], stdout, stderr: '', taskId: 'test' };
}

function failResult(stderr: string, code = 1): CommandWaitResult {
  return { code, status: 'failed', logs: [], stdout: '', stderr, taskId: 'test' };
}

function telemetry(namespaces: string[], isConnected = true): ClusterTelemetry {
  return {
    isConnected,
    context: 'default',
    detectedPlatform: 'k3s',
    detectedClusterName: 'axonwall-k3s',
    nodeCount: 1,
    podCount: 3,
    namespaceCount: namespaces.length,
    ingressCount: 0,
    nodes: [],
    namespaces,
    ingresses: [],
    k8sVersion: 'v1.32.3+k3s1',
    cpuCapacityCores: 8,
    memoryCapacityGb: 16,
    server: 'https://127.0.0.1:6443',
  };
}

function kubeSystemPod(name: string, status = 'Running'): PodInfo {
  return {
    name,
    namespace: 'kube-system',
    status,
    ready: '1/1',
    restarts: 0,
    node: 'node-1',
    ip: '10.244.0.1',
    age: '2d',
    containers: [],
  };
}

/** Fake kubectl: looks the call up in `table` by joined args, records every call. */
function fakeKubectl(table: Map<string, CommandWaitResult>) {
  const calls: Array<{ args: string[]; options: unknown }> = [];
  const run: NonNullable<MeshDeps['runKubectl']> = async (args, options) => {
    calls.push({ args, options });
    const res = table.get(args.join(' '));
    if (!res) throw new Error(`unexpected kubectl call: ${args.join(' ')}`);
    return res;
  };
  return { run, calls };
}

const NAMESPACES = ['default', 'keycloak', 'nextcloud', 'postgres', 'kube-system'];

/** Base deps: cluster up, Cilium installed via the flag, keycloak cert present. */
function baseDeps(overrides: Partial<MeshDeps> = {}): MeshDeps {
  return {
    probeCluster: async () => telemetry(NAMESPACES),
    getCniStatus: async () => ({ ciliumInstalled: true }),
    listKubeSystemPods: async () => [kubeSystemPod('cilium-abc')],
    getCertificates: async () => [keycloakCert()],
    getSecret: async (name, namespace) =>
      name === 'keycloak-tls' && namespace === 'keycloak' ? keycloakSecret() : null,
    now: () => NOW_MS,
    ...overrides,
  };
}

function keycloakCert(): CertificateInfo {
  return {
    name: 'keycloak-tls-cert',
    namespace: 'keycloak',
    ready: true,
    status: 'Ready',
    secretName: 'keycloak-tls',
    dnsNames: ['keycloak.example'],
    issuer: 'mesh-test-ca',
  };
}

function keycloakSecret(): {
  name: string;
  namespace: string;
  type: string;
  annotations: Record<string, string>;
  labels: Record<string, string>;
  ownerKinds: string[];
  dataKeys: string[];
  data: Record<string, string>;
} {
  return {
    name: 'keycloak-tls',
    namespace: 'keycloak',
    type: 'kubernetes.io/tls',
    annotations: {},
    labels: {},
    ownerKinds: [],
    dataKeys: ['tls.crt'],
    data: { 'tls.crt': TEST_CERT_B64 },
  };
}

const PODS_JSON = JSON.stringify({
  items: [
    {
      metadata: { name: 'keycloak-0', namespace: 'keycloak', labels: { app: 'keycloak' } },
      spec: {
        serviceAccountName: 'keycloak-sa',
        volumes: [{ name: 'tls', secret: { secretName: 'keycloak-tls' } }],
      },
    },
    {
      metadata: { name: 'nextcloud-abc', namespace: 'nextcloud', labels: { app: 'nextcloud' } },
      spec: {
        serviceAccountName: 'nextcloud-sa',
        volumes: [{ name: 'tls', secret: { secretName: 'nextcloud-tls' } }],
      },
    },
    {
      metadata: { name: 'orphan-pod', namespace: 'default', labels: { app: 'orphan' } },
      spec: { serviceAccountName: 'orphan-sa', volumes: [] },
    },
  ],
});

const IDENTITIES_JSON = JSON.stringify({
  items: [
    {
      metadata: { name: '123' },
      'security-labels': {
        'k8s:io.kubernetes.pod.namespace': 'keycloak',
        'k8s:io.cilium.k8s.policy.serviceaccount': 'keycloak-sa',
      },
    },
    {
      metadata: { name: '456' },
      'security-labels': {
        'k8s:io.kubernetes.pod.namespace': 'nextcloud',
        'k8s:io.cilium.k8s.policy.serviceaccount': 'nextcloud-sa',
      },
    },
  ],
});

const SERVICES_JSON = JSON.stringify({
  items: [
    {
      metadata: { name: 'keycloak', namespace: 'keycloak' },
      spec: { selector: { app: 'keycloak' }, ports: [{ name: 'https', port: 8443 }] },
    },
    {
      metadata: { name: 'postgres', namespace: 'postgres' },
      spec: { selector: { app: 'postgres' }, ports: [{ name: 'postgres', port: 5432 }] },
    },
    {
      metadata: { name: 'lonely', namespace: 'default' },
      spec: { selector: { app: 'lonely' }, ports: [{ port: 80 }] },
    },
  ],
});

const ENDPOINTS_JSON = JSON.stringify({
  items: [
    {
      metadata: { name: 'keycloak', namespace: 'keycloak' },
      subsets: [
        {
          addresses: [
            {
              ip: '10.244.0.2',
              targetRef: { kind: 'Pod', name: 'keycloak-0', namespace: 'keycloak' },
            },
          ],
          ports: [{ name: 'https', port: 8443 }],
        },
      ],
    },
    {
      metadata: { name: 'postgres', namespace: 'postgres' },
      subsets: [
        {
          addresses: [
            {
              ip: '10.244.0.3',
              targetRef: { kind: 'Pod', name: 'postgres-postgresql-0', namespace: 'postgres' },
            },
          ],
          ports: [{ name: 'postgres', port: 5432 }],
        },
      ],
    },
    { metadata: { name: 'lonely', namespace: 'default' }, subsets: [] },
  ],
});

const AUTH_POLICY_JSON = JSON.stringify({
  items: [
    {
      metadata: { name: 'keycloak-strict', namespace: 'keycloak' },
      spec: {
        endpointSelector: { matchLabels: { 'k8s:app': 'keycloak' } },
        ingress: [{ authentication: { mode: 'required' } }],
        egress: [{ authentication: { mode: 'required' } }],
      },
    },
  ],
});

const EMPTY_LIST_JSON = JSON.stringify({ items: [] });

function identityTable(): Map<string, CommandWaitResult> {
  return new Map([
    ['get pods -A -o json', okResult(PODS_JSON)],
    ['get ciliumidentities -o json', okResult(IDENTITIES_JSON)],
  ]);
}

function topologyTable(): Map<string, CommandWaitResult> {
  return new Map([
    ['get services -A -o json', okResult(SERVICES_JSON)],
    ['get endpoints -A -o json', okResult(ENDPOINTS_JSON)],
    ['get ciliumnetworkpolicies -A -o json', okResult(AUTH_POLICY_JSON)],
    ['get ciliumclusterwidenetworkpolicies -o json', okResult(EMPTY_LIST_JSON)],
  ]);
}

describe('parsePodsJson', () => {
  it('maps pods with serviceAccount and secret volumes', () => {
    const pods = parsePodsJson(JSON.parse(PODS_JSON));
    assert.equal(pods.length, 3);
    assert.equal(pods[0]?.name, 'keycloak-0');
    assert.equal(pods[0]?.serviceAccount, 'keycloak-sa');
    assert.deepEqual(pods[0]?.secretNames, ['keycloak-tls']);
    assert.deepEqual(pods[0]?.labels, { app: 'keycloak' });
    assert.deepEqual(pods[2]?.secretNames, []);
  });

  it('defaults a missing serviceAccountName to "default"', () => {
    const pods = parsePodsJson({
      items: [{ metadata: { name: 'p', namespace: 'default' }, spec: { volumes: [] } }],
    });
    assert.equal(pods[0]?.serviceAccount, 'default');
  });

  it('throws on a non-object payload and returns [] with no items', () => {
    assert.throws(() => parsePodsJson(null), /unexpected shape/);
    assert.throws(() => parsePodsJson({ items: 'x' }), /unexpected shape/);
    assert.deepEqual(parsePodsJson({}), []);
  });
});

describe('parseCiliumIdentitiesJson', () => {
  it('extracts (namespace, serviceAccount) pairs and skips label-less entries', () => {
    const refs = parseCiliumIdentitiesJson(JSON.parse(IDENTITIES_JSON));
    assert.deepEqual(refs, [
      { namespace: 'keycloak', serviceAccount: 'keycloak-sa' },
      { namespace: 'nextcloud', serviceAccount: 'nextcloud-sa' },
    ]);
    const partial = parseCiliumIdentitiesJson({
      items: [
        { metadata: { name: '1' }, 'security-labels': { 'k8s:io.kubernetes.pod.namespace': 'x' } },
        { metadata: { name: '2' }, 'security-labels': {} },
      ],
    });
    assert.deepEqual(partial, []);
  });
});

describe('parseServicesJson / parseEndpointsJson', () => {
  it('maps services with ports and selectors', () => {
    const services = parseServicesJson(JSON.parse(SERVICES_JSON));
    assert.equal(services.length, 3);
    assert.equal(services[0]?.ports[0]?.port, 8443);
    assert.equal(services[0]?.ports[0]?.name, 'https');
    assert.deepEqual(services[1]?.selector, { app: 'postgres' });
  });

  it('maps endpoints to backing pods and skips non-Pod targetRefs', () => {
    const endpoints = parseEndpointsJson({
      items: [
        {
          metadata: { name: 'svc', namespace: 'default' },
          subsets: [
            {
              addresses: [
                { ip: '10.0.0.1', targetRef: { kind: 'Pod', name: 'pod-a', namespace: 'default' } },
                { ip: '10.0.0.2' },
              ],
              ports: [{ name: 'http', port: 80 }],
            },
          ],
        },
      ],
    });
    assert.equal(endpoints[0]?.pods.length, 1);
    assert.equal(endpoints[0]?.pods[0]?.name, 'pod-a');
    assert.equal(endpoints[0]?.ports[0]?.port, 80);
  });
});

describe('parseCiliumPoliciesJson / ciliumPolicySelectsService / policyRequiresAuth', () => {
  it('detects authentication-required rules', () => {
    const policies = parseCiliumPoliciesJson(JSON.parse(AUTH_POLICY_JSON), false);
    assert.equal(policies.length, 1);
    assert.equal(policies[0]?.requiresAuth, true);
    assert.equal(policies[0]?.clusterwide, false);
    assert.deepEqual(policies[0]?.endpointSelectorLabels, { 'k8s:app': 'keycloak' });
    const plain = parseCiliumPoliciesJson(
      {
        items: [
          {
            metadata: { name: 'p', namespace: 'default' },
            spec: { endpointSelector: { matchLabels: {} }, ingress: [{}] },
          },
        ],
      },
      false
    );
    assert.equal(plain[0]?.requiresAuth, false);
  });

  it('matches a policy by service selector, namespace, and namespace label', () => {
    const policy: CiliumPolicy = {
      name: 'p',
      namespace: 'keycloak',
      clusterwide: false,
      endpointSelectorLabels: { 'k8s:app': 'keycloak' },
      requiresAuth: true,
    };
    assert.equal(ciliumPolicySelectsService(policy, 'keycloak', { app: 'keycloak' }), true);
    assert.equal(ciliumPolicySelectsService(policy, 'keycloak', { app: 'other' }), false);
    assert.equal(ciliumPolicySelectsService(policy, 'postgres', { app: 'keycloak' }), false);
    const scoped: CiliumPolicy = {
      name: 'ccnp',
      namespace: '',
      clusterwide: true,
      endpointSelectorLabels: { 'k8s:io.kubernetes.pod.namespace': 'keycloak', 'k8s:app': 'keycloak' },
      requiresAuth: true,
    };
    assert.equal(ciliumPolicySelectsService(scoped, 'keycloak', { app: 'keycloak' }), true);
    assert.equal(ciliumPolicySelectsService(scoped, 'postgres', { app: 'keycloak' }), false);
  });

  it('policyRequiresAuth needs both directions required', () => {
    const both = {
      spec: {
        ingress: [{ authentication: { mode: 'required' } }],
        egress: [{ authentication: { mode: 'required' } }],
      },
    };
    assert.equal(policyRequiresAuth(both), true);
    assert.equal(
      policyRequiresAuth({ spec: { ingress: [{ authentication: { mode: 'required' } }], egress: [{}] } }),
      false
    );
    assert.equal(policyRequiresAuth({}), false);
    assert.equal(policyRequiresAuth(null), false);
  });

  it('protocolOf maps port names and well-known ports', () => {
    assert.equal(protocolOf('https', 8443), 'HTTPS');
    assert.equal(protocolOf('grpc', 50051), 'gRPC');
    assert.equal(protocolOf(undefined, 5432), 'PostgreSQL');
    assert.equal(protocolOf(undefined, 6379), 'Redis');
    assert.equal(protocolOf(undefined, 9999), 'TCP');
    assert.equal(protocolOf('custom-port', 1234), 'custom-port');
  });
});

describe('scanMeshIdentities', () => {
  it('returns the real identity for a pod with a Cilium identity and a cert-backed secret', async () => {
    const { run, calls } = fakeKubectl(identityTable());
    const identities = await scanMeshIdentities(baseDeps({ runKubectl: run }));
    assert.equal(identities.length, 1);
    const id = identities[0];
    assert.equal(id?.podName, 'keycloak-0');
    assert.equal(id?.namespace, 'keycloak');
    assert.equal(id?.serviceAccount, 'keycloak-sa');
    assert.equal(id?.spiffeId, 'spiffe://cluster.local/ns/keycloak/sa/keycloak-sa');
    // Expected cert fields are read from the fixture PEM itself, not invented.
    assert.equal(id?.certSerial, TEST_CERT.serialNumber);
    assert.equal(id?.issuer, TEST_CERT.issuer);
    assert.equal(id?.validFrom, new Date(Date.parse(TEST_CERT.validFrom)).toISOString());
    assert.equal(id?.validTo, new Date(Date.parse(TEST_CERT.validTo)).toISOString());
    const expectedDays = Math.floor((Date.parse(TEST_CERT.validTo) - NOW_MS) / 86400000);
    assert.equal(id?.daysUntilExpiration, expectedDays);
    assert.equal(id?.status, 'VALID');
    // The module called the right real operations with the right args.
    assert.deepEqual(
      calls.map((c) => c.args.join(' ')),
      ['get pods -A -o json', 'get ciliumidentities -o json']
    );
  });

  it('omits pods with no Cilium identity and pods with no cert-backed secret', async () => {
    const { run } = fakeKubectl(identityTable());
    const identities = await scanMeshIdentities(baseDeps({ runKubectl: run }));
    assert.equal(identities.some((i) => i.podName === 'orphan-pod'), false);
    assert.equal(identities.some((i) => i.podName === 'nextcloud-abc'), false);
  });

  it('returns [] when cert-manager has no Certificates', async () => {
    const { run } = fakeKubectl(identityTable());
    const identities = await scanMeshIdentities(baseDeps({ runKubectl: run, getCertificates: async () => [] }));
    assert.deepEqual(identities, []);
  });

  it('omits a pod whose tls.crt is unparseable instead of inventing cert fields', async () => {
    const { run } = fakeKubectl(identityTable());
    const badSecret = keycloakSecret();
    badSecret.data = { 'tls.crt': Buffer.from('not a certificate', 'utf-8').toString('base64') };
    const identities = await scanMeshIdentities(
      baseDeps({ runKubectl: run, getSecret: async () => badSecret })
    );
    assert.deepEqual(identities, []);
  });

  it('throws ClusterUnavailableError with no cluster and makes no kubectl calls', async () => {
    const { run, calls } = fakeKubectl(identityTable());
    await assert.rejects(
      scanMeshIdentities(baseDeps({ probeCluster: async () => telemetry(NAMESPACES, false), runKubectl: run })),
      ClusterUnavailableError
    );
    assert.equal(calls.length, 0);
  });

  it('throws the mesh-not-installed error with no Cilium', async () => {
    const { run } = fakeKubectl(identityTable());
    await assert.rejects(
      scanMeshIdentities(
        baseDeps({
          runKubectl: run,
          getCniStatus: async () => ({ ciliumInstalled: false }),
          listKubeSystemPods: async () => [kubeSystemPod('kube-dns-abc')],
        })
      ),
      (err: unknown) => {
        assert.ok(err instanceof ClusterUnavailableError);
        assert.equal((err as Error).message, MESH_NOT_INSTALLED_MESSAGE);
        assert.match((err as Error).message, /mesh not installed/);
        return true;
      }
    );
  });

  it('trusts live Cilium pods over a false CNI flag', async () => {
    const { run } = fakeKubectl(identityTable());
    const identities = await scanMeshIdentities(
      baseDeps({
        runKubectl: run,
        getCniStatus: async () => ({ ciliumInstalled: false }),
        listKubeSystemPods: async () => [kubeSystemPod('cilium-abc')],
      })
    );
    assert.equal(identities.length, 1);
  });

  it('treats a missing ciliumidentities CRD as mesh not installed', async () => {
    const table = identityTable();
    table.set(
      'get ciliumidentities -o json',
      failResult('Error from server (NotFound): the server could not find the requested resource (get ciliumidentities)')
    );
    const { run } = fakeKubectl(table);
    await assert.rejects(
      scanMeshIdentities(baseDeps({ runKubectl: run })),
      (err: unknown) => {
        assert.ok(err instanceof ClusterUnavailableError);
        assert.equal((err as Error).message, MESH_NOT_INSTALLED_MESSAGE);
        return true;
      }
    );
  });

  it('throws ClusterUnavailableError on a kubectl connection failure', async () => {
    const table = identityTable();
    table.set(
      'get pods -A -o json',
      failResult('The connection to the server 10.0.0.1:6443 was refused')
    );
    const { run } = fakeKubectl(table);
    await assert.rejects(scanMeshIdentities(baseDeps({ runKubectl: run })), ClusterUnavailableError);
  });
});

describe('getMtlsTopology', () => {
  it('builds one edge per (Service, backing pod) with the auth verdict from Cilium policies', async () => {
    const { run, calls } = fakeKubectl(topologyTable());
    const links = await getMtlsTopology(baseDeps({ runKubectl: run }));
    assert.equal(links.length, 2);
    const keycloak = links.find((l) => l.targetWorkload === 'keycloak-0');
    assert.ok(keycloak);
    assert.equal(keycloak.id, 'link-keycloak-keycloak-keycloak-0-8443');
    assert.equal(keycloak.sourceWorkload, 'keycloak');
    assert.equal(keycloak.sourceNamespace, 'keycloak');
    assert.equal(keycloak.port, 8443);
    assert.equal(keycloak.protocol, 'HTTPS');
    assert.equal(keycloak.tlsMode, 'STRICT_MTLS');
    // Latency and cipher suite are not observable from these sources: null, not 0.
    assert.equal(keycloak.cipherSuite, null);
    assert.equal(keycloak.latencyMs, null);
    const postgres = links.find((l) => l.targetWorkload === 'postgres-postgresql-0');
    assert.ok(postgres);
    assert.equal(postgres.protocol, 'PostgreSQL');
    assert.equal(postgres.tlsMode, 'PLAINTEXT');
    assert.equal(postgres.cipherSuite, null);
    assert.equal(postgres.latencyMs, null);
    // The service with no Endpoints has no edge.
    assert.equal(links.some((l) => l.sourceWorkload === 'lonely'), false);
    assert.deepEqual(
      calls.map((c) => c.args.join(' ')).sort(),
      [
        'get ciliumclusterwidenetworkpolicies -o json',
        'get ciliumnetworkpolicies -A -o json',
        'get endpoints -A -o json',
        'get services -A -o json',
      ]
    );
  });

  it('reports PLAINTEXT everywhere when no Cilium policy requires auth', async () => {
    const table = topologyTable();
    table.set('get ciliumnetworkpolicies -A -o json', okResult(EMPTY_LIST_JSON));
    const { run } = fakeKubectl(table);
    const links = await getMtlsTopology(baseDeps({ runKubectl: run }));
    assert.equal(links.length, 2);
    assert.ok(links.every((l) => l.tlsMode === 'PLAINTEXT'));
  });

  it('returns [] when no Service has backing pods', async () => {
    const table = topologyTable();
    table.set('get endpoints -A -o json', okResult(EMPTY_LIST_JSON));
    const { run } = fakeKubectl(table);
    assert.deepEqual(await getMtlsTopology(baseDeps({ runKubectl: run })), []);
  });

  it('throws ClusterUnavailableError with no cluster', async () => {
    const { run } = fakeKubectl(topologyTable());
    await assert.rejects(
      getMtlsTopology(baseDeps({ probeCluster: async () => telemetry(NAMESPACES, false), runKubectl: run })),
      ClusterUnavailableError
    );
  });

  it('throws the mesh-not-installed error with no Cilium', async () => {
    const { run } = fakeKubectl(topologyTable());
    await assert.rejects(
      getMtlsTopology(
        baseDeps({
          runKubectl: run,
          getCniStatus: async () => ({ ciliumInstalled: false }),
          listKubeSystemPods: async () => [],
        })
      ),
      (err: unknown) => {
        assert.ok(err instanceof ClusterUnavailableError);
        assert.equal((err as Error).message, MESH_NOT_INSTALLED_MESSAGE);
        return true;
      }
    );
  });
});

describe('buildStrictMtlsManifest', () => {
  it('builds the auth-required CiliumClusterwideNetworkPolicy as an object', () => {
    const doc = parseYaml<Record<string, unknown>>(buildStrictMtlsManifest('payments'));
    assert.equal(doc.kind, 'CiliumClusterwideNetworkPolicy');
    const metadata = doc.metadata as Record<string, unknown>;
    assert.equal(metadata.name, 'strict-mtls-payments');
    const spec = doc.spec as Record<string, unknown>;
    const selector = spec.endpointSelector as Record<string, unknown>;
    const matchLabels = selector.matchLabels as Record<string, unknown>;
    assert.equal(matchLabels['k8s:io.kubernetes.pod.namespace'], 'payments');
  });
});

describe('enforceStrictMtls', () => {
  function enforceTable(): Map<string, CommandWaitResult> {
    const policy = {
      metadata: { name: 'strict-mtls-nextcloud' },
      spec: {
        endpointSelector: { matchLabels: { 'k8s:io.kubernetes.pod.namespace': 'nextcloud' } },
        ingress: [{ authentication: { mode: 'required' } }],
        egress: [{ authentication: { mode: 'required' } }],
      },
    };
    // The re-read lists clusterwide policies and filters in TS
    // (the policy name is request-derived, so it never appears in
    // kubectl argv).
    return new Map([
      ['apply -f -', okResult('ciliumclusterwidenetworkpolicy.cilium.io/strict-mtls-nextcloud created\n')],
      ['get ciliumclusterwidenetworkpolicies -o json', okResult(JSON.stringify({ items: [policy] }))],
    ]);
  }

  it('applies the policy over stdin and verifies by re-reading it', async () => {
    const { run, calls } = fakeKubectl(enforceTable());
    const result = await enforceStrictMtls('nextcloud', baseDeps({ runKubectl: run }));
    assert.equal(result.success, true);
    assert.equal(result.namespace, 'nextcloud');
    assert.match(result.message, /verified/);
    // The manifest travelled over stdin (options.input), never argv.
    const applyCall = calls.find((c) => c.args.join(' ') === 'apply -f -');
    assert.ok(applyCall);
    const input = (applyCall.options as { input?: unknown }).input;
    assert.equal(typeof input, 'string');
    const doc = parseYaml<Record<string, unknown>>(input as string);
    assert.equal(doc.kind, 'CiliumClusterwideNetworkPolicy');
    assert.equal((doc.metadata as Record<string, unknown>).name, 'strict-mtls-nextcloud');
    // Apply happened before the verifying re-read.
    const applyIdx = calls.findIndex((c) => c.args.join(' ') === 'apply -f -');
    const readIdx = calls.findIndex((c) => c.args[0] === 'get');
    assert.ok(applyIdx >= 0 && readIdx > applyIdx);
    // The re-read is a cluster-wide list: the policy name (built from
    // the request namespace) never appears in kubectl argv.
    const readCall = calls[readIdx];
    assert.deepEqual(readCall?.args, ['get', 'ciliumclusterwidenetworkpolicies', '-o', 'json']);
  });

  it('returns success:false for an unknown namespace and applies nothing', async () => {
    const { run, calls } = fakeKubectl(enforceTable());
    const result = await enforceStrictMtls('no-such-ns', baseDeps({ runKubectl: run }));
    assert.equal(result.success, false);
    assert.equal(result.namespace, 'no-such-ns');
    assert.match(result.message, /does not exist/);
    assert.equal(calls.some((c) => c.args.join(' ') === 'apply -f -'), false);
  });

  it('throws when the apply fails', async () => {
    const table = enforceTable();
    table.set('apply -f -', failResult('Error from server (Forbidden): ciliumclusterwidenetworkpolicies is forbidden'));
    const { run } = fakeKubectl(table);
    await assert.rejects(enforceStrictMtls('nextcloud', baseDeps({ runKubectl: run })), /kubectl apply/);
  });

  it('throws when the re-read policy does not require authentication', async () => {
    const table = enforceTable();
    table.set(
      'get ciliumclusterwidenetworkpolicies -o json',
      okResult(
        JSON.stringify({
          items: [
            {
              metadata: { name: 'strict-mtls-nextcloud' },
              spec: { ingress: [{}], egress: [{}] },
            },
          ],
        })
      )
    );
    const { run } = fakeKubectl(table);
    await assert.rejects(enforceStrictMtls('nextcloud', baseDeps({ runKubectl: run })), /unverified/);
  });

  it('throws ClusterUnavailableError with no cluster and with no Cilium', async () => {
    const { run } = fakeKubectl(enforceTable());
    await assert.rejects(
      enforceStrictMtls('nextcloud', baseDeps({ probeCluster: async () => telemetry(NAMESPACES, false), runKubectl: run })),
      ClusterUnavailableError
    );
    const { run: run2 } = fakeKubectl(enforceTable());
    await assert.rejects(
      enforceStrictMtls(
        'nextcloud',
        baseDeps({
          runKubectl: run2,
          getCniStatus: async () => ({ ciliumInstalled: false }),
          listKubeSystemPods: async () => [],
        })
      ),
      (err: unknown) => {
        assert.ok(err instanceof ClusterUnavailableError);
        assert.equal((err as Error).message, MESH_NOT_INSTALLED_MESSAGE);
        return true;
      }
    );
  });
});
