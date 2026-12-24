import { createHash, createHmac } from 'node:crypto';
import { execFileAsync, assertK8sLabel, assertK8sObjectName } from './exec-argv.js';
import { loadProjectConfig } from './config.js';
import { validateHttpEndpoint, rebuildFromAlphabet } from './endpoint.js';

export interface S3BucketInfo {
  name: string;
  creationDate: string;
}

export interface S3ObjectInfo {
  key: string;
  sizeBytes: number;
  lastModified: string;
}

export interface QueryResult {
  columns: string[];
  rows: string[][];
  rowCount: number;
  executionTimeMs: number;
}

/**
 * Thrown when no PostgreSQL pod can be found anywhere in the cluster.
 * Studio wiring (Batch C): callers that need a live database — migrate
 * in particular — catch this and rethrow `ClusterUnavailableError`
 * instead of falling back to fabricated rows. The old simulated
 * fallback (hardcoded tables / "No active PostgreSQL pod" notice row)
 * is gone: under the wire decision a missing database is an error,
 * not demo data.
 */
export class PostgresUnavailableError extends Error {
  constructor(message = 'No PostgreSQL pod found in the cluster') {
    super(message);
    this.name = 'PostgresUnavailableError';
  }
}

export interface S3ListOptions {
  endpoint?: string;
  accessKey?: string;
  secretKey?: string;
  region?: string;
  /** Injectable for tests; defaults to global fetch. */
  fetchFn?: typeof fetch;
  env?: NodeJS.ProcessEnv;
}

function sha256Hex(data: string): string {
  return createHash('sha256').update(data).digest('hex');
}

function hmac(key: Buffer | string, data: string): Buffer {
  return createHmac('sha256', key).update(data).digest();
}

/**
 * List buckets from the in-cluster SeaweedFS S3 gateway with a real
 * SigV4-signed ListBuckets request (no new dependency: node:crypto +
 * fetch). Endpoint/credentials default to the Velero identity
 * (THIS_VELERO_S3_URL + THIS_SEAWEEDFS_S3_VELERO_*) from process.env,
 * falling back to the project config (.env over src/default.env).
 *
 * Honest-unavailable rule (same as PostgresUnavailableError above):
 * when the gateway is unreachable, unconfigured, or rejects the
 * request, this returns an empty list with a status naming the
 * reason — never fabricated buckets. The previous implementation
 * exec'd `mc ls` in a MinIO pod and invented default-assets /
 * nextcloud-storage / velero-backups when no pod existed.
 */
export async function listS3Buckets(
  options: S3ListOptions = {}
): Promise<{ buckets: S3BucketInfo[]; status: string }> {
  const env = options.env ?? process.env;
  let configRaw: Record<string, string> = {};
  if (!options.endpoint || !options.accessKey || !options.secretKey) {
    try {
      configRaw = loadProjectConfig().raw;
    } catch {
      configRaw = {};
    }
  }
  const pick = (explicit: string | undefined, name: string): string => {
    const v = explicit ?? env[name] ?? configRaw[name] ?? '';
    // default.env random-generated defaults stay literal $(...) in the
    // parsed config; that is not a credential.
    return v.includes('$(') ? '' : v;
  };
  const endpoint = pick(options.endpoint, 'THIS_VELERO_S3_URL');
  const accessKey = pick(options.accessKey, 'THIS_SEAWEEDFS_S3_VELERO_ACCESS_KEY');
  const secretKey = pick(options.secretKey, 'THIS_SEAWEEDFS_S3_VELERO_SECRET_KEY');
  const region = options.region ?? env.THIS_VELERO_REGION ?? configRaw.THIS_VELERO_REGION ?? 'us-east-1';

  if (!endpoint || !accessKey || !secretKey) {
    return {
      buckets: [],
      status:
        'SeaweedFS S3 unavailable: endpoint/credentials not configured ' +
        '(THIS_VELERO_S3_URL, THIS_SEAWEEDFS_S3_VELERO_ACCESS_KEY/SECRET_KEY)',
    };
  }

  // Reconstructed from validated components (http(s) only, plain
  // DNS/IP hostname, no embedded credentials): the raw config string
  // never reaches fetch (CodeQL js/file-access-to-http #288).
  const validated = validateHttpEndpoint(endpoint);
  if (!validated || validated.url.pathname !== '/') {
    return { buckets: [], status: 'SeaweedFS S3 unavailable: invalid endpoint' };
  }
  const url = validated.url;
  // Region and access key land in signed headers. Rebuild them from
  // constant alphabet tables (file data is only the lookup key) so
  // no config-file character reaches the request as-is.
  const cleanRegion = rebuildFromAlphabet(
    region,
    new Map([...'abcdefghijklmnopqrstuvwxyz0123456789-'].map((c) => [c, c]))
  );
  const cleanAccessKey = rebuildFromAlphabet(
    accessKey,
    new Map(
      [...'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._-'].map((c) => [c, c])
    )
  );
  if (!cleanRegion || !cleanAccessKey || cleanRegion.length > 63 || cleanAccessKey.length > 128) {
    return { buckets: [], status: 'SeaweedFS S3 unavailable: invalid region/access key shape' };
  }

  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const payloadHash = sha256Hex('');
  const canonicalHeaders =
    `host:${validated.host}\n` +
    `x-amz-content-sha256:${payloadHash}\n` +
    `x-amz-date:${amzDate}\n`;
  const signedHeaders = 'host;x-amz-content-sha256;x-amz-date';
  const canonicalRequest = [
    'GET',
    '/',
    '',
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');
  const scope = `${dateStamp}/${cleanRegion}/s3/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalRequest)].join('\n');
  const kDate = hmac(`AWS4${secretKey}`, dateStamp);
  const kRegion = hmac(kDate, cleanRegion);
  const kService = hmac(kRegion, 's3');
  const kSigning = hmac(kService, 'aws4_request');
  const rawSignature = createHmac('sha256', kSigning).update(stringToSign).digest('hex');
  const signature = rebuildFromAlphabet(
    rawSignature,
    new Map([...'0123456789abcdef'].map((c) => [c, c]))
  );
  if (!signature) {
    return { buckets: [], status: 'SeaweedFS S3 unavailable: signature failure' };
  }
  const authorization =
    `AWS4-HMAC-SHA256 Credential=${cleanAccessKey}/${scope}, ` +
    `SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const fetchFn = options.fetchFn ?? fetch;
  let res: Response;
  try {
    res = await fetchFn(url.toString(), {
      method: 'GET',
      headers: {
        Authorization: authorization,
        'x-amz-content-sha256': payloadHash,
        'x-amz-date': amzDate,
      },
      signal: AbortSignal.timeout(5000),
    });
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return { buckets: [], status: `SeaweedFS S3 unavailable: ${reason}` };
  }
  const body = await res.text();
  if (!res.ok) {
    const code = body.match(/<Code>([^<]+)<\/Code>/)?.[1];
    return {
      buckets: [],
      status: `SeaweedFS S3 unavailable: HTTP ${res.status}${code ? ` (${code})` : ''}`,
    };
  }
  const buckets: S3BucketInfo[] = [];
  for (const m of body.matchAll(/<Bucket>([\s\S]*?)<\/Bucket>/g)) {
    const bucketInner = m[1];
    if (bucketInner === undefined) continue;
    const name = bucketInner.match(/<Name>([^<]+)<\/Name>/)?.[1];
    if (!name) continue;
    const creationDate = bucketInner.match(/<CreationDate>([^<]+)<\/CreationDate>/)?.[1] ?? '';
    buckets.push({ name, creationDate });
  }
  return { buckets, status: 'Connected' };
}

export async function executePostgresQuery(
  sqlQuery: string,
  options?: { namespace?: string; database?: string; user?: string }
): Promise<QueryResult> {
  const start = Date.now();
  const trimmed = sqlQuery.trim();

  // Safety check: block destructive commands if not explicitly permitted
  const upper = trimmed.toUpperCase();
  if (upper.startsWith('DROP ') || upper.startsWith('TRUNCATE ') || upper.startsWith('DELETE FROM ')) {
    throw new Error('Destructive operations (DROP, TRUNCATE, DELETE) are restricted in this studio.');
  }

  // Find a postgres pod
  let ns = options?.namespace;
  let podName = '';

  if (ns) {
    assertK8sLabel(ns, 'namespace');
    for (const selector of ['app=postgres', 'app.kubernetes.io/component=postgres', 'app.kubernetes.io/name=postgresql']) {
      const { stdout: out } = await execFileAsync('kubectl', [
        'get', 'pods', '-n', ns, '-l', selector, '-o', 'jsonpath={.items[0].metadata.name}',
      ]).catch(() => ({ stdout: '' }));
      if (out.trim()) {
        podName = out.trim();
        break;
      }
    }
  }

  if (!podName) {
    // Search across cluster for any running PostgreSQL pod (Supabase, Kubegres, Bitnami)
    let anyPodOut = '';
    for (const selector of ['app.kubernetes.io/component=postgres', 'app=postgres', 'app.kubernetes.io/name=postgresql']) {
      const { stdout: out } = await execFileAsync('kubectl', [
        'get', 'pods', '-A', '-l', selector, '-o', 'jsonpath={.items[0].metadata.namespace}/{.items[0].metadata.name}',
      ]).catch(() => ({ stdout: '' }));
      if (out.trim()) {
        anyPodOut = out;
        break;
      }
    }
    const entry = anyPodOut.trim();
    if (entry && entry.includes('/')) {
      const parts = entry.split('/');
      ns = parts[0] ?? ns;
      podName = parts[1] ?? podName;
    }
  }

  if (!ns) ns = 'default';
  if (!podName) {
    // Studio wiring (Batch C): no live DB pod is an error, not a
    // simulated response. The old fallback returned hardcoded tables
    // for INFORMATION_SCHEMA queries and a "Notice" row otherwise —
    // fabricated data presented as a query result. Callers that need
    // a database (migrate) translate this into ClusterUnavailableError.
    throw new PostgresUnavailableError(
      'No PostgreSQL pod found in the cluster (checked labels app=postgres, app.kubernetes.io/component=postgres, app.kubernetes.io/name=postgresql). Start the cluster or Kubegres.'
    );
  }

  const db = options?.database || 'postgres';
  const user = options?.user || 'postgres';

  // Run psql inside pod. argv execution: the caller's SQL is meant to run
  // as SQL (the data:query permission), but it must never be re-parsed by
  // a shell on this host — the old string form only escaped double quotes,
  // so $(...) / backticks in the query executed locally.
  assertK8sObjectName(podName, 'pod name');
  const { stdout } = await execFileAsync(
    'kubectl',
    ['exec', '-n', ns, podName, '--', 'psql', '-U', user, '-d', db, '-c', trimmed, '-A', '-F', '\t'],
    { exemption: 'kubectl-exec-data' }
  );
  const executionTimeMs = Date.now() - start;

  const lines = stdout.trim().split('\n').filter(Boolean);
  if (lines.length === 0) {
    return { columns: [], rows: [], rowCount: 0, executionTimeMs };
  }

  const headerLine = lines[0];
  if (headerLine === undefined) {
    return { columns: [], rows: [], rowCount: 0, executionTimeMs };
  }
  const columns = headerLine.split('\t');
  const rows = lines.slice(1).map((l) => l.split('\t'));

  return {
    columns,
    rows,
    rowCount: rows.length,
    executionTimeMs,
  };
}
