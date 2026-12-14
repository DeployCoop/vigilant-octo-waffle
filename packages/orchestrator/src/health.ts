import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';

export interface EndpointHealth {
  appId: string;
  appName: string;
  url: string;
  status: 'healthy' | 'starting' | 'unreachable';
  statusCode?: number;
  latencyMs: number;
  message?: string;
}

export interface ProbeOptions {
  /**
   * Explicit opt-in for endpoints with a self-signed/mkcert certificate
   * that Node cannot verify. Default false: TLS verification is ON.
   * Prefer trusting the local CA (NODE_EXTRA_CA_CERTS) over this flag.
   */
  allowInsecureTls?: boolean;
  /** Max redirects to follow (same-host only). Default 5. */
  maxRedirects?: number;
}

const DEFAULT_MAX_REDIRECTS = 5;

/**
 * One HEAD request chain. TLS verification is on unless the caller
 * explicitly opts in via ProbeOptions.allowInsecureTls (per-request
 * option only; never the process-wide NODE_TLS_REJECT_UNAUTHORIZED).
 * Redirects are capped, followed only to the same hostname (a
 * cross-host redirect is reported as its 3xx status instead of being
 * chased to an arbitrary host), and `deadline` bounds the WHOLE chain,
 * not each hop. Rejects with an AbortError-named error on timeout.
 */
function headStatus(
  url: string,
  deadline: number,
  redirectsLeft: number,
  allowInsecureTls: boolean
): Promise<number> {
  return new Promise((resolve, reject) => {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch (err) {
      reject(err instanceof Error ? err : new Error(String(err)));
      return;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      reject(new Error(`Unsupported health-probe protocol: ${parsed.protocol}`));
      return;
    }
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      const err = new Error('Connection timed out');
      err.name = 'AbortError';
      reject(err);
      return;
    }
    const isHttps = parsed.protocol === 'https:';
    const req = (isHttps ? httpsRequest : httpRequest)(
      parsed,
      {
        method: 'HEAD',
        headers: { 'User-Agent': 'Vow-HealthProber/1.0' },
        ...(isHttps && allowInsecureTls ? { rejectUnauthorized: false } : {}),
      },
      (res) => {
        const code = res.statusCode ?? 0;
        const location = res.headers.location;
        res.resume();
        if (redirectsLeft > 0 && code >= 300 && code < 400 && location) {
          let next: URL;
          try {
            next = new URL(location, parsed);
          } catch {
            resolve(code);
            return;
          }
          // Do not chase redirects to a different host.
          if (next.hostname !== parsed.hostname) {
            resolve(code);
            return;
          }
          resolve(headStatus(next.toString(), deadline, redirectsLeft - 1, allowInsecureTls));
        } else {
          resolve(code);
        }
      }
    );
    req.setTimeout(remainingMs, () => {
      const err = new Error('Connection timed out');
      err.name = 'AbortError';
      req.destroy(err);
    });
    req.on('error', reject);
    req.end();
  });
}

export async function probeEndpoint(
  appId: string,
  appName: string,
  url: string,
  timeoutMs = 4000,
  options: ProbeOptions = {}
): Promise<EndpointHealth> {
  const start = Date.now();
  try {
    const maxRedirects = Math.max(0, Math.min(options.maxRedirects ?? DEFAULT_MAX_REDIRECTS, 10));
    const code = await headStatus(url, start + timeoutMs, maxRedirects, options.allowInsecureTls ?? false);
    const latencyMs = Date.now() - start;

    // Only 2xx/3xx are healthy. A 404 (misrouted ingress), 401/403
    // (auth wall in front of a possibly-dead app), or any other 4xx
    // must not mask a broken endpoint as healthy.
    if (code >= 200 && code < 400) {
      return {
        appId,
        appName,
        url,
        status: 'healthy',
        statusCode: code,
        latencyMs,
      };
    }

    // 502/503/504 typically means ingress controller is up but pod container is still initializing
    if (code === 502 || code === 503 || code === 504) {
      return {
        appId,
        appName,
        url,
        status: 'starting',
        statusCode: code,
        latencyMs,
        message: `HTTP ${code} (Container starting up)`,
      };
    }

    return {
      appId,
      appName,
      url,
      status: 'unreachable',
      statusCode: code,
      latencyMs,
      message: `HTTP ${code}`,
    };
  } catch (err) {
    const latencyMs = Date.now() - start;
    const isTimeout = err instanceof Error && err.name === 'AbortError';

    return {
      appId,
      appName,
      url,
      status: 'unreachable',
      latencyMs,
      message: isTimeout ? 'Connection timed out' : ((err instanceof Error && err.message) || 'Connection refused'),
    };
  }
}

export async function probeAllEndpoints(
  apps: { id: string; name: string; ingressUrl?: string; enabled: boolean }[]
): Promise<EndpointHealth[]> {
  const targetApps = apps.filter((a) => a.enabled && a.ingressUrl);
  const results: EndpointHealth[] = [];

  // Concurrency limit of 5
  const concurrency = 5;
  for (let i = 0; i < targetApps.length; i += concurrency) {
    const batch = targetApps.slice(i, i + concurrency);
    const batchResults = await Promise.all(
      batch.map((app) => probeEndpoint(app.id, app.name, app.ingressUrl!))
    );
    results.push(...batchResults);
  }

  return results;
}
