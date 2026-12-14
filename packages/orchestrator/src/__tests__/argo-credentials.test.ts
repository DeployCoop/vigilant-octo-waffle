import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { findProjectRoot } from '../config.js';

/**
 * Grep-guard (bug-hunt S5-H3): no literal password values in argo/.
 * Credentials must be ${THIS_...} placeholders resolved from the
 * operator's env. The allowlist below is exact-match and shrink-only:
 * each entry names a known non-credential (a secret *key name*) or a
 * frozen chart-default value scheduled for removal; a stale entry
 * (no longer present) fails the test so the list cannot rot.
 */
const ALLOWLIST: Array<{ file: string; key: string; reason: string }> = [
  {
    file: 'argo/openproject/argocd.yaml',
    key: 'password',
    reason: 'secretKeys.password names the key inside an existing Secret, not a credential',
  },
  {
    file: 'argo/seaweedFS/argocd.yaml',
    key: 'adminPassword',
    reason: 'frozen chart-default value in the untrimmed values copy; removed by the SeaweedFS trim',
  },
  {
    file: 'argo/nextcloud/argocd.yaml',
    key: 'password',
    reason: 'dead bitnami-shaped externalDatabase block (render-verified absent); removed with the dead keys',
  },
];

function* yamlFiles(dir: string): Generator<string> {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* yamlFiles(full);
    else if (entry.name.endsWith('.yaml') || entry.name.endsWith('.yml')) yield full;
  }
}

describe('argo/ credential literals guard', () => {
  it('finds no literal password values outside the exact allowlist', () => {
    const root = findProjectRoot();
    const found: Array<{ file: string; key: string; line: number }> = [];
    for (const file of yamlFiles(path.join(root, 'argo'))) {
      const rel = path.relative(root, file);
      const lines = fs.readFileSync(file, 'utf-8').split('\n');
      lines.forEach((line, idx) => {
        if (line.trim().startsWith('#')) return;
        const match = /^\s*"?([A-Za-z0-9_.-]*(?:password|passwd)[A-Za-z0-9_.-]*)"?\s*:\s*(\S.*)$/i.exec(line);
        if (!match) return;
        const key = match[1];
        // Key-name references (passwordKey, secretName, ...) are not values.
        if (/(key|name)$/i.test(key)) return;
        // Only keys that END in password/passwd carry a credential
        // value (passwordEntries, passwordFilePath, AUTH_MIN_PASSWORD_LENGTH
        // and friends are config, not secrets).
        if (!/(password|passwd)$/i.test(key)) return;
        const value = match[2].trim().replace(/^["']|["']$/g, '');
        if (!value || value.includes('${') || ['null', '~', '{}', '[]'].includes(value)) return;
        found.push({ file: rel, key, line: idx + 1 });
      });
    }
    const unexpected = found.filter(
      (f) => !ALLOWLIST.some((a) => a.file === f.file && a.key === f.key)
    );
    assert.deepEqual(
      unexpected,
      [],
      `literal password values in argo/ (template them as \${THIS_...}): ${JSON.stringify(unexpected)}`
    );
    // Shrink-only: every allowlist entry must still match a real line.
    for (const entry of ALLOWLIST) {
      assert.ok(
        found.some((f) => f.file === entry.file && f.key === entry.key),
        `stale allowlist entry ${entry.file} ${entry.key} (${entry.reason}) — remove it`
      );
    }
  });

  it('harbor credentials are placeholders and THIS_HARBOR_PASSWORD is consumed', () => {
    const root = findProjectRoot();
    const harbor = fs.readFileSync(path.join(root, 'argo/goharbor/argocd.yaml'), 'utf-8');
    assert.ok(harbor.includes('password: ${THIS_HARBOR_REGISTRY_PASSWORD}'));
    assert.ok(harbor.includes('password: ${THIS_HARBOR_DB_PASSWORD}'));
    assert.ok(harbor.includes('harborAdminPassword: ${THIS_HARBOR_PASSWORD}'));
    assert.ok(!harbor.includes('${THIS_SECRET}'), 'undefined THIS_SECRET placeholder is gone');
    for (const envFile of ['src/default.env', 'src/example.env']) {
      const env = fs.readFileSync(path.join(root, envFile), 'utf-8');
      for (const name of [
        'THIS_HARBOR_REGISTRY_PASSWORD',
        'THIS_HARBOR_DB_PASSWORD',
        'THIS_AIRFLOW_ADMIN_PASSWORD',
      ]) {
        assert.ok(env.includes(name), `${envFile} defines ${name}`);
      }
    }
  });
});
