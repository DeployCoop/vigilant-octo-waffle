/**
 * Regression tests for the 2026-10-14 bug sweep (shell-injection class):
 * command execution must be argv-based. Values that used to be
 * interpolated into /bin/sh -c strings (with JSON.stringify misused as
 * quoting) must reach the binary literally — `$(...)`, backticks, `;`
 * and friends are data, never syntax.
 */
import { describe, it, before, after } from 'node:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import assert from 'node:assert/strict';
import {
  execFileAsync,
  pipeExecs,
  assertK8sLabel,
  assertK8sObjectName,
  assertImageRef,
  scrubUrlCredentials,
  ExecArgvError,
} from '../exec-argv.js';
import { ALLOWED_EXECUTABLES, spawnableCommand } from '../validate.js';

describe('execFileAsync (argv execution)', () => {
  // Batch A: execFileAsync validates under the internal policy, so
  // these mechanics tests run allowlisted shapes only (echo, git, and
  // project scripts under a temp src/).
  let proj: string;
  before(() => {
    proj = fs.mkdtempSync(path.join(os.tmpdir(), 'vow-execargv-'));
    fs.mkdirSync(path.join(proj, 'src'), { recursive: true });
    fs.writeFileSync(path.join(proj, 'src', 'cat.sh'), '#!/bin/bash\nexec cat\n');
    fs.writeFileSync(path.join(proj, 'src', 'sleep.sh'), '#!/bin/bash\nexec sleep 5\n');
    fs.writeFileSync(
      path.join(proj, 'src', 'fail.sh'),
      '#!/bin/bash\necho out; echo err 1>&2; exit 3\n'
    );
  });
  after(() => fs.rmSync(proj, { recursive: true, force: true }));

  it('passes shell metacharacters literally', async () => {
    const payload = '$(echo PWNED) `echo PWNED` ; echo PWNED | cat #';
    const { stdout } = await execFileAsync('echo', [payload]);
    assert.equal(stdout.trim(), payload);
  });

  it('rejects on non-zero exit and carries stderr', async () => {
    await assert.rejects(
      execFileAsync('bash', ['src/fail.sh'], { cwd: proj }),
      (err: ExecArgvError) => {
        assert.equal(err.code, 3);
        assert.match(err.stderr, /err/);
        return true;
      }
    );
  });

  it('feeds stdin input', async () => {
    const { stdout } = await execFileAsync('bash', ['src/cat.sh'], {
      cwd: proj,
      input: 'hello-stdin',
    });
    assert.equal(stdout, 'hello-stdin');
  });

  it('enforces timeoutMs', async () => {
    await assert.rejects(
      execFileAsync('bash', ['src/sleep.sh'], { cwd: proj, timeoutMs: 150 }),
      /timed out/
    );
  });

  it('validates under the internal policy (Batch A choke point)', async () => {
    await assert.rejects(
      execFileAsync('kubectl', ['exec', 'pod', '--', 'sh']),
      /allowlist/
    );
    await assert.rejects(
      execFileAsync('kubectl', ['--kubeconfig', '/tmp/k', 'get', 'pods']),
      /allowlist/
    );
    await assert.rejects(execFileAsync('sh', ['-c', 'id']), /allowlist/);
  });
});

describe('spawnableCommand (constant command table)', () => {
  it('covers every allowlisted binary plus bash and sudo, nothing else', () => {
    for (const binary of ALLOWED_EXECUTABLES) {
      assert.equal(spawnableCommand(binary), binary);
    }
    assert.equal(spawnableCommand('bash'), 'bash');
    assert.equal(spawnableCommand('sudo'), 'sudo');
    assert.equal(spawnableCommand('sh'), undefined);
    assert.equal(spawnableCommand('/bin/bash'), undefined);
    assert.equal(spawnableCommand(undefined), undefined);
  });
});

describe('pipeExecs', () => {
  let proj: string;
  before(() => {
    proj = fs.mkdtempSync(path.join(os.tmpdir(), 'vow-pipe-'));
    fs.mkdirSync(path.join(proj, 'src'), { recursive: true });
    fs.writeFileSync(path.join(proj, 'src', 'cat.sh'), '#!/bin/bash\nexec cat\n');
  });
  after(() => fs.rmSync(proj, { recursive: true, force: true }));

  it('streams producer stdout into consumer stdin', async () => {
    const { stdout } = await pipeExecs(
      { file: 'echo', args: ['hello-pipe'] },
      { file: 'bash', args: ['src/cat.sh'] },
      { cwd: proj }
    );
    assert.equal(stdout, 'hello-pipe\n');
  });

  it('rejects when the producer fails', async () => {
    await assert.rejects(
      pipeExecs(
        { file: 'git', args: ['rev-parse', 'HEAD'] },
        { file: 'bash', args: ['src/cat.sh'] },
        { cwd: proj }
      )
    );
  });

  it('validates both pipe sides (sudo needs its named exemption)', async () => {
    await assert.rejects(
      pipeExecs(
        { file: 'echo', args: ['x'] },
        { file: 'sudo', args: ['k3s', 'ctr', 'images', 'import', '-'] }
      ),
      /allowlist/
    );
  });
});

describe('error labels redact credentials (bug-hunt Batch A5 follow-up)', () => {
  it('never echoes --token values in rejection messages', async () => {
    await assert.rejects(
      execFileAsync('kubectl', ['--token', 's3cret-value', 'get', 'pods']),
      (err: ExecArgvError) => {
        assert.doesNotMatch(err.message, /s3cret-value/);
        return true;
      }
    );
  });

  it('redacts URL-embedded credentials from failure labels', async () => {
    // git clone of a credentialed URL into a path that cannot be
    // created fails locally; the label must scrub the userinfo.
    await assert.rejects(
      execFileAsync('git', [
        'clone',
        'https://user:s3cret@host.example/repo.git',
        '/proc/definitely-not-writable/repo',
      ]),
      (err: ExecArgvError) => {
        assert.doesNotMatch(err.message, /s3cret/);
        assert.match(err.message, /user:\[redacted\]@host\.example/);
        return true;
      }
    );
  });
});

describe('scrubUrlCredentials (CodeQL js/polynomial-redos fix)', () => {
  it('redacts URL credentials and leaves everything else alone', () => {
    const cases: Array<[string, string]> = [
      ['https://user:s3cret@host.example/repo.git', 'https://user:[redacted]@host.example/repo.git'],
      ['https://user@host.example/repo.git', 'https://user@host.example/repo.git'],
      ['https://host:8080/path', 'https://host:8080/path'],
      ['https://user:pa/ss@host', 'https://user:[redacted]@host'],
      ['https://user:pa ss@host', 'https://user:pa ss@host'],
      ['https://us@er:pass@host', 'https://us@er:[redacted]@host'],
      ['https://user:@host', 'https://user:@host'],
      ['https://:pass@host', 'https://:pass@host'],
      ['git@github.com:user/repo.git', 'git@github.com:user/repo.git'],
      ['ssh://git@github.com:22/repo', 'ssh://git@github.com:22/repo'],
      ['https://a:b@h1 and https://c:d@h2', 'https://a:[redacted]@h1 and https://c:[redacted]@h2'],
      ['plain-arg', 'plain-arg'],
      ['', ''],
    ];
    for (const [input, expected] of cases) {
      assert.equal(scrubUrlCredentials(input), expected, JSON.stringify(input));
    }
  });

  it('handles the CodeQL pathological input in linear time', () => {
    // The old regex took 5.3s on this exact shape at 20k repetitions
    // (400ms at 5k); the indexOf scan must stay well under a second.
    const hostile = '://!:' + '://!:!'.repeat(20000);
    const t0 = Date.now();
    const out = scrubUrlCredentials(hostile);
    const elapsed = Date.now() - t0;
    assert.equal(out, hostile);
    assert.ok(elapsed < 1000, `took ${elapsed}ms`);
  });
});

describe('input validators', () => {
  it('accepts legal names and rejects flag-shaped / illegal values', () => {
    assert.equal(assertK8sLabel('my-pod-1', 'pod name'), 'my-pod-1');
    assert.equal(assertK8sObjectName('app.example-1', 'application name'), 'app.example-1');
    // Dotted hostnames are legal node/pod names (RFC 1123 subdomain).
    assert.equal(assertK8sObjectName('node1.example.com', 'node name'), 'node1.example.com');
    assert.equal(
      assertK8sObjectName('ip-10-0-0-1.ec2.internal', 'node name'),
      'ip-10-0-0-1.ec2.internal'
    );
    assert.throws(() => assertK8sLabel('node1.example.com', 'namespace'), /Invalid namespace/);
    for (const bad of ['a..b', 'a-.b', 'a.-b', '.a', 'a.']) {
      assert.throws(() => assertK8sObjectName(bad, 'node name'), /Invalid node name/);
    }
    for (const bad of ['-n', '--help', 'a b', 'a;b', 'a$(id)', '', 'A_upper', 'a/b']) {
      assert.throws(() => assertK8sLabel(bad, 'pod name'), /Invalid pod name/);
      assert.throws(() => assertK8sObjectName(bad, 'application name'), /Invalid application name/);
    }
    assert.equal(assertImageRef('localhost:5001/img:tag'), 'localhost:5001/img:tag');
    assert.throws(() => assertImageRef('-t evil'), /Invalid image reference/);
    assert.throws(() => assertImageRef('img; rm -rf /'), /Invalid image reference/);
  });
});
