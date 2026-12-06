/**
 * Batch D — fail-closed regression tests for the Ink CLI's library layer.
 *
 * removeCatalogApp used to swallow both underlying failures and report
 * success:true unconditionally (D9); drainK3sNodeLive used to default
 * its destructive flags to true (D10). Both are exercised here against
 * stub kubectl/helm binaries on PATH, so no cluster is needed.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { removeCatalogApp } from '../app-deployer.js';
import { drainK3sNodeLive } from '../k3s-admin.js';

const STUB_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'vow-batch-d-stubs-'));
const ORIG_PATH = process.env.PATH ?? '';

function writeStub(name: string, modeVar: string, logVar: string): void {
  const script = [
    '#!/bin/sh',
    `echo "$@" >> "$${logVar}"`,
    `mode="$${modeVar}"`,
    'if [ "$mode" = "fail" ]; then echo "simulated ${0##*/} failure" >&2; exit 1; fi',
    'if [ "$mode" = "helm-not-found" ]; then echo "Error: uninstall: Release not loaded: app: release: not found" >&2; exit 1; fi',
    'exit 0',
    '',
  ].join('\n');
  const p = path.join(STUB_DIR, name);
  fs.writeFileSync(p, script, 'utf-8');
  fs.chmodSync(p, 0o755);
}

writeStub('kubectl', 'VOW_STUB_KUBECTL_MODE', 'VOW_STUB_KUBECTL_LOG');
writeStub('helm', 'VOW_STUB_HELM_MODE', 'VOW_STUB_HELM_LOG');

const KUBECTL_LOG = path.join(STUB_DIR, 'kubectl.log');
const HELM_LOG = path.join(STUB_DIR, 'helm.log');

/** Run fn with stub binaries first on PATH and stub modes set. Restores env after. */
async function withStubs<T>(
  modes: { kubectl?: string; helm?: string },
  fn: () => Promise<T>,
): Promise<T> {
  const prevPath = process.env.PATH;
  const prevKubectlMode = process.env.VOW_STUB_KUBECTL_MODE;
  const prevHelmMode = process.env.VOW_STUB_HELM_MODE;
  const prevKubectlLog = process.env.VOW_STUB_KUBECTL_LOG;
  const prevHelmLog = process.env.VOW_STUB_HELM_LOG;
  try {
    fs.writeFileSync(KUBECTL_LOG, '', 'utf-8');
    fs.writeFileSync(HELM_LOG, '', 'utf-8');
    process.env.PATH = `${STUB_DIR}${path.delimiter}${ORIG_PATH}`;
    if (modes.kubectl !== undefined) process.env.VOW_STUB_KUBECTL_MODE = modes.kubectl;
    else delete process.env.VOW_STUB_KUBECTL_MODE;
    if (modes.helm !== undefined) process.env.VOW_STUB_HELM_MODE = modes.helm;
    else delete process.env.VOW_STUB_HELM_MODE;
    process.env.VOW_STUB_KUBECTL_LOG = KUBECTL_LOG;
    process.env.VOW_STUB_HELM_LOG = HELM_LOG;
    return await fn();
  } finally {
    process.env.PATH = prevPath ?? ORIG_PATH;
    if (prevKubectlMode === undefined) delete process.env.VOW_STUB_KUBECTL_MODE;
    else process.env.VOW_STUB_KUBECTL_MODE = prevKubectlMode;
    if (prevHelmMode === undefined) delete process.env.VOW_STUB_HELM_MODE;
    else process.env.VOW_STUB_HELM_MODE = prevHelmMode;
    if (prevKubectlLog === undefined) delete process.env.VOW_STUB_KUBECTL_LOG;
    else process.env.VOW_STUB_KUBECTL_LOG = prevKubectlLog;
    if (prevHelmLog === undefined) delete process.env.VOW_STUB_HELM_LOG;
    else process.env.VOW_STUB_HELM_LOG = prevHelmLog;
  }
}

function readLog(p: string): string {
  return fs.existsSync(p) ? fs.readFileSync(p, 'utf-8') : '';
}

describe('Batch D9: removeCatalogApp reports real failures', () => {
  const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vow-batch-d-remove-'));

  it('returns success:false when both kubectl delete and helm uninstall fail', async () => {
    const res = await withStubs({ kubectl: 'fail', helm: 'fail' }, () =>
      removeCatalogApp(projectRoot, 'some-app'),
    );
    assert.equal(res.success, false, res.message);
    assert.match(res.message, /kubectl delete failed/);
    assert.match(res.message, /helm uninstall failed/);
  });

  it('returns success:false when kubectl delete fails but helm succeeds', async () => {
    const res = await withStubs({ kubectl: 'fail' }, () =>
      removeCatalogApp(projectRoot, 'some-app'),
    );
    assert.equal(res.success, false, res.message);
    assert.match(res.message, /kubectl delete failed/);
  });

  it('returns success:false when helm uninstall fails for a real reason', async () => {
    const res = await withStubs({ helm: 'fail' }, () =>
      removeCatalogApp(projectRoot, 'some-app'),
    );
    assert.equal(res.success, false, res.message);
    assert.match(res.message, /helm uninstall failed/);
  });

  it('returns success:true when kubectl succeeds and helm reports release not found (ArgoCD-only app)', async () => {
    const res = await withStubs({ helm: 'helm-not-found' }, () =>
      removeCatalogApp(projectRoot, 'some-app'),
    );
    assert.equal(res.success, true, res.message);
    assert.match(res.message, /no Helm release found/);
  });

  it('returns success:true when both removals succeed', async () => {
    const res = await withStubs({}, () => removeCatalogApp(projectRoot, 'some-app'));
    assert.equal(res.success, true, res.message);
  });
});

describe('Batch D10: drainK3sNodeLive destructive flags default off', () => {
  const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vow-batch-d-drain-'));

  it('passes no destructive flags when no options are given', async () => {
    const res = await withStubs({}, () => drainK3sNodeLive(projectRoot, 'node-1'));
    assert.equal(res.success, true, res.output);
    const argv = readLog(KUBECTL_LOG);
    assert.match(argv, /drain node-1/);
    assert.doesNotMatch(argv, /--force/);
    assert.doesNotMatch(argv, /--ignore-daemonsets/);
    assert.doesNotMatch(argv, /--delete-emptydir-data/);
  });

  it('passes all three destructive flags only when explicitly opted in', async () => {
    const res = await withStubs({}, () =>
      drainK3sNodeLive(projectRoot, 'node-1', {
        force: true,
        ignoreDaemonsets: true,
        deleteEmptyDir: true,
      }),
    );
    assert.equal(res.success, true, res.output);
    const argv = readLog(KUBECTL_LOG);
    assert.match(argv, /--force/);
    assert.match(argv, /--ignore-daemonsets/);
    assert.match(argv, /--delete-emptydir-data/);
  });

  it('returns success:false when kubectl drain fails', async () => {
    const res = await withStubs({ kubectl: 'fail' }, () =>
      drainK3sNodeLive(projectRoot, 'node-1'),
    );
    assert.equal(res.success, false, res.output);
    assert.match(res.output, /simulated kubectl failure/);
  });
});
