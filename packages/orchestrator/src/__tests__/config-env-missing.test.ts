import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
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
    assert.deepEqual(config.enablers, { FOO_ENABLED: true, THIS_FOO_ENABLED: true });
  });

  it('a real .env file still overrides defaults', () => {
    const root = freshCheckoutRoot();
    fs.writeFileSync(path.join(root, '.env'), 'THIS_DOMAIN=custom.test\n', 'utf-8');
    const config = loadProjectConfig(root);
    assert.equal(config.cluster.domain, 'custom.test');
  });
});

describe('readRegularFile (E2 fix, CodeQL #283)', () => {
  it('reads through a single open descriptor, not stat-then-read', () => {
    // A statSync() + readFileSync(path) pair is a TOCTOU race: the path
    // can be swapped between the check and the read (CodeQL
    // js/file-system-race, alert #283). The helper must open the file
    // once and fstat the open fd. The race itself is not observable
    // with sync calls, so pin the shape in source — and the behavior
    // contract (missing/dir/file) is pinned by the tests above.
    const src = fs.readFileSync(
      // Tests run compiled from dist/__tests__/: the source lives at
      // ../../src/config.ts from there.
      path.resolve(
        path.dirname(fileURLToPath(import.meta.url)),
        '..',
        '..',
        'src',
        'config.ts'
      ),
      'utf-8'
    );
    const start = src.indexOf('function readRegularFile');
    assert.ok(start >= 0, 'readRegularFile must exist in config.ts');
    const body = src.slice(start, src.indexOf('\n}\n', start));
    assert.match(body, /fs\.openSync\(filePath/);
    assert.match(body, /fs\.fstatSync\(fd\)/);
    assert.match(body, /fs\.readFileSync\(fd/);
    assert.doesNotMatch(body, /fs\.statSync\(/);
    assert.doesNotMatch(body, /fs\.readFileSync\(filePath/);
    assert.match(body, /fs\.closeSync\(fd\)/);
  });
});
