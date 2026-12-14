import { NextResponse } from 'next/server';
import { getProjectRoot } from '@/lib/project';
import {
  getCombinedAppCatalog,
  ArgoManager,
  FluxManager,
  loadProjectConfig,
  getLocalChartDetail,
  installLocalChart,
  templateLocalChart,
  redactManifestText,
} from '@vow/orchestrator';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { authorizeRequest, requireAuthentication } from '@/lib/authz';
import { apiError, routeError } from '@/lib/route-error';
import type { Permission } from '@vow/orchestrator';

export async function GET(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    if (!id || !/^[a-zA-Z0-9_-]+$/.test(id)) {
      return apiError(400, 'Invalid application ID format');
    }

    const denied = await authorizeRequest(req, 'apps:read', { appId: id });
    if (denied) return denied;

    const { searchParams } = new URL(req.url);
    const root = getProjectRoot();
    const config = loadProjectConfig(root);
    const catalog = getCombinedAppCatalog(root);
    const runner = (searchParams.get('runner') || config.cluster.cdRunner || 'argocd').toLowerCase();
    // S2-H1: templated manifests carry substituted THIS_* secrets.
    // Value-based scrubbing for everyone (default) — the preview is
    // not a secret-delivery channel, even for secrets:read holders.
    const scrub = (yaml: string | null): string | null =>
      yaml === null ? null : redactManifestText(yaml, config.raw);

    const appDef = catalog.find((a) => a.id === id);

    if (!appDef) {
      return apiError(404, 'App not found in catalog');
    }

    // Local Helm Chart handling
    if (appDef.isLocalChart) {
      const chartDetail = getLocalChartDetail(root, id);
      const overridePath = path.join(root, '.chart_overrides', id, 'values.yaml');
      const overrideManifest = fs.existsSync(overridePath) ? fs.readFileSync(overridePath, 'utf-8') : null;
      let templatedYaml = '';
      try {
        templatedYaml = await templateLocalChart(root, id, { valuesYaml: overrideManifest || undefined });
      } catch (err) {
        templatedYaml = `# Helm template preview error:\n# ${err instanceof Error ? err.message : String(err)}`;
      }

      return NextResponse.json({
        app: appDef,
        runner: 'helm',
        chart: chartDetail,
        baseManifest: chartDetail?.rawValuesYaml || '',
        overrideManifest: scrub(overrideManifest),
        templatedYaml: scrub(templatedYaml) ?? '',
        manifestSource: 'local-helm-chart',
        hasOverride: Boolean(overrideManifest),
      });
    }

    if (runner === 'flux') {
      const flux = new FluxManager(root);
      let templatedYaml = '';
      let baseManifest: string | null = null;
      let overrideManifest: string | null = null;
      let source: 'native' | 'synthesized' = 'synthesized';

      try {
        const prep = flux.prepareAppManifest(id);
        baseManifest = prep.baseManifest;
        overrideManifest = prep.overrideManifest || null;
        templatedYaml = prep.templatedYaml;
        source = prep.source;
      } catch {
        // fallback
      }

      return NextResponse.json({
        app: appDef,
        runner: 'flux',
        baseManifest,
        overrideManifest: scrub(overrideManifest),
        templatedYaml: scrub(templatedYaml) ?? '',
        manifestSource: source,
        hasOverride: Boolean(overrideManifest),
      });
    }

    // Default to ArgoCD
    const argoDir = appDef.argoPath ? path.basename(appDef.argoPath) : id;
    const baseArgoPath = path.join(root, 'argo', argoDir, 'argocd.yaml');
    const overrideArgoPath = path.join(root, '.argo_overrides', argoDir, 'argocd.yaml');

    const baseManifest = fs.existsSync(baseArgoPath)
      ? fs.readFileSync(baseArgoPath, 'utf-8')
      : null;

    const overrideManifest = fs.existsSync(overrideArgoPath)
      ? fs.readFileSync(overrideArgoPath, 'utf-8')
      : null;

    const argo = new ArgoManager(root);
    let templatedYaml = '';
    try {
      if (baseManifest) {
        templatedYaml = argo.prepareAppManifest(id).templatedYaml;
      }
    } catch {
      // templating error fallback
    }

    return NextResponse.json({
      app: appDef,
      runner: 'argocd',
      baseManifest,
      overrideManifest: scrub(overrideManifest),
      templatedYaml: scrub(templatedYaml) ?? '',
      hasOverride: Boolean(overrideManifest),
    });
  } catch (err) {
    return routeError(err, { route: 'GET /api/apps/[id]' });
  }
}

export async function POST(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    if (!id || !/^[a-zA-Z0-9_-]+$/.test(id)) {
      return apiError(400, 'Invalid application ID format');
    }

    const root = getProjectRoot();
    const config = loadProjectConfig(root);
    const catalog = getCombinedAppCatalog(root);
    const appDef = catalog.find((a) => a.id === id);

    if (!appDef) {
      return apiError(404, 'App not found in catalog');
    }

    // F5: the permission depends on body.action (and, for sync, on the
    // runner, which defaults from the catalog entry above) — so derive
    // it from a clone (a malformed body falls back to {}) and authorize
    // before the handler's own body parse. An unauthenticated caller
    // with a malformed body gets 401/403, never 400.
    //
    // The id-format check and catalog lookup above stay before auth:
    // they are side-effect-free reads, and the permission derivation
    // needs the catalog entry. An unknown action has no permission, so
    // it gets the authentication-only gate instead: unauthenticated
    // callers still get 401, authenticated callers still reach the
    // 400 'Invalid action' below, exactly as before.
    const authBody = await req
      .clone()
      .json()
      .catch(() => ({}));
    const authRunner = (
      typeof authBody.runner === 'string' && authBody.runner
        ? authBody.runner
        : appDef.isLocalChart
          ? 'helm'
          : config.cluster.cdRunner || 'argocd'
    ).toLowerCase();

    // Per-action permissions: deploy → apps:deploy, sync → the runner's
    // sync key, override writes → apps:override. All scoped to this app.
    const actionPermission: Permission | null =
      authBody.action === 'deploy'
        ? 'apps:deploy'
        : authBody.action === 'sync'
          ? authRunner === 'flux'
            ? 'flux:sync'
            : 'argo:sync'
          : authBody.action === 'saveOverride'
            ? 'apps:override'
            : null;
    if (actionPermission) {
      const denied = await authorizeRequest(req, actionPermission, { appId: id });
      if (denied) return denied;
    } else {
      const unauthenticated = await requireAuthentication(req);
      if (unauthenticated) return unauthenticated;
    }

    const body = await req.json().catch(() => ({}));
    const runner = (body.runner || (appDef.isLocalChart ? 'helm' : config.cluster.cdRunner || 'argocd')).toLowerCase();

    // Local Helm Chart deployment
    if (appDef.isLocalChart && body.action === 'deploy') {
      const overridePath = path.join(root, '.chart_overrides', id, 'values.yaml');
      const valuesYaml = body.overrideYaml || (fs.existsSync(overridePath) ? fs.readFileSync(overridePath, 'utf-8') : undefined);
      const task = installLocalChart(root, id, { valuesYaml });
      return NextResponse.json({
        success: true,
        runner: 'helm',
        taskId: task.id,
      });
    }

    // Local Helm Chart save override
    if (appDef.isLocalChart && body.action === 'saveOverride') {
      if (typeof body.overrideYaml !== 'string') {
        return apiError(400, 'overrideYaml string is required');
      }
      const overridesBase = path.resolve(root, '.chart_overrides');
      const overrideDir = path.resolve(overridesBase, id);
      if (!overrideDir.startsWith(overridesBase + path.sep)) {
        return apiError(400, 'Invalid override destination path');
      }
      if (!fs.existsSync(overrideDir)) {
        fs.mkdirSync(overrideDir, { recursive: true });
      }
      fs.writeFileSync(path.join(overrideDir, 'values.yaml'), body.overrideYaml, 'utf-8');
      return NextResponse.json({ success: true, runner: 'helm' });
    }

    if (body.action === 'deploy') {
      if (runner === 'flux') {
        const flux = new FluxManager(root);
        const task = flux.deployApp(id);
        return NextResponse.json({
          success: true,
          runner: 'flux',
          taskId: task.id,
        });
      }

      const argo = new ArgoManager(root);
      const task = argo.deployApp(id);
      return NextResponse.json({
        success: true,
        runner: 'argocd',
        taskId: task.id,
      });
    }

    if (body.action === 'sync') {
      if (runner === 'flux') {
        const flux = new FluxManager(root);
        const task = flux.syncApp(id);
        return NextResponse.json({
          success: true,
          runner: 'flux',
          taskId: task.id,
        });
      }

      const argo = new ArgoManager(root);
      const task = argo.syncApp(id);
      return NextResponse.json({
        success: true,
        runner: 'argocd',
        taskId: task.id,
      });
    }

    if (body.action === 'saveOverride') {
      if (typeof body.overrideYaml !== 'string') {
        return apiError(400, 'overrideYaml string is required');
      }

      const isFlux = runner === 'flux';
      const overridesBase = path.resolve(root, isFlux ? '.flux_overrides' : '.argo_overrides');
      const overrideDir = path.resolve(overridesBase, id);

      // Path traversal containment check
      if (!overrideDir.startsWith(overridesBase + path.sep)) {
        return apiError(400, 'Invalid override destination path');
      }

      if (!fs.existsSync(overrideDir)) {
        fs.mkdirSync(overrideDir, { recursive: true });
      }

      const overrideFile = path.join(overrideDir, isFlux ? 'flux.yaml' : 'argocd.yaml');
      fs.writeFileSync(overrideFile, body.overrideYaml, 'utf-8');

      return NextResponse.json({ success: true, runner: isFlux ? 'flux' : 'argocd' });
    }

    return apiError(400, 'Invalid action');
  } catch (err) {
    return routeError(err, { route: 'POST /api/apps/[id]' });
  }
}
