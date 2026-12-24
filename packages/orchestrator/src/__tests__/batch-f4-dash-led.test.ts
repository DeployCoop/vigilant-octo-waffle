import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { assertNotFlag } from '../exec-argv.js';
import { drainK3sNode, uncordonK3sNode, cordonK3sNode, manageEtcdSnapshot } from '../k3s/nodes.js';
import {
  tuneK3sNode,
  kmodK3sNode,
  pingK3sNodes,
  killK3sCluster,
  buildK3sCluster,
  upK3sCluster,
  upgradeK3sCluster,
  deployK3sRegistries,
} from '../k3s/lifecycle.js';
import {
  runK3sHealer,
  runK3sDrDrill,
  deployK3sGateway,
  createK3sCanaryRoute,
  provisionK3sPooledNode,
  applyK3sRightSizing,
} from '../k3s/ops.js';
import { provisionK3sNodeViaSsh, provisionK3sBatchNodes } from '../k3s/join.js';
import { installLocalChart, uninstallLocalChart } from '../helm.js';
import { ArgoManager } from '../argocd.js';
import { FluxManager } from '../flux.js';

/**
 * Batch F4 (S1-L4 / S1-L6): dash-led names must be rejected, not silently
 * "successful". Before this fix a value like `--help` in a positional or
 * flag-value slot was re-read as a flag by the downstream parser
 * (`helm uninstall --help` exits 0 → the task was marked `completed`).
 * Every helper below now validates its caller-supplied values before
 * spawning, so the failure is loud and no task is created at all.
 *
 * Positive cases assert the valid value still reaches `task.args`
 * (validation must not swallow legitimate input); negative cases assert
 * the throw happens synchronously, i.e. before `runCommand` spawns
 * anything. Script helpers run against stub `src/*.sh` files in a temp
 * project root so no real script ever executes.
 */

const STUB_SCRIPTS = [
  'k3s_drain.sh',
  'k3s_etcd.sh',
  'k3s_tune.sh',
  'k3s_kmod.sh',
  'k3s_ping.sh',
  'k3s_kill.sh',
  'k3s_build.sh',
  'k3s_up.sh',
  'k3s_upgrade.sh',
  'k3s_registries.sh',
  'k3s_healer.sh',
  'k3s_dr_drill.sh',
  'k3s_gateway.sh',
  'k3s_pool.sh',
  'k3s_finops.sh',
  'k3s_add_node.sh',
];

let fixtureRoot = '';

before(() => {
  fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vow-batch-f4-'));
  fs.mkdirSync(path.join(fixtureRoot, 'src'), { recursive: true });
  for (const script of STUB_SCRIPTS) {
    fs.writeFileSync(path.join(fixtureRoot, 'src', script), '#!/bin/bash\nexit 0\n', 'utf-8');
  }
  fs.writeFileSync(
    path.join(fixtureRoot, 'src', 'default.env'),
    [
      ': "${THIS_NAMESPACE:=nextcloud}"',
      ': "${THIS_REPO_URL:=https://example.invalid/repo.git}"',
      ': "${THIS_CD_RUNNER:=argocd}"',
      ': "${THIS_DOMAIN:=example.invalid}"',
      '',
    ].join('\n'),
    'utf-8'
  );
  // Minimal local chart so installLocalChart reaches release validation.
  const chartDir = path.join(fixtureRoot, 'charts', 'sample-app');
  fs.mkdirSync(chartDir, { recursive: true });
  fs.writeFileSync(
    path.join(chartDir, 'Chart.yaml'),
    'name: sample-app\nversion: 0.1.0\n',
    'utf-8'
  );
});

after(() => {
  fs.rmSync(fixtureRoot, { recursive: true, force: true });
});

describe('assertNotFlag (exec-argv)', () => {
  it('rejects empty and dash-led values, trims legitimate ones', () => {
    for (const bad of ['', '   ', '--help', '-h', '--version', '-x']) {
      assert.throws(() => assertNotFlag(bad, 'test value'), /must not be empty or start with '-'/);
    }
    assert.equal(assertNotFlag('targets.txt', 'test value'), 'targets.txt');
    assert.equal(assertNotFlag('  targets.txt  ', 'test value'), 'targets.txt');
    assert.equal(assertNotFlag('ubuntu@192.168.1.50', 'test value'), 'ubuntu@192.168.1.50');
    assert.equal(assertNotFlag('/home/user/.ssh/id_ed25519', 'test value'), '/home/user/.ssh/id_ed25519');
  });
});

describe('k3s node names (S1-L4)', () => {
  it('rejects dash-led node names on drain/cordon/uncordon', () => {
    for (const bad of ['--help', '-h', '--version']) {
      assert.throws(() => drainK3sNode(fixtureRoot, bad), /Invalid node name/);
      assert.throws(() => cordonK3sNode(fixtureRoot, bad), /Invalid node name/);
      assert.throws(() => uncordonK3sNode(fixtureRoot, bad), /Invalid node name/);
    }
    // Not a legal name at all (uppercase, underscore) — also rejected.
    assert.throws(() => drainK3sNode(fixtureRoot, 'Node_1'), /Invalid node name/);
    assert.throws(() => drainK3sNode(fixtureRoot, ''), /Invalid node name/);
  });

  it('passes a valid node name through to the drain script', () => {
    const task = drainK3sNode(fixtureRoot, 'node-1', { timeout: '30s' });
    assert.equal(task.command, 'bash');
    assert.ok(task.args.includes('drain'));
    assert.ok(task.args.includes('node-1'));
    assert.ok(task.args.includes('--timeout'));
    assert.ok(task.args.includes('30s'));
    const cordon = cordonK3sNode(fixtureRoot, 'node-2');
    assert.ok(cordon.args.includes('cordon'));
    assert.ok(cordon.args.includes('node-2'));
    // Dotted hostname node names are legal (RFC 1123 subdomain).
    const dotted = drainK3sNode(fixtureRoot, 'node1.example.com');
    assert.ok(dotted.args.some((a) => a === 'node1.example.com'));
  });

  it('rejects a dash-led drain timeout and snapshot name', () => {
    assert.throws(
      () => drainK3sNode(fixtureRoot, 'node-1', { timeout: '--help' }),
      /Invalid drain timeout/
    );
    assert.throws(
      () => manageEtcdSnapshot(fixtureRoot, 'save', '--help'),
      /Invalid snapshot name/
    );
    const task = manageEtcdSnapshot(fixtureRoot, 'save', 'snap-2026-12-06');
    assert.ok(task.args.includes('snap-2026-12-06'));
  });
});

describe('k3s lifecycle script args (S1-L4)', () => {
  it('rejects dash-led --remote/--targets/--ssh-key/--registries-file values', () => {
    assert.throws(
      () => tuneK3sNode(fixtureRoot, { remoteHost: '--help' }),
      /Invalid remote host/
    );
    assert.throws(
      () => tuneK3sNode(fixtureRoot, { targetsFile: '--help' }),
      /Invalid targets file/
    );
    assert.throws(
      () => tuneK3sNode(fixtureRoot, { sshKey: '--help' }),
      /Invalid SSH key path/
    );
    assert.throws(
      () => buildK3sCluster(fixtureRoot, { registriesFile: '--help' }),
      /Invalid registries file/
    );
    assert.throws(
      () => deployK3sRegistries(fixtureRoot, { registriesFile: '--file' }),
      /Invalid registries file/
    );
    assert.throws(
      () => upgradeK3sCluster(fixtureRoot, { targetVersion: '--help' }),
      /Invalid target version/
    );
    assert.throws(
      () => kmodK3sNode(fixtureRoot, { modules: ['nvme_tcp', '--help'] }),
      /Invalid kernel module/
    );
  });

  it('passes legitimate lifecycle values through unchanged', () => {
    const tune = tuneK3sNode(fixtureRoot, {
      remoteHost: 'root@192.168.1.51',
      targetsFile: 'targets.txt',
      sshKey: '/home/user/.ssh/id_ed25519',
    });
    assert.ok(tune.args.includes('root@192.168.1.51'));
    assert.ok(tune.args.includes('targets.txt'));
    assert.ok(tune.args.includes('/home/user/.ssh/id_ed25519'));

    const up = upK3sCluster(fixtureRoot, {
      targetsFile: 'targets.txt',
      registriesFile: 'registries.yaml',
    });
    assert.ok(up.args.includes('targets.txt'));
    assert.ok(up.args.includes('registries.yaml'));

    const ping = pingK3sNodes(fixtureRoot, { remoteHost: 'ubuntu@192.168.1.50' });
    assert.ok(ping.args.includes('ubuntu@192.168.1.50'));

    const kill = killK3sCluster(fixtureRoot, { remoteHost: 'root@192.168.1.52' });
    assert.ok(kill.args.includes('root@192.168.1.52'));

    const upgrade = upgradeK3sCluster(fixtureRoot, { targetVersion: 'v1.28.5+k3s1' });
    assert.ok(upgrade.args.includes('v1.28.5+k3s1'));
  });
});

describe('k3s ops script args (S1-L4)', () => {
  it('rejects dash-led ops values', () => {
    assert.throws(() => runK3sHealer(fixtureRoot, { runbook: '--help' }), /Invalid runbook/);
    assert.throws(
      () => runK3sDrDrill(fixtureRoot, { snapshot: '--help' }),
      /Invalid snapshot name/
    );
    assert.throws(
      () => runK3sDrDrill(fixtureRoot, { namespace: '--help' }),
      /Invalid namespace/
    );
    assert.throws(
      () => deployK3sGateway(fixtureRoot, { gatewayName: '--help' }),
      /Invalid gateway name/
    );
    assert.throws(
      () =>
        createK3sCanaryRoute(fixtureRoot, {
          name: '--help',
          stableService: 'web-v1',
          stableWeight: 80,
          canaryService: 'web-v2',
          canaryWeight: 20,
        }),
      /Invalid route name/
    );
    assert.throws(
      () =>
        createK3sCanaryRoute(fixtureRoot, {
          name: 'web-canary',
          stableService: '--help',
          stableWeight: 80,
          canaryService: 'web-v2',
          canaryWeight: 20,
        }),
      /Invalid stable service/
    );
    assert.throws(
      () => provisionK3sPooledNode(fixtureRoot, { hypervisor: '--help' }),
      /Invalid hypervisor/
    );
    assert.throws(
      () => applyK3sRightSizing(fixtureRoot, '--help'),
      /Invalid workload/
    );
  });

  it('passes legitimate ops values through unchanged', () => {
    const healer = runK3sHealer(fixtureRoot, { runbook: 'prune_disk' });
    assert.ok(healer.args.includes('prune_disk'));
    const drill = runK3sDrDrill(fixtureRoot, { namespace: 'dr-test-sandbox' });
    assert.ok(drill.args.includes('dr-test-sandbox'));
    const gw = deployK3sGateway(fixtureRoot, { namespace: 'gateway-system', gatewayName: 'custom-gw' });
    assert.ok(gw.args.includes('gateway-system'));
    assert.ok(gw.args.includes('custom-gw'));
    const canary = createK3sCanaryRoute(fixtureRoot, {
      name: 'web-canary',
      stableService: 'web-v1',
      stableWeight: 80,
      canaryService: 'web-v2',
      canaryWeight: 20,
    });
    assert.ok(canary.args.includes('web-canary'));
    assert.ok(canary.args.includes('web-v1'));
    assert.ok(canary.args.includes('web-v2'));
    const apply = applyK3sRightSizing(fixtureRoot, 'frontend', { namespace: 'production' });
    assert.ok(apply.args.includes('frontend'));
    assert.ok(apply.args.includes('production'));
  });
});

describe('k3s join script args (S1-L4, same flag family)', () => {
  it('rejects dash-led --targets/--ssh-key/--registries-file values and targets', () => {
    assert.throws(
      () => provisionK3sBatchNodes(fixtureRoot, { targetsFile: '--help' }),
      /Invalid targets file/
    );
    assert.throws(
      () => provisionK3sBatchNodes(fixtureRoot, { sshKey: '--help' }),
      /Invalid SSH key path/
    );
    assert.throws(
      () => provisionK3sBatchNodes(fixtureRoot, { registriesFile: '--help' }),
      /Invalid registries file/
    );
    assert.throws(
      () => provisionK3sBatchNodes(fixtureRoot, { targets: ['node-1', '--help'] }),
      /Invalid target/
    );
    assert.throws(
      () =>
        provisionK3sNodeViaSsh(fixtureRoot, {
          targetHost: 'ubuntu@192.168.1.50',
          sshKey: '--help',
        }),
      /Invalid SSH key path/
    );
  });

  it('passes legitimate join values through unchanged', () => {
    const batch = provisionK3sBatchNodes(fixtureRoot, {
      targetsFile: 'targets.txt',
      sshKey: '/home/user/.ssh/id_ed25519',
    });
    assert.ok(batch.args.includes('targets.txt'));
    assert.ok(batch.args.includes('/home/user/.ssh/id_ed25519'));
  });
});

describe('helm / argocd / flux helpers (S1-L6)', () => {
  it('rejects dash-led release names on install and uninstall', () => {
    assert.throws(
      () => uninstallLocalChart(fixtureRoot, '--help'),
      /Invalid release name/
    );
    assert.throws(
      () => uninstallLocalChart(fixtureRoot, 'test-sample', '--help'),
      /Invalid namespace/
    );
    assert.throws(
      () => installLocalChart(fixtureRoot, 'sample-app', { releaseName: '--help' }),
      /Invalid release name/
    );
    assert.throws(
      () => installLocalChart(fixtureRoot, 'sample-app', { namespace: '--help' }),
      /Invalid namespace/
    );
  });

  it('passes a valid release through to helm uninstall', () => {
    const task = uninstallLocalChart(fixtureRoot, 'test-sample', 'test-ns');
    assert.equal(task.command, 'helm');
    assert.deepEqual(task.args, ['uninstall', 'test-sample', '--namespace', 'test-ns']);
  });

  it('rejects dash-led app names on argocd and flux sync', () => {
    const argo = new ArgoManager(fixtureRoot);
    assert.throws(() => argo.syncApp('--help'), /Invalid application name/);
    const flux = new FluxManager(fixtureRoot);
    assert.throws(() => flux.syncApp('--help'), /Invalid application name/);
    assert.throws(
      () => flux.syncApp('nextcloud', '--help'),
      /Invalid namespace/
    );
  });

  it('passes a valid app name through to argocd and flux sync', () => {
    const argo = new ArgoManager(fixtureRoot);
    const argoTask = argo.syncApp('nextcloud');
    assert.equal(argoTask.command, 'argocd');
    assert.deepEqual(argoTask.args, ['app', 'sync', 'nextcloud', '--grpc-web']);
    const flux = new FluxManager(fixtureRoot);
    const fluxTask = flux.syncApp('nextcloud', 'flux-system');
    assert.equal(fluxTask.command, 'kubectl');
    assert.ok(fluxTask.args.includes('helmrelease'));
    assert.ok(fluxTask.args.includes('nextcloud'));
    assert.ok(fluxTask.args.includes('flux-system'));
  });
});
