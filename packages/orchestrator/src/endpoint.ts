/**
 * Validated HTTP endpoint construction for operator-configured URLs
 * (CodeQL js/file-access-to-http #288/#325: config-file values flowed
 * straight into fetch/http.request).
 *
 * The endpoint itself is operator configuration — the SeaweedFS S3
 * gateway and catalog ingress hosts are supposed to be contacted.
 * What must not ride along is URL smuggling: non-http(s) schemes,
 * embedded userinfo credentials, or a hostname that is not a plain
 * DNS name / IP literal.
 *
 * js/file-access-to-http has no guard sanitizer: a boolean/regex
 * check does not break the file->sink dataflow. So the sink string
 * is rebuilt character-by-character from constant alphabet tables
 * (the spawnableCommand pattern from #180): file data is only the
 * lookup key, every character that reaches the sink is a constant.
 * Unknown character => reject, never fall back to the raw char.
 */

function alphabetTable(chars: string): ReadonlyMap<string, string> {
  return new Map([...chars].map((c) => [c, c]));
}

const LABEL_CHARS = alphabetTable(
  'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-'
);
const PATH_CHARS = alphabetTable(
  'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-._~/%'
);
const QUERY_CHARS = alphabetTable(
  'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-._~/%&=+'
);
const PROTOCOLS: ReadonlyMap<string, string> = new Map([
  ['http:', 'http:'],
  ['https:', 'https:'],
]);

/** Rebuild `value` from constant-table characters; null on any other char. */
export function rebuildFromAlphabet(
  value: string,
  table: ReadonlyMap<string, string>
): string | null {
  let out = '';
  for (const ch of value) {
    const constant = table.get(ch);
    if (constant === undefined) return null;
    out += constant;
  }
  return out;
}

const DNS_LABEL = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/i;

/** Rebuild a dotted hostname label-by-label; null when not plain DNS/IP. */
function rebuildHostname(hostname: string): string | null {
  if (hostname.startsWith('[') && hostname.endsWith(']')) {
    // IPv6 literal: hex digits and colons only.
    const inner = rebuildFromAlphabet(
      hostname.slice(1, -1),
      alphabetTable('0123456789abcdefABCDEF:')
    );
    return inner === null ? null : `[${inner}]`;
  }
  const labels = hostname.split('.');
  const rebuilt: string[] = [];
  for (const label of labels) {
    if (!DNS_LABEL.test(label)) return null;
    const clean = rebuildFromAlphabet(label, LABEL_CHARS);
    if (clean === null) return null;
    rebuilt.push(clean);
  }
  return rebuilt.join('.');
}

export interface ValidatedEndpoint {
  url: URL;
  /** Canonical host[:port] for Host headers / SigV4 canonicalization. */
  host: string;
}

/**
 * Parse + validate an operator-configured http(s) endpoint and
 * reconstruct it from constant-table components. Returns null when
 * the value is not a plain http(s) URL with a DNS/IP hostname and
 * no embedded credentials.
 */
export function validateHttpEndpoint(raw: string): ValidatedEndpoint | null {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  const protocol = PROTOCOLS.get(parsed.protocol);
  if (protocol === undefined) return null;
  if (parsed.username || parsed.password) return null;
  const hostname = rebuildHostname(parsed.hostname);
  if (hostname === null) return null;
  let port = '';
  if (parsed.port) {
    const portNum = Number(parsed.port);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) return null;
    port = `:${portNum}`;
  }
  const pathname = rebuildFromAlphabet(parsed.pathname, PATH_CHARS);
  if (pathname === null) return null;
  const search = parsed.search
    ? rebuildFromAlphabet(parsed.search.slice(1), QUERY_CHARS)
    : '';
  if (search === null) return null;
  const host = `${hostname}${port}`;
  const url = new URL(
    `${protocol}//${host}${pathname}${search ? `?${search}` : ''}`
  );
  return { url, host };
}

/**
 * Build a catalog ingress URL from a subdomain + operator domain.
 * The subdomain must be a single DNS label (custom-app subdomains
 * are stored verbatim from an apps:deploy caller — a value like
 * `169.254.169.254#` must not turn the health probe into an
 * arbitrary-host HEAD). Invalid input => undefined (not probed).
 */
export function buildIngressUrl(
  subdomain: string | undefined,
  domain: string
): string | undefined {
  if (!subdomain || !DNS_LABEL.test(subdomain)) return undefined;
  const cleanSub = rebuildFromAlphabet(subdomain, LABEL_CHARS);
  const cleanDomain = rebuildHostname(domain);
  if (cleanSub === null || cleanDomain === null) return undefined;
  return `https://${cleanSub}.${cleanDomain}`;
}
