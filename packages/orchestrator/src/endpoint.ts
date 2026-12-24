/**
 * Validated HTTP endpoint construction for operator-configured URLs
 * (CodeQL js/file-access-to-http #288/#325: config-file values flowed
 * straight into fetch/http.request).
 *
 * The endpoint itself is operator configuration — the SeaweedFS S3
 * gateway and catalog ingress hosts are supposed to be contacted.
 * What must not ride along is URL smuggling: non-http(s) schemes,
 * embedded userinfo credentials, or a hostname that is not a plain
 * DNS name / IP literal. The returned URL is reconstructed from the
 * validated components, never the raw config string.
 */

const HOSTNAME_PATTERN =
  /^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$/i;
const IPV4_PATTERN = /^\d{1,3}(\.\d{1,3}){3}$/;
const IPV6_PATTERN = /^\[[0-9a-f:]+\]$/i;

export interface ValidatedEndpoint {
  url: URL;
  /** Canonical host[:port] for Host headers / SigV4 canonicalization. */
  host: string;
}

/**
 * Parse + validate an operator-configured http(s) endpoint and
 * reconstruct it from validated components. Returns null when the
 * value is not a plain http(s) URL with a DNS/IP hostname and no
 * embedded credentials.
 */
export function validateHttpEndpoint(raw: string): ValidatedEndpoint | null {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password) return null;
  const hostname = parsed.hostname;
  if (
    !HOSTNAME_PATTERN.test(hostname) &&
    !IPV4_PATTERN.test(hostname) &&
    !IPV6_PATTERN.test(`[${hostname}]`)
  ) {
    return null;
  }
  if (parsed.port) {
    const port = Number(parsed.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  }
  const host = parsed.port ? `${hostname}:${parsed.port}` : hostname;
  const url = new URL(`${parsed.protocol}//${host}${parsed.pathname}${parsed.search}`);
  return { url, host };
}
