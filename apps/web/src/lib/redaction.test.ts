import { describe, it, expect } from 'vitest';
import { REDACTED_VALUE, isSecretKey, redactSecrets } from './redaction';
import { must } from '@/test-utils';

describe('isSecretKey', () => {
  it('matches secret-bearing key names', () => {
    for (const key of [
      'DB_PASSWORD',
      'postgres_password',
      'API_TOKEN',
      'VOW_API_TOKEN',
      'apiKey',
      'API_KEY',
      'PRIVATE_KEY',
      'client_secret',
      'AWS_ACCESS_KEY_ID',
      'encryptionKey',
      'credentials',
    ]) {
      expect(isSecretKey(key), key).toBe(true);
    }
  });

  it('matches the Batch F4 gaps: clientKey, tlsKey, bare key, bare kubeconfig', () => {
    for (const key of [
      'clientKey',
      'client_key',
      'CLIENT_KEY',
      'tlsKey',
      'tls_key',
      'key',
      'KEY',
      'kubeconfig',
      'KUBECONFIG',
    ]) {
      expect(isSecretKey(key), key).toBe(true);
    }
  });

  it('does not match ordinary config keys', () => {
    for (const key of [
      'THIS_DOMAIN', 'APP_NAME', 'ENABLED', 'NAMESPACE', 'monkey', 'keyboard',
      // Public material / locations, not secrets:
      'certificate', 'clientCertificate', 'tlsCertificate',
      'certificate-authority-data', 'kubeconfigPath', 'KUBECONFIG_PATH',
      'kubeconfig-file',
    ]) {
      expect(isSecretKey(key), key).toBe(false);
    }
  });
});

describe('redactSecrets', () => {
  it('masks secret string values and leaves the rest untouched', () => {
    const input = {
      config: {
        THIS_DOMAIN: 'waffle.local',
        DB_PASSWORD: 'hunter2',
        API_TOKEN: 'tok_123',
        EMPTY_SECRET: '',
        RETRY_COUNT: 3,
      },
    };
    const out = redactSecrets(input);
    expect(out.config.THIS_DOMAIN).toBe('waffle.local');
    expect(out.config.DB_PASSWORD).toBe(REDACTED_VALUE);
    expect(out.config.API_TOKEN).toBe(REDACTED_VALUE);
    // Empty strings and non-strings under secret-ish names are flags, not secrets.
    expect(out.config.EMPTY_SECRET).toBe('');
    expect(out.config.RETRY_COUNT).toBe(3);
  });

  it('walks nested objects and arrays without mutating the input', () => {
    const input = {
      profiles: [{ name: 'prod', nested: { GITHUB_TOKEN: 'ghp_x' } }],
    };
    const out = redactSecrets(input);
    expect(must(out.profiles[0], 'redacted profile').nested.GITHUB_TOKEN).toBe(REDACTED_VALUE);
    expect(must(out.profiles[0], 'redacted profile').name).toBe('prod');
    expect(must(input.profiles[0], 'input profile').nested.GITHUB_TOKEN).toBe('ghp_x');
  });

  it('masks the Batch F4 key names in nested responses', () => {
    const input = {
      tls: {
        clientKey: '-----BEGIN PRIVATE KEY-----',
        tlsKey: '-----BEGIN PRIVATE KEY-----',
        certificate: '-----BEGIN CERTIFICATE-----',
        kubeconfig: 'apiVersion: v1\nusers:\n- user:\n    token: abc',
      },
      generic: { key: 's3cr3t', keyboard: 'us', monkey: 'banana' },
    };
    const out = redactSecrets(input);
    expect(out.tls.clientKey).toBe(REDACTED_VALUE);
    expect(out.tls.tlsKey).toBe(REDACTED_VALUE);
    // Certificates are public material: visible.
    expect(out.tls.certificate).toBe('-----BEGIN CERTIFICATE-----');
    expect(out.tls.kubeconfig).toBe(REDACTED_VALUE);
    expect(out.generic.key).toBe(REDACTED_VALUE);
    // Near-misses stay visible: 'keyboard'/'monkey' merely contain 'key'.
    expect(out.generic.keyboard).toBe('us');
    expect(out.generic.monkey).toBe('banana');
  });

  it('passes primitives through', () => {
    expect(redactSecrets('plain')).toBe('plain');
    expect(redactSecrets(42)).toBe(42);
    expect(redactSecrets(null)).toBe(null);
  });
});
