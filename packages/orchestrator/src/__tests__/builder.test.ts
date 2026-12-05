/**
 * builder.ts local-registry regression: the local registry is
 * `localhost:5001` (kind-registry on 5001; see waffle/images.ts and
 * wasm.ts). `localhost:5000` is dead — nothing in this repo serves
 * a registry on port 5000 — so the builder must never point a push,
 * a log line, or a standby image at it.
 *
 * NOTE (pre-existing, NOT asserted here): buildLocalContainerImage
 * returns success:true even when the docker CLI is absent (the
 * docker failures are swallowed into the logs). That is a genuine
 * wart, but this slice does not change build semantics — it only
 * moves the registry port — so no test here enshrines it.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { listLocalImages, buildLocalContainerImage } from '../builder.js';

describe('builder local registry (localhost:5001)', () => {
  it('marks only the real local registry (5001, k3d-, vow-) as local, never 5000', async () => {
    const images = await listLocalImages();
    assert.ok(images.length > 0, 'listLocalImages must return at least the standby entries');
    for (const image of images) {
      assert.equal(
        image.repository.includes('localhost:5000'),
        false,
        `no image may point at the dead localhost:5000 registry: ${image.repository}`
      );
      if (image.isLocalRegistry) {
        assert.ok(
          image.repository.startsWith('localhost:5001/') ||
            image.repository.startsWith('k3d-') ||
            image.repository.startsWith('vow-'),
          `isLocalRegistry image must be on the real local registry: ${image.repository}`
        );
      }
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
