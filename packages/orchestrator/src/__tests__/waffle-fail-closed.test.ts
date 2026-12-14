import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { buildSingleTarget } from '../waffle/images.js';
import { provisionSecrets } from '../waffle/secrets.js';
import { verifyStepHealth } from '../waffle/health.js';
import type { WaffleBuildTarget, WaffleStep } from '../waffle/schema.js';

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
