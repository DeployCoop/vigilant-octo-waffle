import { NextResponse } from 'next/server';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { getProjectRoot } from '@/lib/project';
import { ArgoManager, loadProjectConfig, redactManifestText, resolveArgoDir } from '@vow/orchestrator';
import { authorizeRequest } from '@/lib/authz';
import { apiError, routeError } from '@/lib/route-error';

export const dynamic = 'force-dynamic';

// The app id becomes a path segment below; without validation it was a
// path traversal (constrained to files named argocd.yaml, but readable /
// writable / deletable anywhere the server process can reach). Same
// standard as the apps/[id] route: strict id shape + containment.
function validAppId(app: string): boolean {
  return /^[a-zA-Z0-9_-]+$/.test(app);
}

export async function GET(req: Request) {
  try {
    const root = getProjectRoot();
    const { searchParams } = new URL(req.url);
    const app = searchParams.get('app');

    if (!app) {
      return apiError(400, 'App parameter required');
    }
    if (!validAppId(app)) {
      return apiError(400, 'Invalid app id');
    }

    const denied = await authorizeRequest(req, 'apps:read', { appId: app });
    if (denied) return denied;

    const argoManager = new ArgoManager(root);
    const basePath = path.join(root, 'argo', resolveArgoDir(app), 'argocd.yaml');
    const overridePath = path.join(root, '.argo_overrides', resolveArgoDir(app), 'argocd.yaml');

    if (!fs.existsSync(basePath)) {
      return apiError(404, `Manifest not found for ${app}`);
    }

    const baseYaml = fs.readFileSync(basePath, 'utf-8');
    const hasOverride = fs.existsSync(overridePath);
    const overrideYaml = hasOverride ? fs.readFileSync(overridePath, 'utf-8') : '';

    let prepared;
    try {
      prepared = argoManager.prepareAppManifest(app);
    } catch {
      prepared = { templatedYaml: baseYaml };
    }

    // S2-H1: scrub substituted secrets from the templated manifest
    // (and any literal secrets in the override) for everyone.
    const config = loadProjectConfig(root);
    return NextResponse.json({
      app,
      hasOverride,
      baseYaml,
      overrideYaml: redactManifestText(overrideYaml, config.raw),
      templatedYaml: redactManifestText(prepared.templatedYaml, config.raw),
    });
  } catch (err) {
    return routeError(err, { route: 'GET /api/argo/diff' });
  }
}

export async function POST(req: Request) {
  // F5: the apps:override grant is scoped to the app id, which comes
  // from the body — so derive it from a clone (a malformed body falls
  // back to {}) and authorize before the handler's own body parse. An
  // unauthenticated caller with a malformed body gets 401/403, never
  // 400. The 400 validations below therefore run only after auth.
  const { app: authApp } = await req
    .clone()
    .json()
    .catch(() => ({}));
  const denied = await authorizeRequest(req, 'apps:override', {
    appId: authApp,
  });
  if (denied) return denied;

  try {
    const root = getProjectRoot();
    const body = await req.json();
    const { app, overrideYaml } = body;

    if (!app || typeof overrideYaml !== 'string') {
      return apiError(400, 'app and overrideYaml required');
    }
    if (!validAppId(app)) {
      return apiError(400, 'Invalid app id');
    }

    // This POST writes (or deletes) an Argo override manifest.
    const overrideDir = path.join(root, '.argo_overrides', app);
    const overridePath = path.join(overrideDir, 'argocd.yaml');

    if (overrideYaml.trim() === '') {
      // If empty, delete override
      if (fs.existsSync(overridePath)) {
        fs.unlinkSync(overridePath);
      }
    } else {
      if (!fs.existsSync(overrideDir)) {
        fs.mkdirSync(overrideDir, { recursive: true });
      }
      fs.writeFileSync(overridePath, overrideYaml, 'utf-8');
    }

    return NextResponse.json({ success: true, app });
  } catch (err) {
    return routeError(err, { route: 'POST /api/argo/diff' });
  }
}
