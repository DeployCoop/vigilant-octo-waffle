/**
 * builder.ts local-registry regression: the local registry is
 * `localhost:5001` (kind-registry on 5001; see waffle/images.ts and
 * wasm.ts). `localhost:5000` is dead — nothing in this repo serves
 * a registry on port 5000 — so the builder must never point a push,
 * a log line, or a listed image at it.
 *
 * Failure-path regression (fix for the wart PR #163 found but did not
 * fix): buildLocalContainerImage used to swallow docker failures into
 * the logs and still return success: true for an image that was never
 * built. A docker failure — CLI absent, daemon unreachable, non-zero
 * build exit — now returns success: false with the error in the logs.
 * A failed push after a successful build keeps success: true (the
 * image exists) but reports pushedToRegistry: false.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { listLocalImages, buildLocalContainerImage } from '../builder.js';

// buildLocalContainerImage writes .tmp_build/Dockerfile into the cwd;
// remove it so the tests never dirty the tree.
function cleanTmpBuild(): void {
  fs.rmSync(path.join(process.cwd(), '.tmp_build'), { recursive: true, force: true });
}

// builder.ts resolves `docker` from process.env.PATH at spawn time, so
// tests drive the failure modes by swapping PATH — the same fake-bin-dir
// pattern executor-hardening.test.ts uses for kubectl.
function withPath(pathValue: string, fn: () => Promise<void>): Promise<void> {
  const savedPath = process.env.PATH;
  process.env.PATH = pathValue;
  return fn().finally(() => {
    process.env.PATH = savedPath;
  });
}

function writeDockerStub(binDir: string, script: string): void {
  fs.writeFileSync(path.join(binDir, 'docker'), script, { mode: 0o755 });
}

describe('builder local registry (localhost:5001)', () => {
  it('returns an honest empty list when docker is absent (no standby fabrication)', async () => {
    const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vow-builder-nodocker-'));
    try {
      await withPath(emptyDir, async () => {
        assert.deepEqual(await listLocalImages(), []);
      });
    } finally {
      fs.rmSync(emptyDir, { recursive: true, force: true });
    }
  });

  it('marks only the real local registry (5001, k3d-, vow-) as local, never 5000', async () => {
    const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vow-builder-stub-'));
    try {
      writeDockerStub(
        binDir,
        '#!/bin/sh\n' +
          "printf 'localhost:5001/vigilant-octo-waffle/web\\tlatest\\tsha256:abc\\t142.5MB\\t2026-12-24 00:00:00 +0000 UTC\\n'\n" +
          "printf 'docker.io/library/nginx\\t1.30-alpine\\tsha256:def\\t50MB\\t2026-12-24 00:00:00 +0000 UTC\\n'\n"
      );
      await withPath(binDir, async () => {
        const images = await listLocalImages();
        assert.equal(images.length, 2);
        assert.equal(images[0]?.repository, 'localhost:5001/vigilant-octo-waffle/web');
        assert.equal(images[0]?.isLocalRegistry, true);
        assert.equal(images[1]?.isLocalRegistry, false);
        for (const image of images) {
          assert.equal(
            image.repository.includes('localhost:5000'),
            false,
            `no image may point at the dead localhost:5000 registry: ${image.repository}`
          );
        }
      });
    } finally {
      fs.rmSync(binDir, { recursive: true, force: true });
    }
  });

  it('pushes to localhost:5001 and logs localhost:5001, never 5000', async () => {
    const tmpDir = path.join(process.cwd(), '.tmp_build');
    try {
      const result = await buildLocalContainerImage({
        imageName: 'wasm-test-image',
        tag: 'v1.0.0',
        dockerfileContent: 'FROM scratch\n',
        pushToLocalRegistry: true,
      });
      assert.equal(result.imageTag, 'localhost:5001/wasm-test-image:v1.0.0');
      assert.match(result.logs, /localhost:5001/);
      assert.equal(
        result.logs.includes('localhost:5000'),
        false,
        'build logs must never mention the dead localhost:5000 registry'
      );
    } finally {
      // buildLocalContainerImage writes .tmp_build/Dockerfile into the
      // cwd; remove it so the test never dirties the tree.
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('buildLocalContainerImage failure paths', () => {
  it('docker CLI absent → success: false with a clear error', async () => {
    // PATH with no docker in it at all: the spawn fails ENOENT. An
    // empty temp dir (rather than a munged real PATH) keeps the test
    // hermetic — it passes whether or not the machine has docker.
    const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vow-no-docker-'));
    try {
      await withPath(emptyDir, async () => {
        const result = await buildLocalContainerImage({
          imageName: 'wasm-test-image',
          tag: 'v1.0.0',
          dockerfileContent: 'FROM scratch\n',
          pushToLocalRegistry: false,
        });
        assert.equal(result.success, false, 'absent docker CLI must not report success');
        assert.equal(result.imageTag, 'wasm-test-image:v1.0.0');
        assert.equal(result.pushedToRegistry, false);
        assert.match(result.logs, /Failed to spawn docker/, 'logs must name the missing docker CLI');
        assert.match(result.logs, /ENOENT/, 'logs must carry the spawn ENOENT');
        assert.match(result.logs, /\[error\] Build encountered error:/);
      });
    } finally {
      cleanTmpBuild();
      fs.rmSync(emptyDir, { recursive: true, force: true });
    }
  });

  it('docker build failure (non-zero exit) → success: false', async () => {
    const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vow-fail-docker-'));
    try {
      writeDockerStub(
        binDir,
        '#!/bin/sh\necho "ERROR: failed to solve: dockerfile parse error" >&2\nexit 1\n'
      );
      await withPath(`${binDir}:${process.env.PATH ?? ''}`, async () => {
        const result = await buildLocalContainerImage({
          imageName: 'wasm-test-image',
          tag: 'v1.0.0',
          dockerfileContent: 'FROM scratch\n',
          pushToLocalRegistry: false,
        });
        assert.equal(result.success, false, 'failed build must not report success');
        assert.equal(result.imageTag, 'wasm-test-image:v1.0.0');
        assert.equal(result.pushedToRegistry, false);
        assert.match(
          result.logs,
          /failed to solve: dockerfile parse error/,
          'logs must carry the docker build stderr'
        );
      });
    } finally {
      cleanTmpBuild();
      fs.rmSync(binDir, { recursive: true, force: true });
    }
  });

  it('docker daemon unreachable → success: false', async () => {
    const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vow-nodaemon-docker-'));
    try {
      writeDockerStub(
        binDir,
        '#!/bin/sh\necho "Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?" >&2\nexit 1\n'
      );
      await withPath(`${binDir}:${process.env.PATH ?? ''}`, async () => {
        const result = await buildLocalContainerImage({
          imageName: 'wasm-test-image',
          tag: 'v1.0.0',
          dockerfileContent: 'FROM scratch\n',
          pushToLocalRegistry: false,
        });
        assert.equal(result.success, false, 'unreachable daemon must not report success');
        assert.match(result.logs, /Cannot connect to the Docker daemon/);
      });
    } finally {
      cleanTmpBuild();
      fs.rmSync(binDir, { recursive: true, force: true });
    }
  });

  it('push failure after a successful build → success stays true but pushedToRegistry is false', async () => {
    const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vow-failpush-docker-'));
    try {
      writeDockerStub(
        binDir,
        '#!/bin/sh\n' +
          'if [ "$1" = "build" ]; then echo "Successfully built fake-image-id"; exit 0; fi\n' +
          'if [ "$1" = "push" ]; then echo "denied: requested access to the resource is denied" >&2; exit 1; fi\n' +
          'exit 0\n'
      );
      await withPath(`${binDir}:${process.env.PATH ?? ''}`, async () => {
        const result = await buildLocalContainerImage({
          imageName: 'wasm-test-image',
          tag: 'v1.0.0',
          dockerfileContent: 'FROM scratch\n',
          pushToLocalRegistry: true,
        });
        // The image was built, so success stays true — but the failed
        // push must not be reported as a push.
        assert.equal(result.success, true);
        assert.equal(result.pushedToRegistry, false, 'failed push must not report pushedToRegistry');
        assert.match(result.logs, /Push failed for localhost:5001\/wasm-test-image:v1\.0\.0/);
        assert.match(result.logs, /requested access to the resource is denied/);
        assert.equal(
          result.logs.includes('Pushed digest for localhost:5001/wasm-test-image:v1.0.0 successfully'),
          false,
          'logs must not claim a push that failed'
        );
      });
    } finally {
      cleanTmpBuild();
      fs.rmSync(binDir, { recursive: true, force: true });
    }
  });
});
