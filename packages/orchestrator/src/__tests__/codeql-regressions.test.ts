/**
 * Regression tests for the 2026-10-15 CodeQL triage sweep.
 *
 * Each test pins the fix for one verified REAL alert (or a residual found
 * alongside one): .env shell inertness (#50), scrypt password storage (#53),
 * antigravity custom-endpoint SSRF confinement (#20/#21), manifest-detection
 * ReDoS (#5–#16), and IP-literal validation for ssh peer targets.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { parseEnvFile, saveEnvFile } from '../config.js';
import { hashPassword, hashToken, verifyTokenHash } from '../authz.js';
import {
  isAllowedCustomEndpoint,
  stripTrailingSlashes,
} from '../antigravity/providers.js';
import { detectManifestPatch } from '../antigravity/engine.js';
import { isIpAddressLiteral } from '../exec-argv.js';
import { validateCommand } from '../executor.js';
import {
  WaffleRunner,
  resolvePathWithinBase,
  assertSafeGitValue,
} from '../waffle/runner.js';

test('.env values with shell metacharacters are inert when sourced and round-trip exactly', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vow-env-'));
  const marker = path.join(dir, 'pwned');
  const payloads: Record<string, string> = {
    VOW_A: `$(touch ${marker})`,
    VOW_B: '`touch ' + marker + '`',
    VOW_C: 'quote " and back\\slash and $HOME and \\$(nope)',
    VOW_D: 'plain value 123',
  };
  saveEnvFile(dir, payloads);

  // Round-trip through the TS parser must be exact.
  const parsed = parseEnvFile(fs.readFileSync(path.join(dir, '.env'), 'utf-8'));
  for (const [k, v] of Object.entries(payloads)) {
    assert.equal(parsed[k], v, `parseEnvFile round-trip for ${k}`);
  }

  // Sourcing in bash must produce the literal values and execute nothing.
  for (const k of Object.keys(payloads)) {
    const out = execFileSync(
      'bash',
      ['-c', 'set -a; source "$1"; printf %s "${!2}"', 'bash', path.join(dir, '.env'), k],
      { encoding: 'utf-8' }
    );
    assert.equal(out, payloads[k], `bash-sourced value for ${k}`);
  }
  assert.equal(fs.existsSync(marker), false, 'payload executed during source');
});

test('user-chosen passwords are stored with scrypt and verify; legacy sha256 tokens still verify', () => {
  const stored = hashPassword('correct horse battery staple');
  assert.ok(stored.startsWith('scrypt:'), `expected scrypt scheme, got ${stored.slice(0, 12)}`);
  assert.equal(verifyTokenHash('correct horse battery staple', stored), true);
  assert.equal(verifyTokenHash('wrong password', stored), false);
  assert.equal(verifyTokenHash('correct horse battery staple', 'scrypt:zz:yy'), false);
  assert.equal(verifyTokenHash('correct horse battery staple', 'scrypt:onlyone'), false);

  const token = 'vow_' + 'a'.repeat(43);
  const tokenHash = hashToken(token);
  assert.ok(tokenHash.startsWith('sha256:'));
  assert.equal(verifyTokenHash(token, tokenHash), true);
  assert.equal(verifyTokenHash('vow_wrong', tokenHash), false);
});

test('custom model endpoints are confined to loopback/LAN targets', () => {
  const allowed = [
    'http://localhost:11434',
    'http://127.0.0.1:11434',
    'http://127.5.0.9:8000',
    'http://10.0.0.5:11434',
    'http://172.16.3.4:8000',
    'http://172.31.255.255:8000',
    'http://192.168.1.50:11434',
    'http://[::1]:11434',
    'http://[fd00::7]:8000',
    'http://ollama:11434',
    'http://myhost.local:11434',
    'https://models.lan:8443',
    'http://ollama.default.svc:11434',
  ];
  const denied = [
    'http://169.254.169.254/latest/meta-data/',
    'http://[fe80::1]:11434',
    'http://8.8.8.8:11434',
    'http://172.32.0.1:8000',
    'http://192.169.0.1:8000',
    'https://example.com:11434',
    'http://models.example.org:8000',
    'file:///etc/passwd',
    'gopher://127.0.0.1:70/',
    'not a url',
    'http://256.1.1.1:11434',
  ];
  for (const u of allowed) assert.equal(isAllowedCustomEndpoint(u), true, u);
  for (const u of denied) assert.equal(isAllowedCustomEndpoint(u), false, u);
});

test('stripTrailingSlashes is exact', () => {
  assert.equal(stripTrailingSlashes('http://localhost:11434'), 'http://localhost:11434');
  assert.equal(stripTrailingSlashes('http://localhost:11434/'), 'http://localhost:11434');
  assert.equal(stripTrailingSlashes('http://localhost:11434////'), 'http://localhost:11434');
  assert.equal(stripTrailingSlashes('///'), '');
  assert.equal(stripTrailingSlashes(''), '');
  assert.equal(stripTrailingSlashes('/a/b/'), '/a/b');
});

test('detectManifestPatch stays correct and linear on adversarial whitespace', () => {
  const good =
    'Here you go:\n\n```yaml\napiVersion: argoproj.io/v1alpha1\nkind: Application\nmetadata:\n  name: demo\n  namespace: argocd\nspec:\n  project: default\n```\n';
  const found = detectManifestPatch(good);
  assert.equal(found.length, 1);
  assert.equal(found[0].kind, 'Application');
  assert.equal(found[0].name, 'demo');
  assert.equal(found[0].namespace, 'argocd');
  assert.equal(found[0].isArgoApp, true);

  // Unterminated fence + whitespace runs: the pre-fix regexes backtracked
  // quadratically here (measured ~1.4s per 20KB across the regex family).
  const adversarial = '```yaml' + '\n '.repeat(50_000) + 'kind:';
  const started = Date.now();
  const none = detectManifestPatch(adversarial);
  const elapsed = Date.now() - started;
  assert.ok(Array.isArray(none));
  assert.ok(elapsed < 5000, `detectManifestPatch took ${elapsed}ms on adversarial input`);
});

test('isIpAddressLiteral accepts real IPs and rejects option-smuggling values', () => {
  for (const ok of ['192.168.1.50', '10.0.0.1', '255.255.255.0', '::1', 'fd00::7', '2001:db8::1']) {
    assert.equal(isIpAddressLiteral(ok), true, ok);
  }
  for (const bad of ['-oProxyCommand=id', '256.1.1.1', 'example.com', '', '1.2.3', '1.2.3.4.5', '-o']) {
    assert.equal(isIpAddressLiteral(bad), false, bad);
  }
});

// ---------------------------------------------------------------------------
// CodeQL round 3 (2026-10-22): WaffleRunner.buildSingleTarget hardening
// (js/path-injection, js/shell-command-constructed-from-input). Execution
// there is argv-form (no shell), but blueprint-supplied paths could escape
// the project directory via ../ segments, and blueprint-supplied git
// values beginning with '-' would be parsed as git options by clone /
// checkout / pull. buildSingleTarget now validates both before any
// subprocess runs; these tests pin the rejections. None of them spawns
// git or docker: validation precedes every exec, and the dockerfile case
// passes a non-localhost registry so ensureLocalRegistry is a no-op.
// ---------------------------------------------------------------------------

test('resolvePathWithinBase keeps build paths inside their base directory', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'vow-confine-'));
  assert.equal(resolvePathWithinBase(base, '.', 'tgt', 'context'), path.resolve(base));
  assert.equal(
    resolvePathWithinBase(base, 'app/sub', 'tgt', 'context'),
    path.join(base, 'app', 'sub')
  );
  assert.throws(
    () => resolvePathWithinBase(base, '../outside', 'tgt', 'context'),
    /Build target "tgt": context path "\.\.\/outside" resolves outside its base directory/
  );
  assert.throws(
    () => resolvePathWithinBase(base, '/etc', 'tgt', 'context'),
    /resolves outside its base directory/
  );
});

test('resolvePathWithinBase rejects symlink escapes while allowing in-base symlinks', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'vow-confine-sym-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'vow-confine-out-'));
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'x');
  // A symlink inside the base pointing outside: the lexical path looks
  // in-bounds, but the filesystem resolves it outside (bug-hunt A7).
  fs.symlinkSync(outside, path.join(base, 'link'));
  assert.throws(
    () => resolvePathWithinBase(base, 'link/secret.txt', 'tgt', 'context'),
    /resolves outside its base directory/
  );
  // Not-yet-existing paths under the escaping symlink are rejected too
  // (the nearest existing ancestor is resolved through the link).
  assert.throws(
    () => resolvePathWithinBase(base, 'link/not-yet-created.txt', 'tgt', 'context'),
    /resolves outside its base directory/
  );
  // A symlink to a directory inside the base still resolves inside, and
  // the lexical path is what is returned.
  const inner = path.join(base, 'inner');
  fs.mkdirSync(inner);
  fs.symlinkSync(inner, path.join(base, 'inner-link'));
  assert.equal(
    resolvePathWithinBase(base, 'inner-link/file.txt', 'tgt', 'context'),
    path.join(base, 'inner-link', 'file.txt')
  );
});

test('validateCommand rejects bash scripts that are symlinks escaping the project root', () => {
  const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'vow-bash-sym-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'vow-bash-out-'));
  fs.mkdirSync(path.join(proj, 'src'), { recursive: true });
  fs.writeFileSync(path.join(outside, 'evil.sh'), '#!/bin/bash\necho hi\n');
  fs.symlinkSync(path.join(outside, 'evil.sh'), path.join(proj, 'src', 'link.sh'));
  const res = validateCommand('bash', ['src/link.sh'], proj, 'internal');
  assert.equal(res.allowed, false, res.reason ?? 'expected rejection');
  assert.match(res.reason ?? '', /symlink escape/);
  // Positive control: a regular in-project script still passes.
  fs.writeFileSync(path.join(proj, 'src', 'real.sh'), '#!/bin/bash\necho hi\n');
  assert.equal(validateCommand('bash', ['src/real.sh'], proj, 'internal').allowed, true);
});

test('assertSafeGitValue rejects git option smuggling and accepts real refs', () => {
  for (const bad of ['-c', '--upload-pack=touch /tmp/pwn', '-oProxyCommand=id']) {
    assert.throws(
      () => assertSafeGitValue('tgt', 'repo', bad),
      /Build target "tgt": git repo .* must not begin with '-'/
    );
  }
  for (const ok of [
    'https://github.com/org/repo.git',
    'git@github.com:org/repo.git',
    'main',
    'v1.2.3',
    '0123456789abcdef0123456789abcdef01234567',
  ]) {
    assert.doesNotThrow(() => assertSafeGitValue('tgt', 'branch', ok));
  }
});

test('buildSingleTarget rejects an escaping build context before any subprocess runs', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'vow-build-'));
  const runner = new WaffleRunner(base);
  await assert.rejects(
    runner.buildSingleTarget({ name: 'evil', context: '../outside', image: 'app' }, base),
    /Build target "evil": context path "\.\.\/outside" resolves outside its base directory/
  );
  await assert.rejects(
    runner.buildSingleTarget(
      { name: 'evil', context: 'app', image: 'app', git: { repo: 'https://example.com/r.git', dir: '../clone' } },
      base
    ),
    /Build target "evil": git dir path "\.\.\/clone" resolves outside its base directory/
  );
});

test('buildSingleTarget rejects git values that would be parsed as options', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'vow-build-'));
  const runner = new WaffleRunner(base);
  await assert.rejects(
    runner.buildSingleTarget(
      { name: 'evil', context: 'app', image: 'app', git: '--upload-pack=touch /tmp/pwn' },
      base
    ),
    /Build target "evil": git repo .* must not begin with '-'/
  );
  await assert.rejects(
    runner.buildSingleTarget(
      {
        name: 'evil',
        context: 'app',
        image: 'app',
        git: { repo: 'https://example.com/r.git', branch: '-c core.sshCommand=id' },
      },
      base
    ),
    /Build target "evil": git branch .* must not begin with '-'/
  );
  await assert.rejects(
    runner.buildSingleTarget(
      {
        name: 'evil',
        context: 'app',
        image: 'app',
        git: { repo: 'https://example.com/r.git', tag: '-d' },
      },
      base
    ),
    /Build target "evil": git tag .* must not begin with '-'/
  );
});

test('buildSingleTarget rejects a dockerfile that escapes the build context', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'vow-build-'));
  const runner = new WaffleRunner(base);
  await assert.rejects(
    runner.buildSingleTarget(
      { name: 'evil', context: 'app', dockerfile: '../../etc/Dockerfile', image: 'app' },
      base,
      'example.invalid:5000'
    ),
    /Build target "evil": dockerfile path .* resolves outside its base directory/
  );
});

test('buildSingleTarget still accepts a well-formed target (dry run)', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'vow-build-'));
  const runner = new WaffleRunner(base);
  // Passes the new validation and reaches the dry-run simulation unchanged.
  await runner.buildSingleTarget(
    {
      name: 'ok',
      context: 'app',
      dockerfile: 'Dockerfile.web',
      image: 'app',
      git: { repo: 'https://github.com/org/repo.git', branch: 'main', dir: 'app' },
    },
    base,
    'localhost:5001',
    true
  );
});

test('validateCommand normalizes cwd to a verified directory (CodeQL #321)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vow-cwd-'));
  const link = path.join(dir, 'link');
  fs.symlinkSync(dir, link);
  const ok = validateCommand('kubectl', ['get', 'pods'], link, 'internal');
  assert.equal(ok.allowed, true);
  assert.equal(ok.normalizedCwd, fs.realpathSync(dir));
  // Nonexistent cwd and file-as-cwd fail closed instead of spawn ENOENT.
  const missing = validateCommand('kubectl', ['get', 'pods'], path.join(dir, 'nope'), 'internal');
  assert.equal(missing.allowed, false);
  assert.match(missing.reason ?? '', /Working directory/);
  const file = path.join(dir, 'file.txt');
  fs.writeFileSync(file, 'x');
  assert.equal(validateCommand('kubectl', ['get', 'pods'], file, 'internal').allowed, false);
});

test('runCommand confines spawn cwd to its root (CodeQL #321)', async () => {
  const { ProcessManager } = await import('../executor.js');
  const pm = new ProcessManager();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vow-confine-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'vow-outside-'));
  // Outside the default project root and no explicit cwdRoot: throws.
  assert.throws(
    () => pm.runCommand('echo', ['hi'], { cwd: outside, persist: false }),
    /outside its confinement root/
  );
  // Prefix collision is not confinement.
  assert.throws(
    () => pm.runCommand('echo', ['hi'], { cwd: outside, cwdRoot: root, persist: false }),
    /outside its confinement root/
  );
  // Explicit root covering the cwd spawns fine.
  const task = pm.runCommand('echo', ['hi'], { cwd: root, cwdRoot: root, persist: false });
  assert.ok(task.id);
});
