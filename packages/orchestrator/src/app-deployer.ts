import * as fs from 'node:fs';
import * as path from 'node:path';
import { loadProjectConfig, findProjectRoot } from './config.js';
import { substituteVariables } from './template.js';
import { mergeYamlStrings, parseYaml, stringifyYaml } from './yaml.js';
import { applyInitializerDirectory } from './initializer.js';
import { ensureNamespaceWithSecurity } from './namespaces.js';

import * as k8s from '@kubernetes/client-node';
import { execFileAsync } from './exec-argv.js';
import { APP_CATALOG } from './registry.js';
import { catalogIdForArgoDir, resolveArgoDir } from './app-aliases.js';

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export type DeployEngine = 'argocd' | 'helm' | 'flux';

export interface CatalogAppMeta {
  appId: string;
  name: string;
  category: string;
  defaultNamespace: string;
  hasArgoManifest: boolean;
  hasLocalChart: boolean;
  hasInit: boolean;
  enablerVar: string;
}

export interface DeployAppOptions {
  engine?: DeployEngine;
  namespace?: string;
  wait?: boolean;
  timeoutSeconds?: number;
  envOverrides?: Record<string, string | undefined>;
  /**
   * Override the ArgoCD Application's metadata.name (preview wiring):
   * the name baked into argo/<app>/argocd.yaml is one per app, so two
   * previews of the same app would apply the same Application CR and
   * the later create would hijack the earlier preview's destination
   * namespace. A preview passes its own preview-scoped name here.
   * Only applies to the argocd engine; ignored otherwise.
   */
  applicationName?: string;
  /**
   * Skip the init/<app> and init/<app>_<ingress> applies (preview
   * wiring): those manifests carry the app's production hosts and
   * namespaces, which must not leak into an isolated preview — the
   * preview wires its own Ingress instead.
   */
  skipInitDirs?: boolean;
}

export interface DeployAppResult {
  appId: string;
  namespace: string;
  engine: DeployEngine;
  success: boolean;
  message: string;
  error?: string;
  manifestApplied?: boolean;
}

export interface CatalogAppStatus {
  appId: string;
  namespace: string;
  isDeployed: boolean;
  status: 'healthy' | 'progressing' | 'degraded' | 'not-deployed' | 'unknown';
  pods: Array<{ name: string; ready: boolean; status: string; restarts: number }>;
  argoSyncStatus?: string;
  helmReleaseStatus?: string;
}

/**
 * Returns a list of all known applications in the catalog
 */
export function listCatalogApps(projectRoot: string = findProjectRoot()): CatalogAppMeta[] {
  const root = fs.existsSync(path.join(projectRoot, 'argo'))
    ? projectRoot
    : findProjectRoot(projectRoot);
  const argoDir = path.join(root, 'argo');
  const chartsDir = path.join(root, 'charts');
  const initDir = path.join(root, 'init');

  const appIds = new Set<string>();

  if (fs.existsSync(argoDir)) {
    for (const f of fs.readdirSync(argoDir)) {
      if (fs.statSync(path.join(argoDir, f)).isDirectory()) {
        appIds.add(f);
      }
    }
  }

  if (fs.existsSync(chartsDir)) {
    for (const f of fs.readdirSync(chartsDir)) {
      if (fs.statSync(path.join(chartsDir, f)).isDirectory()) {
        appIds.add(f);
      }
    }
  }

  const result: CatalogAppMeta[] = [];

  for (const appId of Array.from(appIds).sort()) {
    const hasArgoManifest = fs.existsSync(path.join(argoDir, appId, 'argocd.yaml'));
    const hasLocalChart = fs.existsSync(path.join(chartsDir, appId, 'Chart.yaml')) || fs.existsSync(path.join(chartsDir, appId, 'Chart.yml'));
    const hasInit = fs.existsSync(path.join(initDir, appId)) || fs.existsSync(path.join(initDir, `pre-${appId}`));

    // Catalog row wins for category/enabler (single THIS_FOO_ENABLED
    // standard; dir-derived names disagreed for argo-cd/seaweedFS).
    const catalogDef = APP_CATALOG.find(
      (a) => a.id === catalogIdForArgoDir(appId) || a.argoPath === `argo/${appId}`
    );
    // Determine category based on app name conventions
    let category = catalogDef?.category ?? 'Application';
    if (['openebs', 'seaweedfs', 'rook-ceph', 'csi-driver-nfs'].some((s) => appId.includes(s))) {
      category = 'Storage Fabric';
    } else if (['nginx', 'traefik', 'haproxy', 'certmanager', 'mkcert', 'letsencrypt'].some((s) => appId.includes(s))) {
      category = 'Ingress & Network';
    } else if (['prometheus', 'fluent', 'opensearch', 'sloth', 'vigil', 'metrics', 'tempo', 'grafana', 'loki'].some((s) => appId.includes(s))) {
      category = 'Monitoring & Observability';
    } else if (['mariadb', 'supabase', 'redis', 'postgresql', 'kubegres'].some((s) => appId.includes(s))) {
      category = 'Database & State';
    } else if (['gpu-operator', 'nfd-operator', 'operator', 'olm', 'k3ai', 'keda', 'spin', 'wasmedge', 'runtime-class'].some((s) => appId.includes(s))) {
      category = 'Operators & Hardware';
    } else if (['freeipa', 'bao', 'openbao', 'vault'].some((s) => appId.includes(s))) {
      category = 'Identity & Security';
    } else if (['ollama', 'vllm', 'cvat', 'kubeflow', 'multica', 'paperclip'].some((s) => appId.includes(s))) {
      category = 'AI / ML Platforms';
    } else if (['argocd', 'argo-cd', 'flux', 'goharbor', 'harbor', 'rancher'].some((s) => appId.includes(s))) {
      category = 'DevOps & GitOps';
    } else if (['nextcloud', 'openproject', 'drupal', 'airflow', 'kasm', 'fossbilling', 'resourcespace', 'nextjs'].some((s) => appId.includes(s))) {
      category = 'Collaboration & Business';
    } else if (['mosquitto', 'trino'].some((s) => appId.includes(s))) {
      category = 'Messaging & IoT';
    }
    if (catalogDef) category = catalogDef.category;

    const enablerVar = catalogDef?.enablerVar ?? `THIS_${appId.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_ENABLED`;
    const defaultNamespace = appId.replace(/_/g, '-');

    result.push({
      appId,
      name: appId.charAt(0).toUpperCase() + appId.slice(1).replace(/[-_]/g, ' '),
      category,
      defaultNamespace,
      hasArgoManifest,
      hasLocalChart,
      hasInit,
      enablerVar,
    });
  }

  return result;
}

/**
 * Renders the ArgoCD Application manifest for a specific app with variable substitution and overrides
 */
export function renderAppManifest(
  projectRoot: string,
  appId: string,
  envOverrides?: Record<string, string | undefined>
): string | null {
  const root = fs.existsSync(path.join(projectRoot, 'argo'))
    ? projectRoot
    : findProjectRoot(projectRoot);
  const config = loadProjectConfig(root);
  const env: Record<string, string | undefined> = {
    ...config.raw,
    ...envOverrides,
  };

  const baseManifestPath = path.join(root, 'argo', resolveArgoDir(appId), 'argocd.yaml');
  const overridePath = path.join(root, '.argo_overrides', resolveArgoDir(appId), 'argocd.yaml');

  let rawYaml: string;
  if (fs.existsSync(overridePath)) {
    const overrideYaml = fs.readFileSync(overridePath, 'utf-8');
    if (fs.existsSync(baseManifestPath)) {
      const baseYaml = fs.readFileSync(baseManifestPath, 'utf-8');
      try {
        rawYaml = mergeYamlStrings(baseYaml, overrideYaml);
      } catch {
        rawYaml = overrideYaml;
      }
    } else {
      rawYaml = overrideYaml;
    }
  } else if (fs.existsSync(baseManifestPath)) {
    rawYaml = fs.readFileSync(baseManifestPath, 'utf-8');
  } else {
    return null;
  }

  return substituteVariables(rawYaml, env, { preserveUnknown: true });
}

/**
 * Rewrite an ArgoCD Application manifest's metadata.name (preview wiring).
 * Pure function, unit-tested: the rendered manifest keeps every other
 * field, only the Application identity changes. Throws when the YAML
 * does not parse to a mapping — a mangled manifest must fail loudly,
 * never deploy under the wrong name.
 */
export function rewriteApplicationName(manifestYaml: string, name: string): string {
  const doc = parseYaml<Record<string, unknown>>(manifestYaml);
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    throw new Error('ArgoCD Application manifest did not parse to a mapping');
  }
  const metadata =
    doc.metadata && typeof doc.metadata === 'object' && !Array.isArray(doc.metadata)
      ? { ...(doc.metadata as Record<string, unknown>) }
      : {};
  metadata.name = name;
  return stringifyYaml({ ...doc, metadata });
}

/**
 * Unified application lifecycle deployer: supports ArgoCD GitOps, Helm direct, and FluxCD
 */
export async function deployCatalogApp(
  projectRoot: string,
  appId: string,
  options: DeployAppOptions = {}
): Promise<DeployAppResult> {
  const config = loadProjectConfig(projectRoot);
  const engine = options.engine || (config.raw.THIS_CD_RUNNER as DeployEngine) || 'argocd';
  const targetNs = options.namespace || appId.replace(/_/g, '-');

  // 1. Ensure target namespace with Baseline PSS
  await ensureNamespaceWithSecurity(projectRoot, targetNs, {
    enforce: 'baseline',
    audit: 'restricted',
    warn: 'restricted',
  });

  // 2. Pre-initializers (init/pre-<appId>)
  await applyInitializerDirectory(projectRoot, `init/pre-${appId}`);

  // 3. Execution based on engine
  try {
    if (engine === 'argocd') {
      let renderedManifest = renderAppManifest(projectRoot, appId, options.envOverrides);
      if (!renderedManifest) {
        throw new Error(`No ArgoCD manifest found for application '${appId}' in argo/${appId}/argocd.yaml`);
      }
      // Preview wiring: give this deploy its own Application identity
      // so it cannot hijack another preview of the same app.
      if (options.applicationName) {
        renderedManifest = rewriteApplicationName(renderedManifest, options.applicationName);
      }

      // Ensure argocd namespace exists
      await ensureNamespaceWithSecurity(projectRoot, 'argocd', {
        enforce: 'baseline',
        audit: 'restricted',
        warn: 'restricted',
      });

      // Apply Application CRD directly to Kubernetes
      await execFileAsync('kubectl', ['apply', '-f', '-'], { cwd: projectRoot, cwdRoot: projectRoot, input: renderedManifest });

      // 4. Post-initializers (init/<appId> and init/<appId>_<ingress>),
      // unless the caller wires its own ingress (preview wiring).
      if (!options.skipInitDirs) {
        await applyInitializerDirectory(projectRoot, `init/${appId}`);
        const ingressType = config.cluster.ingress || config.raw.THIS_CLUSTER_INGRESS || 'traefik';
        await applyInitializerDirectory(projectRoot, `init/${appId}_${ingressType}`);
      }

      return {
        appId,
        namespace: targetNs,
        engine: 'argocd',
        success: true,
        message: `Successfully synchronized ArgoCD Application '${appId}' into namespace '${targetNs}'`,
        manifestApplied: true,
      };
    } else if (engine === 'helm') {
      const chartPath = path.join(projectRoot, 'charts', appId);
      if (!fs.existsSync(chartPath)) {
        throw new Error(`No local Helm chart found for '${appId}' in charts/${appId}`);
      }

      const timeout = `${options.timeoutSeconds || 300}s`;
      const { stdout, stderr } = await execFileAsync(
        'helm',
        ['upgrade', '--install', appId, chartPath, '--namespace', targetNs, '--create-namespace', '--wait=legacy', '--timeout', timeout],
        { cwd: projectRoot, cwdRoot: projectRoot, env: config.raw }
      );

      if (!options.skipInitDirs) {
        await applyInitializerDirectory(projectRoot, `init/${appId}`);
      }

      return {
        appId,
        namespace: targetNs,
        engine: 'helm',
        success: true,
        message: `Successfully installed Helm chart '${appId}': ${(stdout + '\n' + stderr).trim()}`,
        manifestApplied: true,
      };
    } else {
      throw new Error(`Unsupported deployment engine: '${engine}'`);
    }
  } catch (err) {
    return {
      appId,
      namespace: targetNs,
      engine,
      success: false,
      message: `Failed to deploy application '${appId}'`,
      error: errorMessage(err),
    };
  }
}

/**
 * Removes an application by deleting its ArgoCD Application or uninstalling its Helm release.
 *
 * Fail-closed (Batch D9): each step's outcome is recorded instead of
 * swallowed. A step that fails for a real reason (cluster unreachable,
 * RBAC, helm error) fails the removal — reporting success while the app
 * is still installed is worse than reporting failure. The one benign
 * helm failure is a missing release (`release: not found`): an app that
 * was deployed via ArgoCD only has no Helm release to uninstall, and
 * that must not turn a successful removal into a failure.
 */
export async function removeCatalogApp(
  projectRoot: string,
  appId: string,
  namespace?: string
): Promise<{ success: boolean; message: string }> {
  const targetNs = namespace || appId.replace(/_/g, '-');
  try {
    // Attempt ArgoCD app removal (--ignore-not-found, so a missing
    // Application is a success; any other failure is real).
    const kubectlError = await execFileAsync('kubectl', ['delete', 'application', appId, '-n', 'argocd', '--ignore-not-found'], { cwd: projectRoot, cwdRoot: projectRoot })
      .then(() => null)
      .catch((err: unknown) => errorMessage(err));
    // Attempt Helm uninstall. A missing release is benign (ArgoCD-only
    // app); any other failure is real.
    const helmError = await execFileAsync('helm', ['uninstall', appId, '-n', targetNs], { cwd: projectRoot, cwdRoot: projectRoot })
      .then(() => null)
      .catch((err: unknown) => errorMessage(err));
    const helmReleaseMissing =
      helmError !== null && /release:?\s+not found|release .* not found/i.test(helmError);

    const failures: string[] = [];
    if (kubectlError !== null) {
      failures.push(`kubectl delete failed: ${kubectlError}`);
    }
    if (helmError !== null && !helmReleaseMissing) {
      failures.push(`helm uninstall failed: ${helmError}`);
    }
    if (failures.length > 0) {
      return {
        success: false,
        message: `Failed to remove application '${appId}': ${failures.join('; ')}`,
      };
    }

    return {
      success: true,
      message:
        `Application '${appId}' removed from cluster` +
        (helmReleaseMissing ? ' (no Helm release found — ArgoCD removal only)' : ''),
    };
  } catch (err) {
    return {
      success: false,
      message: `Failed to remove application '${appId}': ${errorMessage(err)}`,
    };
  }
}

/**
 * Retrieves the live status of an application
 */
export async function getCatalogAppStatus(
  projectRoot: string,
  appId: string,
  namespace?: string
): Promise<CatalogAppStatus> {
  const targetNs = namespace || appId.replace(/_/g, '-');

  const result: CatalogAppStatus = {
    appId,
    namespace: targetNs,
    isDeployed: false,
    status: 'not-deployed',
    pods: [],
  };

  try {
    // 1. Check Pods in target namespace
    const { stdout: podsOut } = await execFileAsync('kubectl', ['get', 'pods', '-n', targetNs, '-o', 'json'], { cwd: projectRoot, cwdRoot: projectRoot }).catch(() => ({ stdout: '{"items":[]}' }));
    const podsData = JSON.parse(podsOut) as k8s.V1PodList;

    if (podsData.items && podsData.items.length > 0) {
      result.isDeployed = true;
      result.pods = podsData.items.map((p) => {
        const cond = p.status?.conditions?.find((c) => c.type === 'Ready');
        const restarts = (p.status?.containerStatuses || []).reduce((acc: number, c) => acc + (c.restartCount || 0), 0);
        return {
          name: p.metadata?.name || '',
          ready: cond?.status === 'True',
          status: p.status?.phase || 'Unknown',
          restarts,
        };
      });

      const allReady = result.pods.every((p) => p.ready);
      const anyRunning = result.pods.some((p) => p.status === 'Running');
      if (allReady) result.status = 'healthy';
      else if (anyRunning) result.status = 'progressing';
      else result.status = 'degraded';
    }

    // 2. Check ArgoCD status
    const { stdout: argoOut } = await execFileAsync('kubectl', ['get', 'application', appId, '-n', 'argocd', '-o', 'json'], { cwd: projectRoot, cwdRoot: projectRoot }).catch(() => ({ stdout: '' }));
    if (argoOut) {
      result.isDeployed = true;
      const argoData = JSON.parse(argoOut);
      result.argoSyncStatus = argoData.status?.sync?.status || 'Unknown';
    }
  } catch {
    // Cluster offline
  }

  return result;
}
