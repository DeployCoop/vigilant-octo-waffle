/**
 * Mesh studio (Phase 2) — REAL Cilium/SPIFFE state, no fabrication.
 *
 * The old implementation returned five hardcoded SPIFFE identities
 * (invented cert serials, issuer "Cilium / SPIRE Intermediate CA"),
 * four hardcoded links, and an `enforceStrictMtls` that only added to
 * an in-memory Set and returned a manifest string — never applying
 * anything — while the topology then read the same Set, so the UI
 * "confirmed" its own fiction. This version reads everything from the
 * cluster and throws ClusterUnavailableError (the route maps it to
 * 503) when the cluster is down or Cilium is not installed, instead
 * of inventing data.
 *
 * Sources (all real, all read-only except the enforcement apply):
 * - Cilium detection: the `k3s/addons.ts` CNI flag
 *   (`getK3sCniStatus().ciliumInstalled` — the flag `src/k3s_cni.sh
 *   status --json` reports), corroborated by Cilium pods Running in
 *   `kube-system`. The flag fails to `false` when its script fails, so
 *   a live Cilium DaemonSet is trusted over a `false` flag; both
 *   absent means "mesh not installed".
 * - Identities: pods from `kubectl get pods -A -o json` (the
 *   K8sClient PodInfo carries no serviceAccount, so the client list
 *   cannot build SPIFFE IDs), joined to `kubectl get
 *   ciliumidentities -o json` (a pod only counts when Cilium actually
 *   assigned its (namespace, serviceAccount) an identity) and to
 *   cert-manager Certificates (existing `K8sClient.getCertificates()`).
 *   The certificate fields come from the real x509 in the
 *   Certificate's Secret (`tls.crt`, parsed in memory only — the
 *   secretops precedent; values are never logged, persisted, or
 *   returned beyond the parsed fields). A pod with no Cilium identity
 *   or no cert-backed secret volume is omitted, never invented.
 *   The SPIFFE ID is Cilium's documented workload format
 *   (`spiffe://cluster.local/ns/<ns>/sa/<sa>`), derived from the
 *   pod's real namespace + serviceAccount.
 * - Topology: one edge per (Service, backing pod) from `kubectl get
 *   services -A -o json` + `kubectl get endpoints -A -o json`. The
 *   edge means "traffic to this Service reaches this pod". Its
 *   `tlsMode` comes from the Cilium policy CRs (`kubectl get
 *   ciliumnetworkpolicies -A -o json` /
 *   `ciliumclusterwidenetworkpolicies -o json`): STRICT_MTLS only
 *   when a policy selecting the Service's pods carries an
 *   authentication rule with mode `required`; otherwise PLAINTEXT
 *   (no mTLS enforcement is observable). Stock NetworkPolicies
 *   (`scanNetworkPolicies`) carry no authentication/mTLS signal, so
 *   they are not consulted here — the eBPF inspection is the place
 *   that evaluates them (allow/deny), and this module reuses its
 *   pattern (injectable seams, fail-closed) rather than its output.
 * - Enforcement: the generated CiliumClusterwideNetworkPolicy is
 *   really applied (`kubectl apply -f -` over stdin, the hardened
 *   executor path) and verified by re-reading the policy back and
 *   checking its authentication requirement before success is
 *   reported. A namespace that does not exist on the cluster returns
 *   `{success: false}` and nothing is applied.
 *
 * Honest limits, by field:
 * - `TlsConnectionLink.cipherSuite` is null: no cipher suite is
 *   observable from Services/Endpoints/policy CRs.
 * - `TlsConnectionLink.latencyMs` is null: no handshake latency is
 *   observable from them either.
 * - `tlsMode` reflects the TARGET pods' ingress authentication
 *   requirement only. Egress authentication on callers is not
 *   evaluated (the edge's source is a Service, not a pod), and
 *   policies using `matchExpressions` (instead of `matchLabels`) are
 *   not evaluated — their auth requirement is not credited.
 * - `WorkloadIdentity.status` is EXPIRING_SOON within 30 days of
 *   `notAfter` (the old fiction used 4 days for one record and no
 *   rule at all; 30 days is the stated threshold now).
 *
 * kubectl is invoked only through the hardened executor
 * (`processManager.runCommandAndWait`); the argv policy in
 * `executor.ts` already permits `get` and `apply` and bans
 * `exec`/`cp`/`port-forward`/`--server`, so no executor change was
 * needed. `apply -f -` carries the manifest over stdin, never argv.
 *
 * Injectable seams (Batch C pattern): defaults hit the real cluster;
 * tests pass fakes. `runKubectl` must behave like
 * `processManager.runCommandAndWait` (a CommandWaitResult).
 */
import { X509Certificate } from 'node:crypto';
import { processManager, type CommandWaitResult, type RunCommandOptions } from './executor.js';
import { ClusterUnavailableError } from './errors.js';
import { K8sClient, type CertificateInfo, type ClusterTelemetry, type PodInfo, type SecretDetail } from './k8s.js';
import { getK3sCniStatus } from './k3s/addons.js';
import { findProjectRoot } from './config.js';
import { stringifyYaml } from './yaml.js';

export interface WorkloadIdentity {
  podName: string;
  namespace: string;
  serviceAccount: string;
  spiffeId: string;
  certSerial: string;
  issuer: string;
  validFrom: string;
  validTo: string;
  daysUntilExpiration: number;
  status: 'VALID' | 'EXPIRING_SOON' | 'EXPIRED';
}

export interface TlsConnectionLink {
  id: string;
  sourceWorkload: string;
  sourceNamespace: string;
  targetWorkload: string;
  targetNamespace: string;
  port: number;
  protocol: string;
  tlsMode: 'STRICT_MTLS' | 'PERMISSIVE_TLS' | 'PLAINTEXT';
  /** Null: no cipher suite is observable from Services/Endpoints/policy CRs. */
  cipherSuite: string | null;
  /** Null: no handshake latency is observable from Services/Endpoints/policy CRs. */
  latencyMs: number | null;
}

/** Thrown (as ClusterUnavailableError) when Cilium is not installed. */
export const MESH_NOT_INSTALLED_MESSAGE =
  'Cilium mesh not installed on this cluster: no Cilium pods are running in kube-system. ' +
  'Install Cilium first: ./src/k3s_cni.sh install cilium';

/** Days before expiry at which an identity counts as EXPIRING_SOON. */
export const IDENTITY_EXPIRING_SOON_DAYS = 30;

/** Injectable seams for the mesh studio (Batch C pattern). */
export interface MeshDeps {
  /** Cluster probe (default: new K8sClient().getTelemetry()). */
  probeCluster?: () => Promise<ClusterTelemetry>;
  /** CNI flag (default: getK3sCniStatus(findProjectRoot())). */
  getCniStatus?: () => Promise<{ ciliumInstalled: boolean }>;
  /** List pods in kube-system (default: new K8sClient().getPods('kube-system')). */
  listKubeSystemPods?: () => Promise<PodInfo[]>;
  /** cert-manager Certificates (default: new K8sClient().getCertificates()). */
  getCertificates?: () => Promise<CertificateInfo[]>;
  /** Read one Secret (default: new K8sClient().getSecret(name, namespace)). */
  getSecret?: (name: string, namespace: string) => Promise<SecretDetail | null>;
  /** Run kubectl (default: processManager.runCommandAndWait). */
  runKubectl?: (args: string[], options: RunCommandOptions) => Promise<CommandWaitResult>;
  /** Project root for kubectl's cwd (default: findProjectRoot()). */
  projectRoot?: string;
  /** Clock (default: Date.now). */
  now?: () => number;
}

type RunKubectlFn = NonNullable<MeshDeps['runKubectl']>;

function defaultProbeCluster(): Promise<ClusterTelemetry> {
  return new K8sClient().getTelemetry();
}

function defaultGetCniStatus(): Promise<{ ciliumInstalled: boolean }> {
  return getK3sCniStatus(findProjectRoot());
}

function defaultListKubeSystemPods(): Promise<PodInfo[]> {
  return new K8sClient().getPods('kube-system');
}

function defaultGetCertificates(): Promise<CertificateInfo[]> {
  return new K8sClient().getCertificates();
}

function defaultGetSecret(name: string, namespace: string): Promise<SecretDetail | null> {
  return new K8sClient().getSecret(name, namespace);
}

function defaultRunKubectl(
  args: string[],
  options: RunCommandOptions
): Promise<CommandWaitResult> {
  return processManager.runCommandAndWait('kubectl', args, options);
}

/** kubectl stderr that means "the API server cannot be reached". */
function isClusterConnectionError(stderr: string): boolean {
  return /connection refused|did not respond|no such host|The connection to the server|i\/o timeout|context deadline exceeded|unable to connect/i.test(
    stderr
  );
}

/** kubectl stderr that means "the resource (or its CRD) does not exist". */
function isKubectlNotFound(stderr: string): boolean {
  return /\(NotFound\)|not found|the server could not find the requested resource/i.test(stderr);
}

/**
 * Run `kubectl <args>` and parse stdout as JSON. Connection failures
 * become ClusterUnavailableError (503 at the route); a missing
 * resource/CRD returns null when `allowNotFound` is set, and any other
 * failure becomes a plain Error carrying the stderr detail. Unparseable
 * stdout throws — a garbage answer is never treated as an empty list.
 */
async function kubectlGetJson(
  args: string[],
  run: RunKubectlFn,
  projectRoot: string,
  options: { allowNotFound?: boolean } = {}
): Promise<unknown> {
  let res: CommandWaitResult;
  try {
    res = await run(args, { cwd: projectRoot, cwdRoot: projectRoot, persist: false, timeoutMs: 30000 });
  } catch (err) {
    throw new Error(`kubectl ${args.join(' ')} failed to run: ${err instanceof Error ? err.message : String(err)}`, {
      cause: err,
    });
  }
  if (res.code !== 0) {
    const stderr = (res.stderr || res.stdout || '').trim();
    if (isClusterConnectionError(stderr)) throw new ClusterUnavailableError();
    if (isKubectlNotFound(stderr)) {
      if (options.allowNotFound) return null;
      throw new Error(
        `kubectl ${args.join(' ')} failed: resource not found: ${stderr.slice(0, 300)}`
      );
    }
    throw new Error(
      `kubectl ${args.join(' ')} failed: ${stderr.slice(0, 500) || `exit ${res.code}`}`
    );
  }
  try {
    return JSON.parse(res.stdout) as unknown;
  } catch {
    throw new Error(`kubectl ${args.join(' ')} returned unparseable JSON.`);
  }
}

/** Probe the cluster, then require Cilium. Returns the telemetry (its namespace list gates enforcement). */
async function requireMesh(deps: MeshDeps): Promise<ClusterTelemetry> {
  const probeCluster = deps.probeCluster ?? defaultProbeCluster;
  const telemetry = await probeCluster();
  if (!telemetry.isConnected) {
    throw new ClusterUnavailableError();
  }
  const getCniStatus = deps.getCniStatus ?? defaultGetCniStatus;
  const listKubeSystemPods = deps.listKubeSystemPods ?? defaultListKubeSystemPods;
  const [flag, kubeSystemPods] = await Promise.all([
    getCniStatus().catch(() => ({ ciliumInstalled: false })),
    listKubeSystemPods().catch(() => [] as PodInfo[]),
  ]);
  // The CNI flag fails to `false` when its script fails, so a live
  // Cilium DaemonSet is trusted over a `false` flag (the same check
  // `src/k3s_cni.sh status` performs: cilium pods Running).
  const ciliumPodsRunning = kubeSystemPods.some(
    (p) => p.name.startsWith('cilium-') && p.status === 'Running'
  );
  if (!flag.ciliumInstalled && !ciliumPodsRunning) {
    throw new ClusterUnavailableError(MESH_NOT_INSTALLED_MESSAGE);
  }
  return telemetry;
}

// --- kubectl JSON shapes ----------------------------------------------------

function itemsOf(value: unknown): Array<Record<string, unknown>> {
  if (!value || typeof value !== 'object') {
    throw new Error('kubectl returned JSON in an unexpected shape (expected an object with an items list).');
  }
  const items = (value as { items?: unknown }).items;
  if (items === undefined) return [];
  if (!Array.isArray(items)) {
    throw new Error('kubectl returned JSON in an unexpected shape (items is not a list).');
  }
  return items.filter((i): i is Record<string, unknown> => !!i && typeof i === 'object');
}

function strRecord(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object') return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof v === 'string') out[k] = v;
  }
  return out;
}

function metaOf(item: Record<string, unknown>): { name: string; namespace: string } {
  const meta = (item.metadata ?? {}) as Record<string, unknown>;
  return {
    name: typeof meta.name === 'string' ? meta.name : '',
    namespace: typeof meta.namespace === 'string' ? meta.namespace : '',
  };
}

/** One pod, with the fields the identity join needs (PodInfo has none of the last three). */
export interface MeshPod {
  name: string;
  namespace: string;
  serviceAccount: string;
  labels: Record<string, string>;
  /** Names of Secrets mounted as volumes (direct `secret:` volumes only). */
  secretNames: string[];
}

/** Parse `kubectl get pods -A -o json` into MeshPods. */
export function parsePodsJson(value: unknown): MeshPod[] {
  return itemsOf(value).map((item) => {
    const { name, namespace } = metaOf(item);
    const spec = (item.spec ?? {}) as Record<string, unknown>;
    const serviceAccount =
      typeof spec.serviceAccountName === 'string'
        ? spec.serviceAccountName
        : typeof spec.serviceAccount === 'string'
          ? spec.serviceAccount
          : 'default';
    const volumes = Array.isArray(spec.volumes) ? spec.volumes : [];
    const secretNames: string[] = [];
    for (const volume of volumes) {
      if (!volume || typeof volume !== 'object') continue;
      const secret = (volume as Record<string, unknown>).secret as Record<string, unknown> | undefined;
      if (secret && typeof secret.secretName === 'string' && secret.secretName) {
        secretNames.push(secret.secretName);
      }
    }
    return {
      name,
      namespace,
      serviceAccount,
      labels: strRecord((item.metadata as Record<string, unknown> | undefined)?.labels),
      secretNames,
    };
  });
}

/** One Cilium identity: the (namespace, serviceAccount) Cilium assigned an identity to. */
export interface CiliumIdentityRef {
  namespace: string;
  serviceAccount: string;
}

/** Parse `kubectl get ciliumidentities -o json` into identity refs. */
export function parseCiliumIdentitiesJson(value: unknown): CiliumIdentityRef[] {
  const refs: CiliumIdentityRef[] = [];
  for (const item of itemsOf(value)) {
    const labels = strRecord(
      (item as Record<string, unknown>)['security-labels'] ??
        (item as Record<string, unknown>).securityLabels
    );
    const namespace = labels['k8s:io.kubernetes.pod.namespace'];
    const serviceAccount = labels['k8s:io.cilium.k8s.policy.serviceaccount'];
    if (namespace && serviceAccount) refs.push({ namespace, serviceAccount });
  }
  return refs;
}

/** One Service, with the ports and selector the topology needs. */
export interface MeshService {
  name: string;
  namespace: string;
  ports: Array<{ port: number; name?: string }>;
  selector: Record<string, string>;
}

/** Parse `kubectl get services -A -o json` into MeshServices. */
export function parseServicesJson(value: unknown): MeshService[] {
  return itemsOf(value).map((item) => {
    const { name, namespace } = metaOf(item);
    const spec = (item.spec ?? {}) as Record<string, unknown>;
    const ports: MeshService['ports'] = [];
    if (Array.isArray(spec.ports)) {
      for (const p of spec.ports) {
        if (!p || typeof p !== 'object') continue;
        const port = (p as Record<string, unknown>).port;
        if (typeof port !== 'number') continue;
        const entry: { port: number; name?: string } = { port };
        const portName = (p as Record<string, unknown>).name;
        if (typeof portName === 'string' && portName) entry.name = portName;
        ports.push(entry);
      }
    }
    return { name, namespace, ports, selector: strRecord(spec.selector) };
  });
}

/** One Endpoints object: the pods backing a Service, per port. */
export interface MeshEndpoint {
  serviceName: string;
  namespace: string;
  pods: Array<{ name: string; namespace: string }>;
  ports: Array<{ port: number; name?: string }>;
}

/** Parse `kubectl get endpoints -A -o json` into MeshEndpoints. */
export function parseEndpointsJson(value: unknown): MeshEndpoint[] {
  return itemsOf(value).map((item) => {
    const { name, namespace } = metaOf(item);
    const pods: MeshEndpoint['pods'] = [];
    const ports: MeshEndpoint['ports'] = [];
    const subsets = Array.isArray(item.subsets) ? item.subsets : [];
    for (const subset of subsets) {
      if (!subset || typeof subset !== 'object') continue;
      const sub = subset as Record<string, unknown>;
      if (Array.isArray(sub.addresses)) {
        for (const address of sub.addresses) {
          if (!address || typeof address !== 'object') continue;
          const targetRef = (address as Record<string, unknown>).targetRef as
            | Record<string, unknown>
            | undefined;
          if (targetRef?.kind === 'Pod' && typeof targetRef.name === 'string' && targetRef.name) {
            pods.push({
              name: targetRef.name,
              namespace:
                typeof targetRef.namespace === 'string' && targetRef.namespace
                  ? targetRef.namespace
                  : namespace,
            });
          }
        }
      }
      if (Array.isArray(sub.ports)) {
        for (const p of sub.ports) {
          if (!p || typeof p !== 'object') continue;
          const port = (p as Record<string, unknown>).port;
          if (typeof port !== 'number') continue;
          const entry: { port: number; name?: string } = { port };
          const portName = (p as Record<string, unknown>).name;
          if (typeof portName === 'string' && portName) entry.name = portName;
          ports.push(entry);
        }
      }
    }
    return { serviceName: name, namespace, pods, ports };
  });
}

/** One Cilium (Clusterwide)NetworkPolicy, reduced to its auth verdict + selector. */
export interface CiliumPolicy {
  name: string;
  namespace: string;
  clusterwide: boolean;
  /** matchLabels only — policies using matchExpressions are not evaluated (see header). */
  endpointSelectorLabels: Record<string, string>;
  /** True when any ingress/egress rule carries authentication mode `required`. */
  requiresAuth: boolean;
}

/** Parse `kubectl get ciliumnetworkpolicies|ciliumclusterwidenetworkpolicies -o json`. */
export function parseCiliumPoliciesJson(value: unknown, clusterwide: boolean): CiliumPolicy[] {
  return itemsOf(value).map((item) => {
    const { name, namespace } = metaOf(item);
    const spec = (item.spec ?? {}) as Record<string, unknown>;
    const selector = (spec.endpointSelector ?? {}) as Record<string, unknown>;
    const endpointSelectorLabels = strRecord(selector.matchLabels);
    let requiresAuth = false;
    for (const direction of ['ingress', 'egress'] as const) {
      const rules = spec[direction];
      if (!Array.isArray(rules)) continue;
      for (const rule of rules) {
        if (!rule || typeof rule !== 'object') continue;
        const auth = (rule as Record<string, unknown>).authentication as
          | Record<string, unknown>
          | undefined;
        if (auth?.mode === 'required') requiresAuth = true;
      }
    }
    return { name, namespace, clusterwide, endpointSelectorLabels, requiresAuth };
  });
}

/**
 * Does a Cilium policy select the pods behind a Service in `namespace`
 * with selector `selector`? The policy's matchLabels (minus the
 * namespace-scoping label) must all be present with equal values in
 * the Service selector — the same pods the Service selects. A policy
 * in another namespace never selects them; a clusterwide policy with
 * a namespace label only selects its own namespace.
 */
export function ciliumPolicySelectsService(
  policy: CiliumPolicy,
  namespace: string,
  selector: Record<string, string>
): boolean {
  if (!policy.clusterwide && policy.namespace !== namespace) return false;
  const labels = policy.endpointSelectorLabels;
  const nsLabel = labels['k8s:io.kubernetes.pod.namespace'];
  if (nsLabel !== undefined && nsLabel !== namespace) return false;
  for (const [key, value] of Object.entries(labels)) {
    if (key === 'k8s:io.kubernetes.pod.namespace') continue;
    // Cilium prefixes Kubernetes labels with `k8s:`; Service
    // selectors carry the bare label name.
    const selectorKey = key.startsWith('k8s:') ? key.slice(4) : key;
    if (selector[selectorKey] !== value) return false;
  }
  return true;
}

// --- identities -------------------------------------------------------------

/** Parse a Secret's tls.crt into the identity's certificate fields. Null when absent/unparseable — never invented. */
async function parseSecretCert(
  secretName: string,
  namespace: string,
  getSecret: NonNullable<MeshDeps['getSecret']>
): Promise<{ certSerial: string; issuer: string; validFrom: string; validTo: string } | null> {
  let secret: SecretDetail | null;
  try {
    secret = await getSecret(secretName, namespace);
  } catch {
    return null;
  }
  if (!secret) return null;
  const b64 = secret.data?.['tls.crt'];
  if (!b64) return null;
  let pem: string;
  try {
    pem = Buffer.from(b64, 'base64').toString('utf-8');
  } catch {
    return null;
  }
  if (!pem.includes('-----BEGIN CERTIFICATE-----')) return null;
  let cert: X509Certificate;
  try {
    cert = new X509Certificate(pem);
  } catch {
    return null;
  }
  const validFromMs = Date.parse(cert.validFrom);
  const validToMs = Date.parse(cert.validTo);
  if (!Number.isFinite(validFromMs) || !Number.isFinite(validToMs)) return null;
  return {
    certSerial: cert.serialNumber,
    issuer: cert.issuer,
    validFrom: new Date(validFromMs).toISOString(),
    validTo: new Date(validToMs).toISOString(),
  };
}

export async function scanMeshIdentities(deps: MeshDeps = {}): Promise<WorkloadIdentity[]> {
  await requireMesh(deps);
  const run = deps.runKubectl ?? defaultRunKubectl;
  const projectRoot = deps.projectRoot ?? findProjectRoot();
  const nowMs = (deps.now ?? Date.now)();

  // Pods via kubectl: PodInfo carries no serviceAccount, so the client
  // list cannot build SPIFFE IDs.
  const pods = parsePodsJson(
    await kubectlGetJson(['get', 'pods', '-A', '-o', 'json'], run, projectRoot)
  );

  // Cilium identities: a pod only counts when Cilium actually assigned
  // its (namespace, serviceAccount) an identity. A missing CRD means
  // the mesh data plane is not there at all.
  const identitiesJson = await kubectlGetJson(['get', 'ciliumidentities', '-o', 'json'], run, projectRoot, {
    allowNotFound: true,
  });
  if (identitiesJson === null) {
    throw new ClusterUnavailableError(MESH_NOT_INSTALLED_MESSAGE);
  }
  const identitySet = new Set(
    parseCiliumIdentitiesJson(identitiesJson).map((r) => `${r.namespace}/${r.serviceAccount}`)
  );

  // cert-manager Certificates, for the secret join (existing client method).
  const getCertificates = deps.getCertificates ?? defaultGetCertificates;
  const certificates = await getCertificates();
  const certBySecret = new Map<string, CertificateInfo>();
  for (const cert of certificates) {
    if (cert.secretName) certBySecret.set(`${cert.namespace}/${cert.secretName}`, cert);
  }

  const getSecret = deps.getSecret ?? defaultGetSecret;
  const parsedBySecret = new Map<
    string,
    { certSerial: string; issuer: string; validFrom: string; validTo: string } | null
  >();
  const identities: WorkloadIdentity[] = [];
  for (const pod of pods) {
    if (!identitySet.has(`${pod.namespace}/${pod.serviceAccount}`)) continue;
    // First secret volume backed by a cert-manager Certificate.
    let certSecret: string | undefined;
    for (const secretName of pod.secretNames) {
      if (certBySecret.has(`${pod.namespace}/${secretName}`)) {
        certSecret = secretName;
        break;
      }
    }
    if (!certSecret) continue;
    const cacheKey = `${pod.namespace}/${certSecret}`;
    let parsed = parsedBySecret.get(cacheKey);
    if (parsed === undefined) {
      parsed = await parseSecretCert(certSecret, pod.namespace, getSecret);
      parsedBySecret.set(cacheKey, parsed);
    }
    if (!parsed) continue;
    const daysUntilExpiration = Math.floor(
      (Date.parse(parsed.validTo) - nowMs) / 86400000
    );
    const status =
      daysUntilExpiration < 0
        ? 'EXPIRED'
        : daysUntilExpiration <= IDENTITY_EXPIRING_SOON_DAYS
          ? 'EXPIRING_SOON'
          : 'VALID';
    identities.push({
      podName: pod.name,
      namespace: pod.namespace,
      serviceAccount: pod.serviceAccount,
      spiffeId: `spiffe://cluster.local/ns/${pod.namespace}/sa/${pod.serviceAccount}`,
      certSerial: parsed.certSerial,
      issuer: parsed.issuer,
      validFrom: parsed.validFrom,
      validTo: parsed.validTo,
      daysUntilExpiration,
      status,
    });
  }
  return identities;
}

// --- topology ---------------------------------------------------------------

/** Protocol label for a port: the port name when it names one, else a well-known-port mapping. */
export function protocolOf(portName: string | undefined, port: number): string {
  const name = (portName || '').toLowerCase();
  if (name) {
    if (name.includes('grpc')) return 'gRPC';
    if (name.includes('https')) return 'HTTPS';
    if (name.includes('http')) return 'HTTP';
    if (name.includes('postgres')) return 'PostgreSQL';
    if (name.includes('redis')) return 'Redis';
    if (name.includes('dns')) return 'DNS';
    if (name.includes('mysql')) return 'MySQL';
    return portName ?? 'TCP';
  }
  switch (port) {
    case 5432:
      return 'PostgreSQL';
    case 6379:
      return 'Redis';
    case 53:
      return 'DNS';
    case 443:
    case 8443:
      return 'HTTPS';
    case 80:
    case 8080:
      return 'HTTP';
    default:
      return 'TCP';
  }
}

export async function getMtlsTopology(deps: MeshDeps = {}): Promise<TlsConnectionLink[]> {
  await requireMesh(deps);
  const run = deps.runKubectl ?? defaultRunKubectl;
  const projectRoot = deps.projectRoot ?? findProjectRoot();

  const [servicesJson, endpointsJson, cnpJson, ccnpJson] = await Promise.all([
    kubectlGetJson(['get', 'services', '-A', '-o', 'json'], run, projectRoot),
    kubectlGetJson(['get', 'endpoints', '-A', '-o', 'json'], run, projectRoot),
    kubectlGetJson(['get', 'ciliumnetworkpolicies', '-A', '-o', 'json'], run, projectRoot, {
      allowNotFound: true,
    }),
    kubectlGetJson(['get', 'ciliumclusterwidenetworkpolicies', '-o', 'json'], run, projectRoot, {
      allowNotFound: true,
    }),
  ]);
  const services = parseServicesJson(servicesJson);
  const endpoints = parseEndpointsJson(endpointsJson);
  const policies: CiliumPolicy[] = [
    ...parseCiliumPoliciesJson(cnpJson ?? { items: [] }, false),
    ...parseCiliumPoliciesJson(ccnpJson ?? { items: [] }, true),
  ];
  const endpointsByService = new Map<string, MeshEndpoint>();
  for (const endpoint of endpoints) {
    endpointsByService.set(`${endpoint.namespace}/${endpoint.serviceName}`, endpoint);
  }

  const links = new Map<string, TlsConnectionLink>();
  for (const service of services) {
    const endpoint = endpointsByService.get(`${service.namespace}/${service.name}`);
    if (!endpoint || endpoint.pods.length === 0) continue;
    const strict = policies.some(
      (policy) =>
        policy.requiresAuth &&
        ciliumPolicySelectsService(policy, service.namespace, service.selector)
    );
    const servicePortNames = new Map<number, string>();
    for (const p of service.ports) {
      if (p.name) servicePortNames.set(p.port, p.name);
    }
    for (const pod of endpoint.pods) {
      const ports = endpoint.ports.length > 0 ? endpoint.ports : service.ports;
      for (const p of ports) {
        const id = `link-${service.namespace}-${service.name}-${pod.name}-${p.port}`;
        if (links.has(id)) continue;
        links.set(id, {
          id,
          sourceWorkload: service.name,
          sourceNamespace: service.namespace,
          targetWorkload: pod.name,
          targetNamespace: pod.namespace,
          port: p.port,
          protocol: protocolOf(p.name ?? servicePortNames.get(p.port), p.port),
          tlsMode: strict ? 'STRICT_MTLS' : 'PLAINTEXT',
          cipherSuite: null,
          latencyMs: null,
        });
      }
    }
  }
  return [...links.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

// --- enforcement ------------------------------------------------------------

/** Build the strict-mTLS CiliumClusterwideNetworkPolicy manifest for a namespace (pure; C6-tested). */
export function buildStrictMtlsManifest(namespace: string): string {
  // C6: build the policy as an object and serialize it — the namespace can
  // no longer break out of the YAML structure (a newline in `namespace`
  // used to inject arbitrary fields). The route validates it as a label.
  // The `k8s:io.kubernetes.pod.namespace` key is quoted by the serializer.
  return stringifyYaml({
    apiVersion: 'security.cilium.io/v1',
    kind: 'CiliumClusterwideNetworkPolicy',
    metadata: { name: `strict-mtls-${namespace}` },
    spec: {
      endpointSelector: {
        matchLabels: { 'k8s:io.kubernetes.pod.namespace': namespace },
      },
      ingress: [{ authentication: { mode: 'required' } }],
      egress: [{ authentication: { mode: 'required' } }],
    },
  });
}

/** Does a re-read CiliumClusterwideNetworkPolicy require authentication on both directions? */
export function policyRequiresAuth(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const spec = (value as { spec?: unknown }).spec;
  if (!spec || typeof spec !== 'object') return false;
  for (const direction of ['ingress', 'egress'] as const) {
    const rules = (spec as Record<string, unknown>)[direction];
    if (!Array.isArray(rules)) return false;
    const required = rules.some((rule) => {
      if (!rule || typeof rule !== 'object') return false;
      const auth = (rule as Record<string, unknown>).authentication as
        | Record<string, unknown>
        | undefined;
      return auth?.mode === 'required';
    });
    if (!required) return false;
  }
  return true;
}

export async function enforceStrictMtls(
  namespace: string,
  deps: MeshDeps = {}
): Promise<{ success: boolean; namespace: string; manifest: string; message: string }> {
  const manifest = buildStrictMtlsManifest(namespace);
  const telemetry = await requireMesh(deps);
  if (!telemetry.namespaces.includes(namespace)) {
    return {
      success: false,
      namespace,
      manifest,
      message: `Namespace ${namespace} does not exist on this cluster; nothing was enforced.`,
    };
  }

  const run = deps.runKubectl ?? defaultRunKubectl;
  const projectRoot = deps.projectRoot ?? findProjectRoot();

  const applied = await run(['apply', '-f', '-'], {
    cwd: projectRoot, cwdRoot: projectRoot,
    input: manifest,
    timeoutMs: 30000,
  });
  if (applied.code !== 0) {
    const stderr = (applied.stderr || applied.stdout || '').trim();
    if (isClusterConnectionError(stderr)) throw new ClusterUnavailableError();
    throw new Error(
      `kubectl apply strict-mTLS policy for namespace ${namespace} failed: ${
        stderr.slice(0, 500) || `exit ${applied.code}`
      }`
    );
  }

  // Verify by re-reading the policy back: success is only reported
  // when the cluster actually holds the auth-required policy.
  // The re-read lists clusterwide policies and filters in TS: the
  // policy name is built from the request namespace, so it must never
  // appear in kubectl argv (CodeQL CWE-78) — the name is a lookup
  // key over the listed items, not a command argument.
  const policyName = `strict-mtls-${namespace}`;
  const policiesJson = await kubectlGetJson(
    ['get', 'ciliumclusterwidenetworkpolicies', '-o', 'json'],
    run,
    projectRoot,
    { allowNotFound: true }
  );
  const readBack =
    itemsOf(policiesJson).find((item) => metaOf(item).name === policyName) ?? null;
  if (!policyRequiresAuth(readBack)) {
    throw new Error(
      `Strict-mTLS policy ${policyName} was applied but the re-read policy does not require authentication; enforcement is unverified.`
    );
  }

  return {
    success: true,
    namespace,
    manifest,
    message: `Enforced strict mutual TLS encryption on all ingress and egress paths in namespace [${namespace}] (verified: CiliumClusterwideNetworkPolicy ${policyName} read back with authentication required).`,
  };
}
