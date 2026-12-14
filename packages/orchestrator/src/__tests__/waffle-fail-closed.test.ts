import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { buildSingleTarget } from '../waffle/images.js';
import { provisionSecrets } from '../waffle/secrets.js';
import { verifyStepHealth } from '../waffle/health.js';
import type { WaffleBuildTarget, WaffleStep } from '../waffle/schema.js';
import { WaffleWatcher, type WaffleWatchTarget } from '../waffle/watcher.js';
import { execFileSync } from 'node:child_process';

/**
 * Batch D3–D5: waffle git refresh, secret sync, and step health
 * verification fail closed instead of building/deploying stale or
 * unverified state. External binaries are PATH stubs that log argv
 * and fail on demand (same pattern as waffle-watcher.test.ts).
 */
function makeStubDir(tmpDir: string, stubs: Record<string, string>): string {
  const stubDir = path.join(tmpDir, 'stubs');
  fs.mkdirSync(stubDir, { recursive: true });
  for (const [name, body] of Object.entries(stubs)) {
    fs.writeFileSync(path.join(stubDir, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
  }
  return stubDir;
}

async function withPath<T>(stubDir: string, fn: () => Promise<T>): Promise<T> {
  const origPath = process.env.PATH;
  process.env.PATH = `${stubDir}:${origPath}`;
  try {
    return await fn();
  } finally {
    process.env.PATH = origPath;
  }
}

describe('waffle fail-closed (Batch D3-D5)', () => {
  it('D3: git fetch failure aborts the build instead of building stale code', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'waffle-d3-fetch-'));
    const logFile = path.join(tmpDir, 'calls.log');
    const stubDir = makeStubDir(tmpDir, {
      git: `echo "git $*" >> "${logFile}"; echo "fatal: unable to access remote" >&2; exit 1`,
      docker: `echo "docker $*" >> "${logFile}"; exit 0`,
    });
    const context = path.join(tmpDir, 'app');
    fs.mkdirSync(path.join(context, '.git'), { recursive: true });
    const target: WaffleBuildTarget = {
      name: 'app',
      context: 'app',
      image: 'test/app',
      tag: 'latest',
      git: { repo: 'https://example.invalid/app.git', branch: 'main' },
    };
    try {
      await withPath(stubDir, async () => {
        await assert.rejects(
          buildSingleTarget(target, tmpDir, 'registry.example.com', () => {}),
          /git fetch --tags/
        );
      });
      const log = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : '';
      assert.ok(!log.includes('docker build'), `docker must not run after a failed fetch, got: ${log}`);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('D3: clone failure aborts the build', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'waffle-d3-clone-'));
    const logFile = path.join(tmpDir, 'calls.log');
    const stubDir = makeStubDir(tmpDir, {
      git: `echo "git $*" >> "${logFile}"; echo "fatal: repository not found" >&2; exit 128`,
      docker: `echo "docker $*" >> "${logFile}"; exit 0`,
    });
    fs.mkdirSync(path.join(tmpDir, 'app'), { recursive: true });
    const target: WaffleBuildTarget = {
      name: 'app',
      context: 'app',
      image: 'test/app',
      tag: 'latest',
      git: 'https://example.invalid/app.git',
    };
    try {
      await withPath(stubDir, async () => {
        await assert.rejects(
          buildSingleTarget(target, tmpDir, 'registry.example.com', () => {}),
          /git clone/
        );
      });
      const log = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : '';
      assert.ok(!log.includes('docker'), `docker must not run after a failed clone, got: ${log}`);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('D3: non-empty non-git clone directory is refused', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'waffle-d3-nogit-'));
    const stubDir = makeStubDir(tmpDir, {
      git: 'exit 0',
      docker: 'exit 0',
    });
    const context = path.join(tmpDir, 'app');
    fs.mkdirSync(context, { recursive: true });
    fs.writeFileSync(path.join(context, 'stale.txt'), 'unknown revision');
    const target: WaffleBuildTarget = {
      name: 'app',
      context: 'app',
      image: 'test/app',
      tag: 'latest',
      git: 'https://example.invalid/app.git',
    };
    try {
      await withPath(stubDir, async () => {
        await assert.rejects(
          buildSingleTarget(target, tmpDir, 'registry.example.com', () => {}),
          /not a git checkout/
        );
      });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('D4: secret sync failure propagates instead of deploying without the secret', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'waffle-d4-'));
    const stubDir = makeStubDir(tmpDir, {
      kubectl: 'echo "error: the server could not find the requested resource" >&2; exit 1',
    });
    try {
      await withPath(stubDir, async () => {
        await assert.rejects(
          provisionSecrets(
            [{ name: 'app-secret', literals: { TOKEN: 'literal-value' } }],
            'default',
            () => {},
            tmpDir,
            false
          ),
          /Secret "app-secret" sync failed/
        );
      });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('D5: rollout NotFound is tolerated, other rollout failures fail the step', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'waffle-d5-rollout-'));
    const modeFile = path.join(tmpDir, 'mode');
    const stubDir = makeStubDir(tmpDir, {
      kubectl: `if grep -qx notfound "${modeFile}"; then echo 'Error from server (NotFound): deployments.apps "app" not found' >&2; exit 1; fi; echo "error: deployment exceeded its progress deadline" >&2; exit 1`,
    });
    const step = { id: 'app', name: 'App', chart: './charts/app' } as WaffleStep;
    try {
      fs.writeFileSync(modeFile, 'notfound\n');
      await withPath(stubDir, async () => {
        await verifyStepHealth(step, 'default', () => {}, tmpDir);
      });
      fs.writeFileSync(modeFile, 'deadline\n');
      await withPath(stubDir, async () => {
        await assert.rejects(
          verifyStepHealth(step, 'default', () => {}, tmpDir),
          /Rollout health check failed/
        );
      });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('D5: podReady timeout fails the step', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'waffle-d5-podready-'));
    const stubDir = makeStubDir(tmpDir, {
      kubectl: 'echo "error: timed out waiting for the condition on pods/app-0" >&2; exit 1',
    });
    const step = {
      id: 'app',
      name: 'App',
      chart: './charts/app',
      healthCheck: { type: 'podReady', timeout: '1s' },
    } as WaffleStep;
    try {
      await withPath(stubDir, async () => {
        await assert.rejects(
          verifyStepHealth(step, 'default', () => {}, tmpDir),
          /kubectl wait podReady/
        );
      });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('waffle watcher fail-closed (Batch D6-D8)', () => {
  function watcherWithTarget(
    tmpDir: string,
    target: Partial<WaffleWatchTarget>,
    opts: { fetchRemote?: boolean } = {}
  ): WaffleWatcher {
    const watcher = new WaffleWatcher({
      projectRoot: tmpDir,
      fetchRemote: opts.fetchRemote ?? false,
      autoDeploy: false,
      logger: () => {},
    });
    const full: WaffleWatchTarget = {
      name: 'app',
      context: tmpDir,
      image: 'test/app',
      tag: 'latest',
      releaseName: 'app',
      namespace: 'default',
      ...target,
    };
    const internals = watcher as unknown as {
      targets: Map<string, WaffleWatchTarget>;
      pipeline: unknown;
      baseDir: string;
    };
    internals.targets.set(full.name, full);
    internals.pipeline = { metadata: { name: 'test' } };
    internals.baseDir = tmpDir;
    return watcher;
  }

  it('D6: failed rebuild does not advance recorded state; success does', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'waffle-d6-'));
    try {
      // A real git checkout whose HEAD differs from the recorded SHA.
      const git = (args: string[]) =>
        execFileSync('git', ['-C', tmpDir, '-c', 'user.email=t@example.invalid', '-c', 'user.name=T', ...args], {
          stdio: 'pipe',
        });
      git(['init', '-b', 'main']);
      fs.writeFileSync(path.join(tmpDir, 'f.txt'), 'one');
      git(['add', '.']);
      git(['commit', '-m', 'one']);
      const headSha = git(['rev-parse', 'HEAD']).toString().trim();

      const watcher = watcherWithTarget(tmpDir, { lastSha: '0'.repeat(40) });
      const internals = watcher as unknown as {
        rebuildTarget: (name: string) => Promise<Record<string, unknown>>;
      };
      internals.rebuildTarget = async () => ({
        target: 'app',
        image: 'test/app:latest',
        durationMs: 1,
        error: 'docker build failed',
      });
      await watcher.checkOnce();
      assert.equal(
        watcher.getTarget('app')!.lastSha,
        '0'.repeat(40),
        'failed rebuild must not advance lastSha'
      );

      internals.rebuildTarget = async () => ({
        target: 'app',
        image: 'test/app:latest',
        durationMs: 1,
      });
      await watcher.checkOnce();
      assert.equal(watcher.getTarget('app')!.lastSha, headSha, 'successful rebuild advances lastSha');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('D7: rollout matches deployment names exactly, never by substring', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'waffle-d7-'));
    const logFile = path.join(tmpDir, 'kubectl.log');
    const listFile = path.join(tmpDir, 'deployments.txt');
    const stubDir = makeStubDir(tmpDir, {
      kubectl: `echo "kubectl $*" >> "${logFile}"; if [[ "$1" == "get" ]]; then cat "${listFile}"; fi; exit 0`,
    });
    try {
      const watcher = watcherWithTarget(tmpDir, {});
      const rollout = (
        watcher as unknown as {
          rolloutTarget: (t: WaffleWatchTarget) => Promise<boolean>;
        }
      ).rolloutTarget.bind(watcher);
      const target = watcher.getTarget('app')!;

      fs.writeFileSync(listFile, 'app-canary app-worker\n');
      const matchedNone = await withPath(stubDir, () => rollout(target));
      assert.equal(matchedNone, false, 'substring-only deployments must not match');
      let log = fs.readFileSync(logFile, 'utf8');
      assert.ok(!log.includes('rollout restart'), `no restart may dispatch, got: ${log}`);

      fs.writeFileSync(listFile, 'app-canary app\n');
      const matchedExact = await withPath(stubDir, () => rollout(target));
      assert.equal(matchedExact, true);
      log = fs.readFileSync(logFile, 'utf8');
      assert.ok(log.includes('rollout restart deployment/app '), `exact deployment restarts, got: ${log}`);
      assert.ok(!log.includes('deployment/app-canary'), `canary must not restart, got: ${log}`);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('D8: fetchRemote fast-forwards to FETCH_HEAD and detects the remote commit', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'waffle-d8-ff-'));
    try {
      const origin = path.join(tmpDir, 'origin');
      const clone = path.join(tmpDir, 'clone');
      fs.mkdirSync(origin);
      const gitIn = (dir: string, args: string[]) =>
        execFileSync('git', ['-C', dir, '-c', 'user.email=t@example.invalid', '-c', 'user.name=T', ...args], {
          stdio: 'pipe',
        });
      gitIn(origin, ['init', '-b', 'main']);
      fs.writeFileSync(path.join(origin, 'f.txt'), 'one');
      gitIn(origin, ['add', '.']);
      gitIn(origin, ['commit', '-m', 'one']);
      execFileSync('git', ['clone', origin, clone], { stdio: 'pipe' });
      const firstSha = gitIn(clone, ['rev-parse', 'HEAD']).toString().trim();

      fs.writeFileSync(path.join(origin, 'f.txt'), 'two');
      gitIn(origin, ['commit', '-am', 'two']);
      const secondSha = gitIn(origin, ['rev-parse', 'HEAD']).toString().trim();

      const watcher = watcherWithTarget(clone, { lastSha: firstSha, gitBranch: 'main' }, { fetchRemote: true });
      const inspect = (
        watcher as unknown as {
          inspectTarget: (t: WaffleWatchTarget) => Promise<{ hasChanged: boolean; newSha?: string }>;
        }
      ).inspectTarget.bind(watcher);
      const info = await inspect(watcher.getTarget('app')!);
      assert.equal(info.hasChanged, true, 'remote commit must be detected');
      assert.equal(info.newSha, secondSha);
      assert.equal(
        gitIn(clone, ['rev-parse', 'HEAD']).toString().trim(),
        secondSha,
        'local checkout fast-forwarded to FETCH_HEAD'
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('D8: diverged checkout fails closed instead of building either side', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'waffle-d8-div-'));
    try {
      const origin = path.join(tmpDir, 'origin');
      const clone = path.join(tmpDir, 'clone');
      fs.mkdirSync(origin);
      const gitIn = (dir: string, args: string[]) =>
        execFileSync('git', ['-C', dir, '-c', 'user.email=t@example.invalid', '-c', 'user.name=T', ...args], {
          stdio: 'pipe',
        });
      gitIn(origin, ['init', '-b', 'main']);
      fs.writeFileSync(path.join(origin, 'f.txt'), 'one');
      gitIn(origin, ['add', '.']);
      gitIn(origin, ['commit', '-m', 'one']);
      execFileSync('git', ['clone', origin, clone], { stdio: 'pipe' });
      const baseSha = gitIn(clone, ['rev-parse', 'HEAD']).toString().trim();

      fs.writeFileSync(path.join(origin, 'f.txt'), 'remote');
      gitIn(origin, ['commit', '-am', 'remote']);
      fs.writeFileSync(path.join(clone, 'g.txt'), 'local');
      gitIn(clone, ['add', '.']);
      gitIn(clone, ['commit', '-m', 'local']);

      const watcher = watcherWithTarget(clone, { lastSha: baseSha, gitBranch: 'main' }, { fetchRemote: true });
      const inspect = (
        watcher as unknown as {
          inspectTarget: (t: WaffleWatchTarget) => Promise<unknown>;
        }
      ).inspectTarget.bind(watcher);
      await assert.rejects(inspect(watcher.getTarget('app')!), /diverged/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
