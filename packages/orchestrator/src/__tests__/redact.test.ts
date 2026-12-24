import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  redactSensitiveArgs,
  redactText,
  redactSecretValues,
  redactManifestText,
  scrubUrlCredentials,
  isSecretKey,
  secretValuesFromConfig,
} from '../redact.js';
import { provisionK3sBatchNodes } from '../k3s/join.js';

const CANARY = 'canary-secret-value-12345';

describe('redact.ts — one redaction for all surfaces (S1-H1/S1-H5)', () => {
  it('redacts --token in space and = forms', () => {
    assert.deepEqual(redactSensitiveArgs(['--token', CANARY, 'get']), [
      '--token',
      '[redacted]',
      'get',
    ]);
    assert.deepEqual(redactSensitiveArgs([`--token=${CANARY}`]), ['--token=[redacted]']);
  });

  it('redacts helm --set password= including comma-joined pairs', () => {
    assert.deepEqual(redactSensitiveArgs(['--set', `password=${CANARY}`]), [
      '--set',
      'password=[redacted]',
    ]);
    assert.deepEqual(
      redactSensitiveArgs(['--set', `replicas=2,db.password=${CANARY},debug=true`]),
      ['--set', 'replicas=2,db.password=[redacted],debug=true']
    );
    assert.deepEqual(redactSensitiveArgs([`--set-string=api.token=${CANARY}`]), [
      '--set-string=api.token=[redacted]',
    ]);
  });

  it('scrubs URL userinfo in args and text', () => {
    const url = `https://user:${CANARY}@github.com/org/repo.git`;
    assert.equal(scrubUrlCredentials(url), 'https://user:[redacted]@github.com/org/repo.git');
    assert.ok(!redactSensitiveArgs(['clone', url]).join(' ').includes(CANARY));
    assert.ok(!redactText(`cloning ${url}`).includes(CANARY));
  });

  it('scrubs captured output: join summary, env assignment, --set', () => {
    const out = [
      `Join Token  : ${CANARY}`,
      `curl -sfL https://get.k3s.io | K3S_TOKEN=${CANARY} sh -s - agent`,
      `helm upgrade --set password=${CANARY} rel chart`,
      `kubectl get pods --token ${CANARY}`,
    ].join('\n');
    const scrubbed = redactText(out);
    assert.ok(!scrubbed.includes(CANARY), scrubbed);
    assert.ok(scrubbed.includes('[redacted]'));
  });

  it('value-based manifest scrubbing removes known secrets and their base64', () => {
    const yaml = `password: ${CANARY}\nencoded: ${Buffer.from(CANARY).toString('base64')}\nother: keep-me\n`;
    const scrubbed = redactSecretValues(yaml, [CANARY]);
    assert.ok(!scrubbed.includes(CANARY));
    assert.ok(!scrubbed.includes(Buffer.from(CANARY).toString('base64')));
    assert.ok(scrubbed.includes('keep-me'));
  });

  it('redactManifestText scrubs config secrets inside YAML strings', () => {
    const yaml = `values: |\n  adminPassword: ${CANARY}\n  host: example.com\n`;
    const scrubbed = redactManifestText(yaml, { THIS_APP_PASSWORD: CANARY, THIS_HOST: 'example.com' });
    assert.ok(!scrubbed.includes(CANARY));
    // Exact host-token match, not substring: includes('example.com')
    // would also match 'example.com.evil.test' (CodeQL
    // js/incomplete-url-substring-sanitization; same fix as #173).
    assert.ok(
      scrubbed
        .split(/[^A-Za-z0-9.-]+/)
        .some((tok) => tok === 'example.com' || tok.endsWith('.example.com'))
    );
  });
});

describe('batch-join target-less rejection (S1-H1)', () => {
  it('throws before spawning when neither targets nor targetsFile is given', () => {
    assert.throws(() => provisionK3sBatchNodes('/tmp', {}), /requires targets or targetsFile/);
    assert.throws(
      () => provisionK3sBatchNodes('/tmp', { targets: [] }),
      /requires targets or targetsFile/
    );
    assert.throws(
      () => provisionK3sBatchNodes('/tmp', { targetsFile: '  ' }),
      /requires targets or targetsFile/
    );
  });
});

describe('redaction scope: public certs and kubeconfig paths stay visible', () => {
  it('does not treat certificates, CA data, or kubeconfig paths as secrets', () => {
    for (const key of [
      'certificate',
      'clientCertificate',
      'certificate-authority-data',
      'kubeconfigPath',
      'KUBECONFIG_PATH',
      'author',
      'authority',
    ]) {
      assert.equal(isSecretKey(key), false, key);
    }
    for (const key of ['kubeconfig', 'clientKey', 'tlsKey', 'authToken', 'authorization']) {
      assert.equal(isSecretKey(key), true, key);
    }
  });

  it('keeps --set tls.certificate and KUBECONFIG_PATH visible, masks inline kubeconfig', () => {
    assert.deepEqual(
      redactSensitiveArgs(['--set', 'tls.certificate=-----BEGIN CERTIFICATE-----']),
      ['--set', 'tls.certificate=-----BEGIN CERTIFICATE-----']
    );
    assert.deepEqual(redactSensitiveArgs(['KUBECONFIG_PATH=/home/u/.kube/config']), [
      'KUBECONFIG_PATH=/home/u/.kube/config',
    ]);
    const masked = redactSensitiveArgs(['--set', 'kubeconfig=apiVersion-v1-inline']);
    assert.deepEqual(masked, ['--set', 'kubeconfig=[redacted]']);
  });

  it('secretValuesFromConfig skips CA certs and kubeconfig paths', () => {
    const values = secretValuesFromConfig({
      THIS_CA_CERTIFICATE: '-----BEGIN CERTIFICATE-----',
      THIS_KUBECONFIG_PATH: '/home/u/.kube/config',
      THIS_APP_TOKEN: 'tok-value-1234',
    });
    assert.deepEqual(values, ['tok-value-1234']);
  });
});
