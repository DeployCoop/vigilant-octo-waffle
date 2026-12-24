/**
 * Wasm studio (Phase 2) — LIVE values from the cluster.
 *
 * The old implementation returned hardcoded runtime info (wasmtime
 * 18.0.2 / spin 2.3.1), invented benchmark numbers ("70x Faster"),
 * a hardcoded catalog with a fake `status: 'Deployed'`, and a
 * "deploy" that returned `success: true` for a manifest it never
 * applied, pointing at the unresolvable `localhost:5000` registry.
 * This version reads every value from real cluster state:
 *
 * - `inspectWasmRuntimes` lists live `RuntimeClass` objects
 *   (`kubectl get runtimeclasses -o json`). `supported` is false
 *   when none exist. `engineVersion` is '' and `nodeShimInstalled`
 *   is false: a RuntimeClass object carries a `handler` name, not an
 *   engine version, and there is no observable node-shim flag — both
 *   are reported as unknown rather than invented. (A node-label probe
 *   for the shim is follow-up work, not this slice.)
 * - `getWasmBenchmarks` is GONE. The table was invented (no
 *   measurement source exists in this batch) and is not kept in any
 *   form. A real benchmark harness is the follow-up that could bring
 *   it back, measured.
 * - `getWasmCatalog` keeps the three deployable definitions (config,
 *   like SLO_TARGETS — names, languages, declared binary sizes,
 *   ports, sample requests, runtime classes) but `status` comes from
 *   live Deployment reads across all namespaces: no Deployment →
 *   'Available'; Deployment with >= 1 available replica →
 *   'Deployed'; Deployment present with 0 available → 'Idle'.
 * - `deployWasmMicroservice` really applies: it verifies the
 *   service's RuntimeClass is installed, verifies the module image
 *   exists in the local registry, applies the manifest via
 *   `kubectl apply -f -` (stdin), then polls a cluster-wide
 *   Deployment list until the Deployment is Available before
 *   reporting success. Any step failing throws or returns
 *   `success: false` — never a success for work that did not happen.
 *
 * Images: the old `localhost:5000/wasm/<id>:v1.0.0` reference is
 * dead — nothing in this repo serves a registry on port 5000 (the
 * kind local registry is `kind-registry` on 5001, and the builds
 * pipeline's default registry is `localhost:5001`; see
 * `waffle/images.ts` and `src/localregistry_setupnodes.sh`). The
 * image is now `localhost:5001/wasm/<id>:v1.0.0`, and deploy refuses
 * (`success: false`, nothing applied) when that tag is not listed by
 * the registry's `/v2/wasm/<id>/tags/list` endpoint — no module
 * image has been built or pushed for these definitions yet, so on a
 * real cluster deploy refuses until the operator builds the Wasm
 * module and pushes it to the local registry. That refusal is the
 * honest state, not a placeholder: the check is a real registry
 * query, over Node fetch (the Q8 precedent in `waffle/images.ts` —
 * curl is not in the executor allowlist).
 *
 * Throws ClusterUnavailableError when the cluster is unreachable.
 * An unknown serviceId is decided WITHOUT probing the cluster
 * (`success: false`, empty manifest) — the C4 contract, same as
 * slo.calculateBurnRates.
 */
import { findProjectRoot } from './config.js';
import { ClusterUnavailableError } from './errors.js';
import {
  processManager,
  type CommandWaitResult,
  type RunCommandOptions,
} from './executor.js';
import { K8sClient } from './k8s.js';
import { requireFound } from './studio-store.js';
import { stringifyYaml } from './yaml.js';

export interface WasmRuntimeInfo {
  supported: boolean;
  activeRuntimeClasses: string[];
  nodeShimInstalled: boolean;
  /** '' when unknown: RuntimeClass objects carry no engine version. */
  engineVersion: string;
}

export interface WasmMicroservice {
  id: string;
  name: string;
  language: 'Rust' | 'Go' | 'AssemblyScript' | 'C/C++';
  binarySizeMb: number;
  description: string;
  ports: number[];
  sampleRequest: string;
  runtimeClass: string;
  status: 'Available' | 'Deployed' | 'Idle';
}

/**
 * The repo's real local registry: the kind local registry
 * (`kind-registry`, port 5001) and the builds pipeline's default
 * (`waffle/images.ts`: `pipeline.builds.registry || 'localhost:5001'`).
 * containerd on the cluster nodes aliases `localhost:5001` to the
 * registry container, so kubelet can pull these references — unlike
 * the old `localhost:5000`, which nothing serves.
 */
export const WASM_IMAGE_REGISTRY = 'localhost:5001';

/** Image reference for a catalog module. */
export function wasmImageFor(serviceId: string): string {
  return `${WASM_IMAGE_REGISTRY}/wasm/${serviceId}:v1.0.0`;
}

export const WASM_IMAGE_TAG = 'v1.0.0';

/**
 * The catalog is the set of deployable definitions. `binarySizeMb`
 * is a declared property of the definition (the size the module is
 * built to), not a measured value — it is unverified until a real
 * image exists in the registry. `status` is NOT stored here: it is
 * filled in live by `getWasmCatalog` from Deployment reads.
 */
interface WasmCatalogDefinition {
  id: string;
  name: string;
  language: WasmMicroservice['language'];
  binarySizeMb: number;
  description: string;
  ports: number[];
  sampleRequest: string;
  runtimeClass: string;
}

const WASM_CATALOG_DEFINITIONS: WasmCatalogDefinition[] = [
  {
    id: 'wasm-hello',
    name: 'Hello-World Example Module',
    language: 'Rust',
    // Measured, not declared: the built component at
    // wasm/hello/target/wasm32-wasip1/release/wasm_hello.wasm is
    // 310,825 bytes (0.3 MB to one decimal), built in the sandbox
    // 2026-12-06 with rustc 1.100.1; see wasm/hello/README.md.
    binarySizeMb: 0.3,
    description:
      'Minimal Spin HTTP hello-world — the first real module for the wasm studio (source + build script in wasm/hello/).',
    ports: [8083],
    sampleRequest: 'curl http://localhost:8083/',
    runtimeClass: 'wasmtime-spin-v2',
  },
  {
    id: 'wasm-rust-kv',
    name: 'Rust Fast Key-Value Store',
    language: 'Rust',
    binarySizeMb: 1.2,
    description: 'Sub-millisecond latency in-memory KV HTTP API with persistent WAL logging.',
    ports: [8080],
    sampleRequest: 'curl http://localhost:8080/get?key=status',
    runtimeClass: 'wasmtime-spin-v2',
  },
  {
    id: 'wasm-go-resizer',
    name: 'Go WASI Image Processor',
    language: 'Go',
    binarySizeMb: 2.1,
    description: 'Stream-processing WebP, PNG, and JPEG transformer running inside sandboxed WASI.',
    ports: [8081],
    sampleRequest: 'curl -X POST -F "file=@image.png" http://localhost:8081/resize',
    runtimeClass: 'wasmtime-spin-v2',
  },
  {
    id: 'wasm-auth-filter',
    name: 'AssemblyScript JWT Gatekeeper',
    language: 'AssemblyScript',
    binarySizeMb: 0.8,
    description: 'Zero-latency edge proxy authentication filter validating RS256 signatures.',
    ports: [8082],
    sampleRequest: 'curl -H "Authorization: Bearer <jwt>" http://localhost:8082/verify',
    runtimeClass: 'wasmedge',
  },
];

/** Injectable seams (Batch C pattern). Defaults hit the real cluster. */
export interface WasmDeps {
  /** Cluster probe (default: new K8sClient().getTelemetry().isConnected). */
  probeCluster?: () => Promise<boolean>;
  /** Run a command (default: processManager.runCommandAndWait). */
  run?: (
    command: string,
    args: string[],
    options: RunCommandOptions
  ) => Promise<CommandWaitResult>;
  /** Project root for kubectl cwd (default: findProjectRoot()). */
  projectRoot?: string;
  /**
   * Registry tags probe (default: Node fetch against the local
   * registry's `/v2/wasm/<id>/tags/list`). Returns true only when
   * tag `v1.0.0` is listed for the module.
   */
  imageTagExists?: (serviceId: string) => Promise<boolean>;
  /** Sleep for the rollout poll (default: setTimeout). */
  sleep?: (ms: number) => Promise<void>;
}

/** Rollout wait: 120s total (the old `rollout status --timeout=120s`), 5s ticks. */
const WASM_ROLLOUT_WAIT_MS = 120_000;
const WASM_ROLLOUT_POLL_MS = 5_000;

function defaultProbeCluster(): Promise<boolean> {
  return new K8sClient().getTelemetry().then((t) => t.isConnected);
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function defaultRun(
  command: string,
  args: string[],
  options: RunCommandOptions
): Promise<CommandWaitResult> {
  return processManager.runCommandAndWait(command, args, options);
}

/**
 * Default image check: query the local registry's tags-list endpoint
 * over Node fetch (Q8 precedent in `waffle/images.ts` — no curl
 * subprocess). Any failure (refused, timeout, non-2xx, unparseable
 * body, tag absent) reads as "not resolvable" — fail closed, never
 * assume the image is there.
 */
async function defaultImageTagExists(serviceId: string): Promise<boolean> {
  try {
    const res = await fetch(
      `http://${WASM_IMAGE_REGISTRY}/v2/wasm/${serviceId}/tags/list`,
      { signal: AbortSignal.timeout(3000) }
    );
    if (!res.ok) return false;
    const body = (await res.json()) as { tags?: unknown };
    return Array.isArray(body.tags) && body.tags.includes(WASM_IMAGE_TAG);
  } catch {
    return false;
  }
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
 * Assert a kubectl result: connection failures become
 * ClusterUnavailableError (503 at the route), other failures become a
 * plain Error carrying the stderr detail. Never swallows a failure.
 * (Same contract as rollouts.ts `assertKubectlSuccess`.)
 */
function assertKubectlSuccess(res: CommandWaitResult, label: string): void {
  if (res.code === 0) return;
  const stderr = (res.stderr || res.stdout || '').trim();
  if (isClusterConnectionError(stderr)) throw new ClusterUnavailableError();
  throw new Error(`${label} failed: ${stderr.slice(0, 500) || `exit ${res.code}`}`);
}

type RunFn = NonNullable<WasmDeps['run']>;

/**
 * `kubectl get <kind> -o json` (cluster-scoped list, or `-A` for a
 * namespaced kind), parsed to its items. A missing CRD reads as an
 * empty list (no such objects exist); connection failures throw
 * ClusterUnavailableError; other failures throw.
 */
async function kubectlListJson(
  kind: string,
  allNamespaces: boolean,
  run: RunFn,
  projectRoot: string
): Promise<Array<Record<string, unknown>>> {
  const args = ['get', kind, '-o', 'json'];
  if (allNamespaces) args.push('-A');
  const res = await run('kubectl', args, { cwd: projectRoot, cwdRoot: projectRoot });
  if (res.code !== 0) {
    const stderr = (res.stderr || res.stdout || '').trim();
    if (isClusterConnectionError(stderr)) throw new ClusterUnavailableError();
    if (isKubectlNotFound(stderr)) return [];
    throw new Error(
      `kubectl get ${kind} failed: ${stderr.slice(0, 500) || `exit ${res.code}`}`
    );
  }
  try {
    const parsed = JSON.parse(res.stdout) as { items?: Array<Record<string, unknown>> };
    return parsed.items ?? [];
  } catch {
    throw new Error(`kubectl get ${kind} returned unparseable JSON.`);
  }
}

/** Live RuntimeClass names on the cluster (empty when none exist). */
async function listRuntimeClasses(deps: WasmDeps): Promise<string[]> {
  const run = deps.run ?? defaultRun;
  const projectRoot = deps.projectRoot ?? findProjectRoot();
  const items = await kubectlListJson('runtimeclasses', false, run, projectRoot);
  const names: string[] = [];
  for (const item of items) {
    const metadata = (item.metadata ?? {}) as Record<string, unknown>;
    if (typeof metadata.name === 'string') names.push(metadata.name);
  }
  return names;
}

/**
 * Runtime detection from the live `RuntimeClass` listing. `supported`
 * is false when no RuntimeClass exists (including when the CRD itself
 * is absent). `engineVersion` is '' and `nodeShimInstalled` is false:
 * neither is observable from RuntimeClass objects, so neither is
 * invented — the page renders them as unknown.
 */
export async function inspectWasmRuntimes(deps: WasmDeps = {}): Promise<WasmRuntimeInfo> {
  const probeCluster = deps.probeCluster ?? defaultProbeCluster;
  if (!(await probeCluster())) {
    throw new ClusterUnavailableError();
  }
  const classes = await listRuntimeClasses(deps);
  return {
    supported: classes.length > 0,
    activeRuntimeClasses: classes,
    // Not observable from RuntimeClass objects (no version field, no
    // shim flag): reported unknown, never a hardcoded version string.
    nodeShimInstalled: false,
    engineVersion: '',
  };
}

/**
 * The catalog definitions with live status from Deployment reads
 * across all namespaces. A service with no Deployment is 'Available'
 * (deployable, not deployed); a Deployment with >= 1 available
 * replica is 'Deployed'; a present Deployment with 0 available
 * replicas is 'Idle'.
 */
export async function getWasmCatalog(deps: WasmDeps = {}): Promise<WasmMicroservice[]> {
  const probeCluster = deps.probeCluster ?? defaultProbeCluster;
  if (!(await probeCluster())) {
    throw new ClusterUnavailableError();
  }
  const run = deps.run ?? defaultRun;
  const projectRoot = deps.projectRoot ?? findProjectRoot();
  const deployments = await kubectlListJson('deployments', true, run, projectRoot);
  // Highest availableReplica count per Deployment name, across
  // namespaces (the catalog is namespace-agnostic; status reflects
  // the default namespace a deploy targets, or any namespace it
  // already runs in).
  const availableByName = new Map<string, number>();
  for (const item of deployments) {
    const metadata = (item.metadata ?? {}) as Record<string, unknown>;
    const status = (item.status ?? {}) as Record<string, unknown>;
    if (typeof metadata.name !== 'string') continue;
    const available =
      typeof status.availableReplicas === 'number' ? status.availableReplicas : 0;
    availableByName.set(
      metadata.name,
      Math.max(available, availableByName.get(metadata.name) ?? 0)
    );
  }

  return WASM_CATALOG_DEFINITIONS.map((def) => {
    let status: WasmMicroservice['status'] = 'Available';
    if (availableByName.has(def.id)) {
      status = (availableByName.get(def.id) ?? 0) > 0 ? 'Deployed' : 'Idle';
    }
    return { ...def, status };
  });
}

function buildManifest(
  service: WasmCatalogDefinition,
  namespace: string,
  image: string
): string {
  // C6: build the manifests as objects and serialize them — values can no
  // longer break out of the YAML structure (a newline in `namespace` used
  // to inject arbitrary fields). Names are validated at the route.
  const port = service.ports[0] ?? 80;
  const deployment = {
    apiVersion: 'apps/v1',
    kind: 'Deployment',
    metadata: {
      name: service.id,
      namespace,
      labels: { 'app.kubernetes.io/runtime': 'wasm' },
    },
    spec: {
      replicas: 1,
      selector: { matchLabels: { app: service.id } },
      template: {
        metadata: { labels: { app: service.id } },
        spec: {
          runtimeClassName: service.runtimeClass,
          containers: [
            {
              name: service.id,
              image,
              // The module ships in the image's OCI wasm layer (spin
              // registry push), which containerd-shim-spin loads directly;
              // the command is only a fallback for images without a layer.
              // `/` is the spin runtime entrypoint in those images — the old
              // `/${id}.wasm` path was inert for every spin-pushed image.
              command: ['/'],
              resources: {
                limits: { cpu: '100m', memory: '32Mi' },
                requests: { cpu: '10m', memory: '8Mi' },
              },
              ports: [{ containerPort: port }],
            },
          ],
        },
      },
    },
  };
  const serviceManifest = {
    apiVersion: 'v1',
    kind: 'Service',
    metadata: { name: service.id, namespace },
    spec: {
      ports: [{ port, targetPort: port }],
      selector: { app: service.id },
    },
  };
  return `${stringifyYaml(deployment)}---\n${stringifyYaml(serviceManifest)}`;
}

/**
 * Deploy a catalog microservice for real: verify the RuntimeClass is
 * installed, verify the module image is in the local registry,
 * `kubectl apply -f -` the manifest over stdin, then poll a
 * cluster-wide Deployment list until the Deployment is Available
 * before reporting success.
 *
 * Returns `{success: false}` (nothing applied) when the service is
 * unknown, its RuntimeClass is not installed, or its image is not in
 * the registry. Throws ClusterUnavailableError when the cluster is
 * down, and Error when apply / list / verification fails — a
 * failed deploy is never reported as success.
 */
export async function deployWasmMicroservice(
  serviceId: string,
  namespace: string = 'default',
  deps: WasmDeps = {}
): Promise<{ success: boolean; manifest: string; message: string }> {
  // C4: an unknown service id is a miss, never silently deploy catalog[0].
  // Decided WITHOUT probing the cluster, like slo.calculateBurnRates.
  const service = requireFound(WASM_CATALOG_DEFINITIONS, (s) => s.id === serviceId);
  if (!service) {
    return {
      success: false,
      manifest: '',
      message: `Wasm microservice ${serviceId} not found in catalog.`,
    };
  }

  const probeCluster = deps.probeCluster ?? defaultProbeCluster;
  if (!(await probeCluster())) {
    throw new ClusterUnavailableError();
  }
  const run = deps.run ?? defaultRun;
  const projectRoot = deps.projectRoot ?? findProjectRoot();

  const runtimeClasses = await listRuntimeClasses(deps);
  if (!runtimeClasses.includes(service.runtimeClass)) {
    return {
      success: false,
      manifest: '',
      message:
        `Wasm microservice ${serviceId} needs RuntimeClass "${service.runtimeClass}", ` +
        `which is not installed on this cluster` +
        (runtimeClasses.length > 0
          ? ` (installed: ${runtimeClasses.join(', ')}).`
          : ' (no RuntimeClasses installed).') +
        ' Install a Wasm runtime (wasmtime / spin) first; nothing was applied.',
    };
  }

  const image = wasmImageFor(service.id);
  const imageTagExists = deps.imageTagExists ?? defaultImageTagExists;
  if (!(await imageTagExists(service.id))) {
    return {
      success: false,
      manifest: '',
      message:
        `No resolvable image for ${service.name}: ${image} is not in the local ` +
        `registry (${WASM_IMAGE_REGISTRY}). Build the Wasm module and push it to ` +
        'the local registry, then retry; nothing was applied.',
    };
  }

  const manifest = buildManifest(service, namespace, image);

  // The manifest travels only via stdin — never in argv, so it cannot
  // reach the persisted task record (secretops apply precedent).
  const applyResult = await run('kubectl', ['apply', '-f', '-'], {
    cwd: projectRoot, cwdRoot: projectRoot,
    input: manifest,
  });
  assertKubectlSuccess(applyResult, `kubectl apply wasm ${service.id}`);

  // Wait for the Deployment to become Available by polling a
  // cluster-wide list: the namespace is request-derived, so it must
  // never appear in kubectl argv (CodeQL CWE-78) — filter in TS.
  // This replaces `kubectl rollout status`, which needs `-n <ns>`.
  // Bounded by attempts (24 × 5s = the old `--timeout=120s`).
  const sleep = deps.sleep ?? defaultSleep;
  const maxAttempts = WASM_ROLLOUT_WAIT_MS / WASM_ROLLOUT_POLL_MS;
  let after: Record<string, unknown> | null = null;
  let available = 0;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const items = await kubectlListJson('deployments', true, run, projectRoot);
    after =
      items.find((item) => {
        const metadata = (item.metadata ?? {}) as Record<string, unknown>;
        return metadata.name === service.id && metadata.namespace === namespace;
      }) ?? null;
    const status = ((after?.status ?? {}) as Record<string, unknown>);
    available = typeof status.availableReplicas === 'number' ? status.availableReplicas : 0;
    if (after && available >= 1) break;
    if (attempt < maxAttempts - 1) await sleep(WASM_ROLLOUT_POLL_MS);
  }
  if (!after || available < 1) {
    throw new Error(
      `Deployment ${service.id} did not become Available in namespace ${namespace} within ${WASM_ROLLOUT_WAIT_MS / 1000}s.`
    );
  }

  return {
    success: true,
    manifest,
    message: `Deployed WASM microservice [${service.name}] using RuntimeClass [${service.runtimeClass}] in namespace [${namespace}] (image ${image}, verified Available).`,
  };
}
