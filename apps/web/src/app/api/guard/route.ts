import { NextResponse } from 'next/server';
import {
  listAdmissionPolicies,
  evaluateManifest,
  togglePolicyRule,
  getAdmissionWebhookStatus,
  InvalidManifestError,
  guardToggleSchema,
  guardEvaluateSchema,
} from '@vow/orchestrator';
import { authorizeRequest } from '@/lib/authz';
import { apiError, routeError } from '@/lib/route-error';

export const dynamic = 'force-dynamic';

export async function GET(req: Request) {
  const denied = await authorizeRequest(req, 'security:read');
  if (denied) return denied;

  try {
    const [policies, webhookStatus] = await Promise.all([
      listAdmissionPolicies(),
      getAdmissionWebhookStatus(),
    ]);
    return NextResponse.json({ policies, webhookStatus });
  } catch (err) {
    return routeError(err, {
      route: 'GET /api/guard',
      fallbackMessage: 'Failed to list admission policies',
    });
  }
}

export async function POST(req: Request) {
  // F5: the permission depends on body.action (toggle → security:manage,
  // anything else → security:read) — so derive it from a clone (a
  // malformed body falls back to {}, i.e. the read gate) and authorize
  // before the handler's own body parse. An unauthenticated caller
  // with a malformed body gets 401/403, never 400.
  const { action: authAction } = await req
    .clone()
    .json()
    .catch(() => ({}));

  // BUG FIX (bug hunt B3): toggling mutates shared admission policy,
  // so it requires the manage permission — the old single
  // security:read gate let any viewer disable policies. The pure
  // manifest-evaluation path below stays read-gated (chaos route
  // precedent: chaos:run POST / security:read GET).
  const denied = await authorizeRequest(
    req,
    authAction === 'toggle' ? 'security:manage' : 'security:read'
  );
  if (denied) return denied;

  try {
    const body = await req.json();
    const { action } = body;

    if (action === 'toggle') {
      // C7: enabled must be a real boolean when present (no Boolean() coercion).
      const { ruleId, enabled } = guardToggleSchema.parse(body);
      try {
        // Wired (Batch C): the toggle persists to the ConfigMap in the
        // cluster. With no cluster it throws ClusterUnavailableError,
        // mapped to 503 by routeError — never a silent in-memory flip.
        const updated = await togglePolicyRule(ruleId, enabled);
        if (!updated) return apiError(404, `Unknown admission policy rule: ${ruleId}`);
        return NextResponse.json({ success: true, rule: updated });
      } catch (err) {
        return routeError(err, {
          route: 'POST /api/guard',
          fallbackMessage: 'Failed to toggle policy rule',
        });
      }
    }

    // C7: yaml must be a non-empty string.
    const { yaml } = guardEvaluateSchema.parse(body);

    try {
      const evaluation = await evaluateManifest(yaml);
      return NextResponse.json({ success: true, evaluation });
    } catch (err) {
      // C3: unparseable YAML is a client error, not a 500.
      if (err instanceof InvalidManifestError) {
        return apiError(400, 'Invalid YAML: could not parse manifest');
      }
      return routeError(err, {
        route: 'POST /api/guard',
        fallbackMessage: 'Failed to evaluate manifest',
      });
    }
  } catch (err) {
    // Body parse / zod validation failures land here (zod is classified
    // as 400 by routeError; a malformed JSON body gets the fallback).
    return routeError(err, {
      route: 'POST /api/guard',
      fallbackMessage: 'Invalid request body',
    });
  }
}
