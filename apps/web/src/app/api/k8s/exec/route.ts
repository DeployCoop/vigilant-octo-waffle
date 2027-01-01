import { NextResponse } from 'next/server';
import { readJsonBodyWithLimit } from '@/lib/request-body';
import { execSessionManager } from '@vow/orchestrator';
import { AuthzError, authzErrorResponse, checkPermission } from '@/lib/authz';
import { apiError, routeError } from '@/lib/route-error';

export const dynamic = 'force-dynamic';

/**
 * k8s name validation (M3). Namespace/container are DNS-1123 labels, pod
 * names DNS-1123 subdomains. Matching these also rejects flag-like values
 * (leading `-`) before they can reach the positional slot of
 * `kubectl exec … <pod> -- …`. Mirrors validateExecSessionOptions in
 * packages/orchestrator/src/exec.ts, which re-checks as a backstop.
 */
const K8S_LABEL_RE = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;
const K8S_SUBDOMAIN_RE = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$/;

function isValidLabel(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 63 && K8S_LABEL_RE.test(value);
}

function isValidPodName(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 253 && K8S_SUBDOMAIN_RE.test(value);
}

function isValidCommand(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.length <= 128 &&
    value.every((part) => typeof part === 'string' && part.length > 0)
  );
}

interface ExecCaller {
  /** Resolved principal id, or null when authz is disabled / local board. */
  principalId: string | null;
  denied: Response | null;
  /** True when the unscoped check failed only for scope (deny_scope). */
  scopeOnlyDenial: boolean;
}

/**
 * Runs the k8s:exec check (optionally namespace-scoped) and reports the
 * caller's principal id so sessions can be bound to their creator (M3).
 */
async function authorizeExec(
  req: Request,
  namespace?: string
): Promise<ExecCaller> {
  const check = await checkPermission(
    req,
    'k8s:exec',
    namespace !== undefined ? { namespace } : undefined
  );
  return {
    principalId: check.ctx.principal?.id ?? null,
    denied: check.allowed
      ? null
      : authzErrorResponse(new AuthzError(check.reason)),
    scopeOnlyDenial: !check.allowed && check.reason === 'deny_scope',
  };
}

/**
 * Resolves a session for input/close/stream access (M3): the caller must
 * be the principal that created it and must still hold k8s:exec scoped to
 * the session's namespace. A session owned by someone else answers 404,
 * same as a missing one, so ids cannot be probed across principals.
 */
async function resolveOwnedSession(
  req: Request,
  caller: ExecCaller,
  sessionId: string
): Promise<
  | { session: NonNullable<ReturnType<typeof execSessionManager.getSession>>; denied: null }
  | { session: null; denied: Response }
> {
  const session = execSessionManager.getSession(sessionId);
  if (!session || session.ownerPrincipalId !== caller.principalId) {
    return { session: null, denied: apiError(404, 'Session expired or not found') };
  }
  // Re-check the grant against the session's namespace: a holder scoped
  // to another namespace (or whose grant was narrowed since 'start')
  // must not keep using the session.
  const scoped = await authorizeExec(req, session.options.namespace);
  if (scoped.denied) return { session: null, denied: scoped.denied };
  return { session, denied: null };
}

export async function POST(req: Request) {
  // F5: the k8s:exec grant is scoped to the target namespace for the
  // 'start' action, and both come from the body — so derive them from
  // a clone (a malformed body falls back to {}) and authorize before
  // the handler's own body parse. An unauthenticated caller with a
  // malformed body gets 401/403, never 400.
  const { action: authAction, namespace: authNamespace } = (await readJsonBodyWithLimit(req.clone(), 64 * 1024, { allowInvalidJson: true })).body as Record<string, any>;

  // Critical permission: pod exec. Authorized before any session is
  // touched; the 'start' action is checked against its namespace scope.
  // For input/close the namespace is only known from the session itself,
  // so an unscoped check runs first and resolveOwnedSession re-checks
  // scoped to the session's namespace. A caller denied unscoped purely
  // for scope (a namespace-scoped grant) still proceeds to that scoped
  // re-check; any other denial (unauthenticated, missing grant, …)
  // stops here, before the body parse.
  const caller = await authorizeExec(
    req,
    authAction === 'start' && typeof authNamespace === 'string'
      ? authNamespace
      : undefined
  );
  const deferToSessionScope =
    caller.scopeOnlyDenial && (authAction === 'input' || authAction === 'close');
  if (caller.denied && !deferToSessionScope) return caller.denied;

  try {
    const body = await req.json();
    const { action, sessionId, namespace, podName, containerName, command, data } = body;

    if (action === 'start') {
      if (!isValidLabel(namespace)) {
        return apiError(400, 'namespace must be a valid Kubernetes namespace name');
      }
      if (!isValidPodName(podName)) {
        return apiError(400, 'podName must be a valid Kubernetes pod name');
      }
      if (containerName != null && !isValidLabel(containerName)) {
        return apiError(400, 'containerName must be a valid Kubernetes container name');
      }
      // Legacy clients sent command as a single string; wrap it.
      const commandArgv =
        typeof command === 'string' && command.length > 0 ? [command] : command;
      if (commandArgv != null && !isValidCommand(commandArgv)) {
        return apiError(400, 'command must be a non-empty array of strings');
      }

      const session = execSessionManager.createSession({
        namespace,
        podName,
        containerName: containerName ?? undefined,
        command: commandArgv ?? undefined,
        // Bind the session to its creating principal (M3).
        ownerPrincipalId: caller.principalId,
      });

      return NextResponse.json({ sessionId: session.id });
    }

    if (action === 'input') {
      if (typeof sessionId !== 'string' || !sessionId || typeof data !== 'string') {
        return apiError(400, 'sessionId and data required');
      }

      const { session, denied } = await resolveOwnedSession(req, caller, sessionId);
      if (denied) return denied;

      session.write(data);
      return NextResponse.json({ success: true });
    }

    if (action === 'close') {
      if (sessionId !== undefined && typeof sessionId !== 'string') {
        return apiError(400, 'sessionId must be a string');
      }
      if (sessionId) {
        const { denied } = await resolveOwnedSession(req, caller, sessionId);
        if (denied) return denied;
        execSessionManager.closeSession(sessionId);
      }
      return NextResponse.json({ success: true });
    }

    return apiError(400, 'Unknown action');
  } catch (err) {
    return routeError(err, { route: 'POST /api/k8s/exec' });
  }
}

export async function GET(req: Request) {
  // The exec output stream requires the same permission as starting it,
  // bound to the creating principal and the session's namespace (M3).
  // As in POST, a scope-only denial defers to the scoped re-check
  // against the session's namespace.
  const caller = await authorizeExec(req);
  if (caller.denied && !caller.scopeOnlyDenial) return caller.denied;

  const { searchParams } = new URL(req.url);
  const sessionId = searchParams.get('sessionId');

  if (!sessionId) {
    return apiError(400, 'sessionId required', { route: 'GET /api/k8s/exec' });
  }

  const { session, denied } = await resolveOwnedSession(req, caller, sessionId);
  if (denied) return denied;

  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      // Send initial connect notification
      controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: 'connected' })}\n\n`));

      const onData = (data: string) => {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: 'output', data })}\n\n`));
      };

      const onClose = (code: number) => {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: 'close', code })}\n\n`));
        try {
          controller.close();
        } catch {
          // ignore
        }
      };

      session.on('data', onData);
      session.on('close', onClose);

      req.signal.addEventListener('abort', () => {
        session.off('data', onData);
        session.off('close', onClose);
        execSessionManager.closeSession(sessionId);
      });
    },
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
    },
  });
}
