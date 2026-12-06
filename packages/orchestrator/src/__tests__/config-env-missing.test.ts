import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { loadProjectConfig } from '../config.js';

// E2 (Batch E): `.env` and `.env.enabler` are git-ignored, so a fresh
// checkout has neither file — and a short-syntax compose mount used to
// create a DIRECTORY at each path. loadProjectConfig did existsSync()
// (true for a directory) followed by an unguarded readFileSync() and
// threw EISDIR, breaking essentially every API route. The loader must
// treat a missing file and a directory at the file's path the same way:
// fall back to defaults / the next enabler source.
function freshCheckoutRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vow-fresh-checkout-'));
  // src/default.env is tracked, so a fresh checkout HAS it; the
  // git-ignored .env / .env.enabler are absent.
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src', 'default.env'), 'THIS_DOMAIN=default.test\n', 'utf-8');
  return root;
}

describe('loadProjectConfig with a fresh-checkout .env shape', () => {
  it('missing .env returns defaults without throwing', () => {
    const root = freshCheckoutRoot();
    const config = loadProjectConfig(root);
    assert.equal(config.cluster.domain, 'default.test');
    assert.deepEqual(config.enablers, {});
  });

  it('a directory at .env does not throw EISDIR and defaults still load', () => {
    const root = freshCheckoutRoot();
    fs.mkdirSync(path.join(root, '.env'));
    const config = loadProjectConfig(root);
    assert.equal(config.cluster.domain, 'default.test');
    assert.deepEqual(config.enablers, {});
  });

  it('a directory at .env.enabler does not throw EISDIR and enablers fall back to empty', () => {
    const root = freshCheckoutRoot();
    fs.mkdirSync(path.join(root, '.env.enabler'));
    const config = loadProjectConfig(root);
    assert.equal(config.cluster.domain, 'default.test');
    assert.deepEqual(config.enablers, {});
  });

  it('a directory at .env does not hide a real .env.enabler file', () => {
    const root = freshCheckoutRoot();
    fs.mkdirSync(path.join(root, '.env'));
    fs.writeFileSync(path.join(root, '.env.enabler'), 'FOO_ENABLED=true\n', 'utf-8');
    const config = loadProjectConfig(root);
    assert.equal(config.cluster.domain, 'default.test');
    assert.deepEqual(config.enablers, { FOO_ENABLED: true });
  });

  it('a real .env file still overrides defaults', () => {
    const root = freshCheckoutRoot();
    fs.writeFileSync(path.join(root, '.env'), 'THIS_DOMAIN=custom.test\n', 'utf-8');
    const config = loadProjectConfig(root);
    assert.equal(config.cluster.domain, 'custom.test');
  });
});
