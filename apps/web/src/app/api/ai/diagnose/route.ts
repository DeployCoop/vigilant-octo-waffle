import { NextResponse } from 'next/server';
import { diagnoseIncident } from '@vow/orchestrator';
import { authorizeRequest } from '@/lib/authz';
import { apiError, routeError } from '@/lib/route-error';

export const dynamic = 'force-dynamic';

export async function POST(req: Request) {
  // F5: the ai:diagnose grant is scoped to the target namespace, which
  // comes from the body — so derive it from a clone (a malformed body
  // falls back to {} and the check still runs) and authorize before
  // the handler's own body parse. An unauthenticated caller with a
  // malformed body gets 401/403, never 400.
  const { namespace: authNamespace } = await req
    .clone()
    .json()
    .catch(() => ({}));
  const denied = await authorizeRequest(req, 'ai:diagnose', {
    namespace: authNamespace,
  });
  if (denied) return denied;

  try {
    const body = await req.json();
    const { podName, namespace, containerName } = body;

    if (!podName || !namespace) {
      return apiError(400, 'podName and namespace are required');
    }

    const diagnosis = await diagnoseIncident(namespace, podName, containerName);
    return NextResponse.json({
      ...diagnosis,
      summary: diagnosis.explanation,
      provider: diagnosis.engineUsed === 'ollama' ? 'In-Cluster Ollama LLM' : 'Rule-Based Heuristic Engine',
      confidence: diagnosis.engineUsed === 'ollama' ? 0.92 : 0.85,
      recommendations: [diagnosis.suggestedFix],
    });

  } catch (err) {
    return routeError(err, { route: 'POST /api/ai/diagnose', fallbackMessage: 'Diagnostic analysis failed' });
  }
}
