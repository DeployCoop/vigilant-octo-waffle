import * as https from 'node:https';
import { execFileAsync, assertK8sObjectName } from './exec-argv.js';

/**
 * POSTs JSON to an https URL with normal TLS certificate verification.
 * The ArgoCD ingress certificate must therefore chain to a CA Node
 * trusts (e.g. via NODE_EXTRA_CA_CERTS for a local mkcert CA); there is
 * deliberately no rejectUnauthorized:false escape hatch here, because
 * the target host is influenced by the webhook request body.
 */
function httpsPostJson(url: string, payload: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = https.request(
      url,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
          'X-GitHub-Event': 'push',
          'X-GitHub-Delivery': 'vow-' + Date.now(),
        },
        timeout: 10000,
      },
      (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode ?? 0));
      }
    );
    req.on('timeout', () => req.destroy(new Error('webhook request timed out')));
    req.on('error', reject);
    req.end(payload);
  });
}

/** Strict hostname: dot-separated labels, no scheme/port/path/underscore. */
function normalizeDomain(domain: string): string | null {
  const normalized = domain.trim().toLowerCase().replace(/\.$/, '');
  if (normalized.length === 0 || normalized.length > 253) return null;
  const labels = normalized.split('.');
  if (labels.length < 2) return null;
  for (const label of labels) {
    if (label.length === 0 || label.length > 63) return null;
    if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/.test(label)) return null;
  }
  return normalized;
}

/**
 * Operator-configured domain (VOW_DOMAIN, falling back to the shell
 * stack's THIS_DOMAIN). A scheme/path or a leading `argocd.` label in
 * the configured value is tolerated and stripped. `invalid` is set
 * when a value is configured but is not a valid hostname.
 */
function configuredDomain(
  env: NodeJS.ProcessEnv = process.env
): { domain: string | null; invalid: boolean } {
  const raw = env['VOW_DOMAIN']?.trim() || env['THIS_DOMAIN']?.trim();
  if (!raw) return { domain: null, invalid: false };
  const bare = (raw.replace(/^https?:\/\//i, '').split('/')[0] ?? '').split(':')[0] ?? '';
  const normalized = normalizeDomain(bare);
  // A configured-but-malformed domain must fail closed, not silently
  // fall back to accepting any caller-chosen domain.
  if (!normalized) return { domain: null, invalid: true };
  return {
    domain: normalized.startsWith('argocd.') ? normalized.slice('argocd.'.length) : normalized,
    invalid: false,
  };
}

export async function accelerateArgoSync(
  appName?: string,
  domain?: string
): Promise<{ success: boolean; message: string; method: string }> {
  // appName/domain arrive from the webhook request body. They used to be
  // interpolated into a shell string (arbitrary command execution for the
  // least-privilege webhook caller). Validate, then execute argv-only.
  if (appName !== undefined && typeof appName !== 'string') {
    return { success: false, message: 'Invalid application name', method: 'invalid' };
  }
  if (domain !== undefined && typeof domain !== 'string') {
    return { success: false, message: 'Invalid domain', method: 'invalid' };
  }
  if (appName) {
    try {
      assertK8sObjectName(appName, 'application name');
    } catch (err) {
      return { success: false, message: err instanceof Error ? err.message : String(err), method: 'invalid' };
    }
  }

  // The synthetic webhook POSTs to https://argocd.<domain>/api/webhook,
  // so a caller-chosen domain is an SSRF-shaped primitive. When the
  // operator has configured a domain, the caller may only repeat it
  // (or omit it); a mismatch is rejected. Without configuration the
  // caller value must at least be a strict hostname, and the default
  // stays the local sslip.io name.
  const { domain: configured, invalid: configuredInvalid } = configuredDomain();
  if (configuredInvalid) {
    return {
      success: false,
      message: 'Configured domain (VOW_DOMAIN/THIS_DOMAIN) is not a valid hostname',
      method: 'invalid',
    };
  }
  let effectiveDomain: string;
  if (domain !== undefined && domain.trim() !== '') {
    const requested = normalizeDomain(domain);
    if (!requested) {
      return { success: false, message: `Invalid domain: ${JSON.stringify(domain)}`, method: 'invalid' };
    }
    if (configured && requested !== configured) {
      return {
        success: false,
        message: 'Domain does not match the configured domain (VOW_DOMAIN/THIS_DOMAIN)',
        method: 'invalid',
      };
    }
    effectiveDomain = requested;
  } else {
    effectiveDomain = configured ?? '127.0.0.1.sslip.io';
  }

  // Method 1: Patch Application CRD annotation directly in Kubernetes (Fastest & Most reliable)
  if (appName) {
    try {
      await execFileAsync('kubectl', [
        'annotate',
        'application',
        appName,
        '-n',
        'argocd',
        'argocd.argoproj.io/refresh=hard',
        '--overwrite',
      ]);
      return {
        success: true,
        message: `Dispatched hard-refresh annotation to ArgoCD for application '${appName}'. Reconciliation started immediately.`,
        method: 'k8s-crd-annotation',
      };
    } catch {
      // Fall through to the synthetic webhook for this same app only.
    }
  }

  // Method 2: Synthetic GitHub Push Webhook to ArgoCD Ingress.
  // There is deliberately NO cluster-wide fallback: a failed POST must
  // not widen a single-app request into annotating every Application
  // (--all). Fail honestly instead.
  const webhookUrl = `https://argocd.${effectiveDomain}/api/webhook`;
  try {
    const payload = JSON.stringify({
      ref: 'refs/heads/main',
      commits: [
        {
          id: 'manual-trigger-' + Date.now(),
          message: 'Fast sync triggered from Vigilant Octo Waffle Web Control Plane',
        },
      ],
    });

    const status = await httpsPostJson(webhookUrl, payload);
    const ok = status >= 200 && status < 300;
    return {
      success: ok,
      message: ok
        ? `Dispatched synthetic Git push webhook to ${webhookUrl} (HTTP ${status}).`
        : `Webhook received HTTP ${status}; sync was not dispatched and no fallback was attempted.`,
      method: 'synthetic-webhook',
    };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    return {
      success: false,
      message: `Synthetic webhook to ${webhookUrl} failed: ${errMsg}; no fallback annotation was attempted.`,
      method: 'failed',
    };
  }
}
