import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { validateHttpEndpoint } from '../endpoint.js';

describe('validateHttpEndpoint (CodeQL #288/#325)', () => {
  it('accepts and reconstructs plain http(s) endpoints', () => {
    const s3 = validateHttpEndpoint('http://seaweedfs-s3.ns.svc.cluster.local:8333');
    assert.equal(s3?.url.toString(), 'http://seaweedfs-s3.ns.svc.cluster.local:8333/');
    assert.equal(s3?.host, 'seaweedfs-s3.ns.svc.cluster.local:8333');
    const ingress = validateHttpEndpoint('https://app.example.com/health?x=1');
    assert.equal(ingress?.url.toString(), 'https://app.example.com/health?x=1');
    assert.equal(validateHttpEndpoint('http://127.0.0.1:8333')?.host, '127.0.0.1:8333');
    assert.equal(validateHttpEndpoint('http://localhost:3000')?.host, 'localhost:3000');
  });

  it('rejects scheme smuggling, embedded credentials, and bad hostnames', () => {
    for (const bad of [
      'file:///etc/passwd',
      'gopher://example.com/',
      'http://user:pass@example.com/',
      'http://exa mple.com/',
      'not a url',
      '',
      'http://example.com:99999/',
    ]) {
      assert.equal(validateHttpEndpoint(bad), null, bad);
    }
  });
});

import { buildIngressUrl } from '../endpoint.js';

describe('buildIngressUrl (subdomain injection, CodeQL #325)', () => {
  it('builds catalog ingress URLs', () => {
    assert.equal(buildIngressUrl('nextcloud', 'example.com'), 'https://nextcloud.example.com');
    assert.equal(buildIngressUrl(undefined, 'example.com'), undefined);
  });

  it('rejects injected subdomains and domains', () => {
    for (const bad of ['169.254.169.254#', 'evil.example/x#', 'a.b', 'x@y', 'x/y', '-bad', '']) {
      assert.equal(buildIngressUrl(bad, 'example.com'), undefined, bad);
    }
    assert.equal(buildIngressUrl('app', 'evil.com#@169.254.169.254'), undefined);
  });
});
