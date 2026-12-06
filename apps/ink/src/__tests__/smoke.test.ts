/**
 * WS7 — end-to-end smoke for the built `vow` binary: help surface and
 * the raw authz passthrough (the ink-side half; the orchestrator's
 * authz-cli tests cover runAuthzCommand itself).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const cliPath = path.resolve(here, '..', 'cli.js');

function runVow(args: string[], cwd: string): { code: number; out: string } {
  try {
    const out = execFileSync('node', [cliPath, ...args], {
      cwd,
      encoding: 'utf-8',
      timeout: 60_000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { code: 0, out };
  } catch (err) {
    const e = err as { status?: number; stdout?: string; stderr?: string };
    return { code: e.status ?? 1, out: `${e.stdout ?? ''}${e.stderr ?? ''}` };
  }
}

describe('vow binary smoke', () => {
  it('--help exits 0 and lists the command surface', { timeout: 120_000 }, () => {
    const { code, out } = runVow(['--help'], os.tmpdir());
    assert.equal(code, 0);
    assert.match(out, /Usage: vow /);
    for (const name of ['up', 'doctor', 'waffle', 'k3s', 'app']) {
      assert.match(out, new RegExp(`\\b${name}\\b`));
    }
  });

  it('unknown commands exit non-zero with a parser error', { timeout: 120_000 }, () => {
    const { code, out } = runVow(['bogus-command'], os.tmpdir());
    assert.notEqual(code, 0);
    assert.match(out, /unknown command/i);
  });

  it('authz passthrough: init + list run against the cwd project', { timeout: 120_000 }, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vow-ink-authz-'));
    try {
      const init = runVow(['authz', 'init', '--name', 'Ink Smoke'], dir);
      assert.equal(init.code, 0, init.out);
      assert.match(init.out, /Created authorization store/);
      assert.ok(fs.existsSync(path.join(dir, '.vow', 'authz.yaml')));

      const list = runVow(['authz', 'list'], dir);
      assert.equal(list.code, 0, list.out);
      assert.match(list.out, /Ink Smoke/);
      assert.match(list.out, /owner/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

/**
 * Batch D — dispatch rejections, fail-closed exit codes, waffle loading,
 * and doctor --fix backup. All cases run with no cluster (no kubectl),
 * so any live effect would fail loudly instead of printing ✔.
 */
describe('vow dispatch rejections (Batch D10)', () => {
  const cases: Array<{ args: string[]; pattern: RegExp }> = [
    { args: ['secrets', 'bogus'], pattern: /Unknown secrets action: 'bogus'/ },
    { args: ['namespaces', 'bogus'], pattern: /Unknown namespaces action: 'bogus'/ },
    { args: ['namespaces', 'apply'], pattern: /Unknown namespaces action: 'apply'/ },
    { args: ['ingress', 'bogus'], pattern: /Unknown ingress action: 'bogus'/ },
    { args: ['storage', 'bogus'], pattern: /Unknown storage action: 'bogus'/ },
    { args: ['app', 'bogus'], pattern: /Unknown app action: 'bogus'/ },
    { args: ['k3s', 'bogus'], pattern: /Unknown k3s action: 'bogus'/ },
    // The README-documented `vow k3s add-node` used to silently exit 0
    // doing nothing; it must now fail with a pointer to the real tool.
    { args: ['k3s', 'add-node', 'worker-1'], pattern: /does not provision nodes.*k3s:add-node/ },
    { args: ['waffle', 'bogus'], pattern: /Unknown waffle subaction: 'bogus'/ },
  ];

  for (const { args, pattern } of cases) {
    it(`'vow ${args.join(' ')}' exits 1 with a clear error`, { timeout: 120_000 }, () => {
      const { code, out } = runVow(args, os.tmpdir());
      assert.notEqual(code, 0, `expected non-zero exit, got: ${out}`);
      assert.match(out, pattern);
      assert.doesNotMatch(out, /✔/);
    });
  }

  it("'vow k3s drain' without a node name exits 1", { timeout: 120_000 }, () => {
    const { code, out } = runVow(['k3s', 'drain'], os.tmpdir());
    assert.notEqual(code, 0);
    assert.match(out, /k3s drain requires a node name/);
  });
});

describe('vow failure exit codes (Batch D9)', () => {
  it("'vow k3s drain <node>' exits 1 when the drain fails (no cluster)", { timeout: 120_000 }, () => {
    const { code, out } = runVow(['k3s', 'drain', 'node-1'], os.tmpdir());
    assert.notEqual(code, 0, out);
    assert.match(out, /✖ Drain failed/);
    assert.doesNotMatch(out, /✔ Node drained/);
  });

  it("'vow k3s cordon <node>' exits 1 when the cordon fails (no cluster)", { timeout: 120_000 }, () => {
    const { code, out } = runVow(['k3s', 'cordon', 'node-1'], os.tmpdir());
    assert.notEqual(code, 0, out);
    assert.match(out, /✖ cordon failed/);
  });

  it("'vow storage bench' exits 1 when the benchmark fails (no cluster)", { timeout: 120_000 }, () => {
    const { code, out } = runVow(['storage', 'bench'], os.tmpdir());
    assert.notEqual(code, 0, out);
    assert.match(out, /✖ Benchmark failed/);
    assert.doesNotMatch(out, /✔ Benchmark completed/);
  });

  it("'vow app remove <app>' exits 1 when both removals fail (no cluster)", { timeout: 120_000 }, () => {
    const { code, out } = runVow(['app', 'remove', 'nextcloud'], os.tmpdir());
    assert.notEqual(code, 0, out);
    assert.match(out, /✖ Remove failed/);
    assert.doesNotMatch(out, /✔ Application 'nextcloud' removed/);
  });

  it("'vow ingress certs' exits 1 on mkcert failure and refuses silent Let's Encrypt fallback", { timeout: 120_000 }, () => {
    const { code, out } = runVow(['ingress', 'certs'], os.tmpdir());
    assert.notEqual(code, 0, out);
    assert.match(out, /mkcert setup failed/);
    assert.match(out, /--letsencrypt/);
    assert.doesNotMatch(out, /✔/);
  });
});

describe('vow waffle loading (Batch D10)', () => {
  const validYaml = [
    'apiVersion: waffle.dev/v1',
    'kind: WafflePipeline',
    'metadata:',
    '  name: smoke-stack',
    '  version: 1.0.0',
    'stages:',
    '  - id: 00-base',
    '    name: "Base"',
    '    mode: series',
    '    steps:',
    '      - id: base-app',
    '        name: "Base App"',
    '        chart: openebs',
    '        namespace: openebs',
    '',
  ].join('\n');

  it("validates a manifest passed as a directory (no EISDIR crash)", { timeout: 120_000 }, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vow-ink-waffle-dir-'));
    try {
      fs.writeFileSync(path.join(dir, 'waffle.yaml'), validYaml, 'utf-8');
      const { code, out } = runVow(['waffle', 'validate', dir], os.tmpdir());
      assert.equal(code, 0, out);
      assert.match(out, new RegExp(`Using pipeline: ${dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/waffle\\.yaml`));
      assert.match(out, /✔ Pipeline 'smoke-stack' valid/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fails cleanly (no stack trace) on a schema-invalid manifest', { timeout: 120_000 }, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vow-ink-waffle-bad-'));
    try {
      const bad = path.join(dir, 'waffle.yaml');
      fs.writeFileSync(bad, 'kind: NotAWaffle\nmetadata:\n  name: nope\n', 'utf-8');
      const { code, out } = runVow(['waffle', 'validate', bad], os.tmpdir());
      assert.notEqual(code, 0, out);
      assert.match(out, /Failed to load Waffle pipeline/);
      assert.doesNotMatch(out, /EISDIR/);
      assert.doesNotMatch(out, /\n\s+at\s+\S+ \(.+:\d+:\d+\)/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fails cleanly on a directory with no manifest inside', { timeout: 120_000 }, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vow-ink-waffle-empty-'));
    try {
      const { code, out } = runVow(['waffle', 'validate', dir], os.tmpdir());
      assert.notEqual(code, 0, out);
      assert.match(out, /No waffle\.yaml or waffle\.yml found in directory/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('vow doctor --fix (Batch D10)', () => {
  it('backs up .env and reports post-fix remaining issues', { timeout: 120_000 }, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vow-ink-doctor-'));
    try {
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(
        path.join(dir, 'src', 'default.env'),
        ': "${THIS_NAME:=example}"\n: "${THIS_NAMESPACE:=${THIS_NAME}}"\n: "${THIS_SECRETS:=${THIS_NAME}-secrets}"\n',
        'utf-8',
      );
      fs.writeFileSync(
        path.join(dir, '.env'),
        'THIS_NAME="acme"\nTHIS_NAMESPACE="example"\nTHIS_SECRETS="example-secrets"\n',
        'utf-8',
      );
      const { code, out } = runVow(['doctor', '--fix'], dir);
      assert.equal(code, 0, out);
      assert.match(out, /✔ Reconciled configuration: Fixed 2 keys/);
      assert.match(out, /Backup written to .*\.env\.bak/);
      const bak = path.join(dir, '.env.bak');
      assert.ok(fs.existsSync(bak), '.env.bak should exist after --fix');
      assert.match(fs.readFileSync(bak, 'utf-8'), /THIS_NAMESPACE="example"/);
      const fixed = fs.readFileSync(path.join(dir, '.env'), 'utf-8');
      assert.match(fixed, /THIS_NAMESPACE="acme"/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('vow dry-run labelling (Batch D9)', () => {
  it("'vow namespaces --dry-run' labels its output DRY-RUN and applies nothing", { timeout: 120_000 }, () => {
    const { code, out } = runVow(['namespaces', '--dry-run'], os.tmpdir());
    assert.equal(code, 0, out);
    assert.match(out, /DRY-RUN/);
    assert.doesNotMatch(out, /✔ Synchronized/);
  });

  it("'vow secrets --dry-run' labels its output DRY-RUN and applies nothing", { timeout: 120_000 }, () => {
    const { code, out } = runVow(['secrets', '--dry-run'], os.tmpdir());
    assert.equal(code, 0, out);
    assert.match(out, /DRY-RUN/);
    assert.doesNotMatch(out, /✔ Synchronized/);
  });
});
