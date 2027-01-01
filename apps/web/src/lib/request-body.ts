// Web-audit fix: streaming-capped JSON reader. Routes called req.json()
// unbounded, incl. clone().json() before authz to derive scope.
import { NextResponse } from 'next/server';

/**
 * CDE-16: shared request-body cap that is enforced while streaming.
 *
 * The old pattern checked the declared `content-length` header only, so a
 * chunked body (no declared length) bypassed every cap, and routes that
 * called `req.json()` / `req.text()` read the whole body into memory
 * before any size check ran. These helpers read the body incrementally
 * and abort as soon as the byte limit is exceeded, so peak memory is
 * bounded by the limit regardless of how the body is framed.
 */

export interface BodyReadResult {
  /** Parsed JSON body (null when the body was empty/invalid and `allowInvalid` was set). */
  body: unknown;
  /** Raw body text (empty string when `response` is set). */
  text: string;
  /** Ready-to-return error response (413/400), or null on success. */
  response: NextResponse | null;
}

function tooLarge(maxBytes: number): NextResponse {
  return NextResponse.json(
    { success: false, error: `Request body too large (limit ${maxBytes} bytes)` },
    { status: 413 }
  );
}

/**
 * Read the raw request body as text, aborting once more than `maxBytes`
 * bytes have arrived. Returns a 413 response instead of the text when the
 * limit is exceeded; never buffers more than ~maxBytes.
 */
export async function readBodyTextWithLimit(
  req: Request,
  maxBytes: number
): Promise<{ text: string; response: NextResponse | null }> {
  const declared = Number(req.headers.get('content-length') || 0);
  if (declared > maxBytes) {
    return { text: '', response: tooLarge(maxBytes) };
  }
  if (!req.body) {
    return { text: '', response: null };
  }
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return { text: '', response: tooLarge(maxBytes) };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const buf = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    buf.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { text: new TextDecoder().decode(buf), response: null };
}

/**
 * Read and JSON-parse the request body under a streaming byte cap.
 * Empty body parses as `{}`. Invalid JSON is a 400 unless
 * `allowInvalidJson` is set, in which case `body` is `{}` (matching the
 * old `req.json().catch(() => ({}))` call sites).
 */
export async function readJsonBodyWithLimit(
  req: Request,
  maxBytes: number,
  opts: { allowInvalidJson?: boolean } = {}
): Promise<BodyReadResult> {
  const { text, response } = await readBodyTextWithLimit(req, maxBytes);
  if (response) return { body: null, text: '', response };
  if (!text.trim()) return { body: {}, text, response: null };
  try {
    return { body: JSON.parse(text), text, response: null };
  } catch {
    if (opts.allowInvalidJson) return { body: {}, text, response: null };
    return {
      body: null,
      text,
      response: NextResponse.json(
        { success: false, error: 'Request body is not valid JSON' },
        { status: 400 }
      )
    };
  }
}

/** Clamp a caller-supplied count to [min, max]; non-numeric input gets `fallback`. */
export function clampCount(value: unknown, fallback: number, min: number, max: number): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

const DNS_LABEL = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;
const DNS_HOSTNAME = /^(?=.{1,253}$)([a-z0-9]([-a-z0-9]*[a-z0-9])?\.)*[a-z0-9]([-a-z0-9]*[a-z0-9])?$/i;
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** DNS-1123 label (namespace, instance/cluster name). Rejects leading '-'. */
export function isDnsLabel(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 63 && DNS_LABEL.test(value);
}

/** DNS hostname (domain). */
export function isDnsHostname(value: unknown): value is string {
  return typeof value === 'string' && DNS_HOSTNAME.test(value);
}

/** Opaque id safe to interpolate into paths/YAML: no separators, no leading dot/dash. */
export function isSafeId(value: unknown): value is string {
  return typeof value === 'string' && SAFE_ID.test(value) && !value.includes('..');
}

/** Bounded string check for free-form fields (targets, queries, logs). */
export function isBoundedString(value: unknown, maxLength: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLength;
}
