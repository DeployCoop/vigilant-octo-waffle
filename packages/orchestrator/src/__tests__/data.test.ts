/**
 * Studio wiring (Batch C, Phase 1): `executePostgresQuery` must error —
 * not fabricate rows — when no PostgreSQL pod exists.
 *
 * Environment assumption (same class as k8s.test.ts's offline probe):
 * the test environment has no `kubectl` binary and no postgres pod, so
 * every pod lookup comes back empty. If a future environment runs
 * these tests against a live cluster with a postgres pod, this test
 * no longer describes that environment and must be reworked.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { executePostgresQuery, listS3Buckets, PostgresUnavailableError } from '../data.js';

describe('executePostgresQuery (no simulated fallback)', () => {
  it('throws PostgresUnavailableError instead of fabricated tables when no pod exists', async () => {
    await assert.rejects(
      executePostgresQuery('SELECT table_schema, table_name FROM information_schema.tables;'),
      (err: unknown) => err instanceof PostgresUnavailableError
    );
  });

  it('throws PostgresUnavailableError for a plain query too (no "Notice" row)', async () => {
    await assert.rejects(executePostgresQuery('SELECT 1;'), (err: unknown) => {
      assert.ok(err instanceof PostgresUnavailableError);
      assert.doesNotMatch(err.message, /Notice/);
      return true;
    });
  });
});

describe('listS3Buckets (SeaweedFS S3, no fabricated buckets)', () => {
  const xml =
    '<?xml version="1.0" encoding="UTF-8"?>' +
    '<ListAllMyBucketsResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">' +
    '<Buckets>' +
    '<Bucket><Name>velero-backups</Name><CreationDate>2026-12-13T00:00:00.000Z</CreationDate></Bucket>' +
    '<Bucket><Name>opencti-bucket</Name><CreationDate>2026-12-13T00:00:01.000Z</CreationDate></Bucket>' +
    '</Buckets></ListAllMyBucketsResult>';

  it('parses a real ListBuckets response and SigV4-signs the request', async () => {
    let seenAuth = '';
    let seenUrl = '';
    const fetchFn = (async (url: string, init: { headers: Record<string, string> }) => {
      seenUrl = String(url);
      seenAuth = init.headers.Authorization ?? '';
      return new Response(xml, { status: 200 });
    }) as unknown as typeof fetch;
    const out = await listS3Buckets({
      endpoint: 'http://seaweedfs-s3.example.svc.cluster.local:8333',
      accessKey: 'velero',
      secretKey: 'test-secret',
      fetchFn,
      env: {},
    });
    assert.equal(out.status, 'Connected');
    assert.deepEqual(out.buckets.map((b) => b.name), ['velero-backups', 'opencti-bucket']);
    assert.equal(out.buckets[0]?.creationDate, '2026-12-13T00:00:00.000Z');
    assert.match(seenUrl, /seaweedfs-s3\.example\.svc\.cluster\.local:8333/);
    assert.match(seenAuth, /^AWS4-HMAC-SHA256 Credential=velero\/\d{8}\/us-east-1\/s3\/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/);
  });

  it('returns honest unavailable (empty, named reason) when the gateway is unreachable', async () => {
    const fetchFn = (async () => {
      throw new Error('connect ECONNREFUSED');
    }) as unknown as typeof fetch;
    const out = await listS3Buckets({
      endpoint: 'http://seaweedfs-s3.example.svc.cluster.local:8333',
      accessKey: 'velero',
      secretKey: 'test-secret',
      fetchFn,
      env: {},
    });
    assert.deepEqual(out.buckets, []);
    assert.match(out.status, /SeaweedFS S3 unavailable: connect ECONNREFUSED/);
  });

  it('returns honest unavailable on an S3 error response', async () => {
    const fetchFn = (async () =>
      new Response('<Error><Code>InvalidAccessKeyId</Code></Error>', {
        status: 403,
      })) as unknown as typeof fetch;
    const out = await listS3Buckets({
      endpoint: 'http://seaweedfs-s3.example.svc.cluster.local:8333',
      accessKey: 'velero',
      secretKey: 'wrong',
      fetchFn,
      env: {},
    });
    assert.deepEqual(out.buckets, []);
    assert.match(out.status, /HTTP 403 \(InvalidAccessKeyId\)/);
  });
});
