import React from 'react';
import { render } from 'ink';
import { Command } from 'commander';
import { App } from './components/App.js';
import {
  checkConfig,
  reconcileConfig,
  syncSecretsAcrossNamespaces,
  applyClusterNamespaces,
  discoverClusterNamespaces,
  createBringUpEngine,
  loadWafflePipeline,
  validateWafflePipeline,
  WaffleRunner,
  WaffleWatcher,
  getBuiltinBlueprints,
  getIngressFabricStatus,
  deployIngressFabric,
  setupMkcert,
  setupLetsEncrypt,
  getStorageFabricStatus,
  deployOpenEBS,
  runStorageBenchmark,
  listCatalogApps,
  deployCatalogApp,
  removeCatalogApp,
  getCatalogAppStatus,
  getK3sHealthScore,
  runK3sCisAudit,
  getK3sNodes,
  drainK3sNodeLive,
  cordonK3sNodeLive,
} from '@vow/orchestrator';
import * as fs from 'node:fs';
import * as path from 'node:path';

/** Short error text for an unknown failure (no stack traces on the CLI). */
function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Fail-closed CLI exit: print ✖ with the error and exit non-zero.
 * Never print ✔ for an effect that did not happen (Batch D9).
 */
function fail(message: string): never {
  console.error(`✖ ${message}`);
  process.exit(1);
}

/**
 * Reject an unknown subaction before any effect runs (Batch D10).
 * Previously unknown subactions silently exited 0.
 */
function unknownAction(command: string, action: string, expected: string[]): never {
  console.error(
    `Unknown ${command} action: '${action}'. Expected: ${expected.join(', ')}.`,
  );
  process.exit(1);
}

/**
 * Batch D10: `vow up` only enters the TUI when --interactive is passed
 * explicitly. A TTY alone no longer implies the TUI — help presents
 * --interactive as opt-in, so a plain terminal run gets the
 * non-interactive engine and its exit code.
 */
export function resolveUpMode(opts: { interactive?: boolean }): 'tui' | 'engine' {
  return opts.interactive ? 'tui' : 'engine';
}

/**
 * Commander setup for the non-interactive `vow` CLI, extracted from
 * cli.tsx (WS7) so the command surface can be unit-tested without
 * executing the entry point. Behavior is identical to the previous
 * inline setup.
 */
export function createProgram(): Command {
  const program = new Command();

  program
    .name('vow')
    .description('Vigilant Octo Waffle: Modern Kubernetes Orchestrator & Ink CLI')
    .version('1.0.0')
    .option('-i, --interactive', 'Run interactive Ink terminal UI (default when no command given)');

  // Command: up
  program
    .command('up')
    .description('Bring up cluster, namespaces, secrets, ingress, and GitOps engines')
    .option('--dry-run', 'Simulate cluster bring-up without applying resources')
    .option('--interactive', 'Display interactive Ink bringup screen')
    .action(async (opts) => {
      if (resolveUpMode(opts) === 'tui') {
        render(<App initialScreen="up" dryRun={opts.dryRun} />);
      } else {
        console.log('==> Bringing up cluster via native TypeScript engine...');
        const engine = createBringUpEngine();
        engine.on('progress', (p) => {
          if (p.currentStepId) {
            const step = p.steps[p.currentStepIndex];
            console.log(`  ▶ [${p.currentStepIndex + 1}/${p.totalSteps}] ${step?.name} (${step?.status})`);
          }
        });
        try {
          const res = await engine.execute({ dryRun: opts.dryRun });
          console.log(`==> Cluster bringup result: ${res.status.toUpperCase()}`);
          if (res.status !== 'completed') process.exit(1);
        } catch (err) {
          fail(`Cluster bring-up failed: ${errMsg(err)}`);
        }
      }
    });

  // Command: doctor
  program
    .command('doctor')
    .description('Audit configuration and cascade dependencies')
    .option('--fix', 'Automatically repair stale and corrupt cascaded variables')
    .action((opts) => {
      if (opts.fix) {
        const res = reconcileConfig(process.cwd());
        const fixedKeys = Object.keys(res.fixesApplied || {});
        console.log(`✔ Reconciled configuration: Fixed ${fixedKeys.length} keys: ${fixedKeys.join(', ') || 'already synchronized'}`);
        // Batch D10: --fix rewrites .env — report the backup and the
        // post-fix remaining issues, so a fix is never silent.
        if (res.backupPath) {
          console.log(`Backup written to ${res.backupPath}`);
        }
        if (res.issues.length > 0) {
          console.log(`⚠ ${res.issues.length} issue(s) remain after fix:`);
          for (const iss of res.issues) {
            console.log(`  • [${iss.category.toUpperCase()}] ${iss.key}: ${iss.message}`);
          }
        } else {
          console.log('✔ No remaining issues.');
        }
      } else {
        const rep = checkConfig(process.cwd());
        console.log(rep.valid ? '✔ Configuration clean: 0 issues' : `⚠ ${rep.issues.length} issues found:`);
        for (const iss of rep.issues) {
          console.log(`  • [${iss.category.toUpperCase()}] ${iss.key}: ${iss.message}`);
        }
      }
    });

  // Command: secrets
  program
    .command('secrets [action]')
    .description('Manage modular secrets and cross-namespace Reflector distribution')
    .option('--dry-run', 'Simulate secret sync without applying')
    .action(async (action = 'sync', opts) => {
      if (action !== 'sync') unknownAction('secrets', action, ['sync']);
      try {
        const res = await syncSecretsAcrossNamespaces(process.cwd(), { applyLiveCluster: !opts.dryRun });
        // Batch D9: never print ✔ from syncedNamespaces alone — the
        // result carries per-namespace errors that used to be ignored.
        if (res.errors.length > 0) {
          for (const e of res.errors) {
            console.error(`✖ ${e.namespace}: ${e.error}`);
          }
          fail(`Secret sync failed in ${res.errors.length} namespace(s)`);
        }
        if (opts.dryRun) {
          console.log(`DRY-RUN: would synchronize secrets across ${res.syncedNamespaces.length} namespaces (no changes applied): ${res.syncedNamespaces.join(', ')}`);
        } else {
          console.log(`✔ Synchronized secrets across ${res.syncedNamespaces.length} namespaces: ${res.syncedNamespaces.join(', ')}`);
        }
      } catch (err) {
        fail(`Secret sync failed: ${errMsg(err)}`);
      }
    });

  // Command: namespaces
  program
    .command('namespaces [action]')
    .description('Declarative namespace registry and Pod Security Standards')
    .option('--dry-run', 'Print namespace manifests without applying')
    .action(async (action = 'sync', opts) => {
      // Batch D10: the action arg used to be ignored entirely, so
      // `vow namespaces <anything>` applied namespaces live.
      if (action !== 'sync') unknownAction('namespaces', action, ['sync']);
      try {
        if (opts.dryRun) {
          const disc = discoverClusterNamespaces();
          console.log(`DRY-RUN: would synchronize ${disc.total} namespaces (no changes applied):`);
          for (const ns of disc.namespaces) {
            console.log(`  • ${ns.name.padEnd(20)} [${ns.category}] enforce=${ns.pssEnforce} warn=${ns.pssWarn}`);
          }
        } else {
          const res = await applyClusterNamespaces(process.cwd(), { dryRun: opts.dryRun });
          // Batch D9: the result carries applied:false when the kubectl
          // apply fails — that used to print ✔ anyway.
          if (!res.applied) {
            fail('Namespace sync failed: namespaces were not applied to the cluster');
          }
          console.log(`✔ Synchronized ${res.total} namespaces with PSS standards.`);
        }
      } catch (err) {
        fail(`Namespace sync failed: ${errMsg(err)}`);
      }
    });

  // Command: waffle
  program
    .command('waffle <subaction> [pipelineFile]')
    .description('Execute, validate, or watch Waffle meta-package pipelines')
    .option('--dry-run', 'Simulate pipeline execution or watch rebuilds')
    .option('--interval <seconds>', 'Polling interval in seconds for watch mode', '5')
    .option('--fetch', 'Fetch remote git origin during watch loop', false)
    .option('--once', 'Run a single watch check/rebuild pass and exit', false)
    .option('--targets <targets>', 'Comma-separated target names to filter (e.g. web,api)')
    .option('--no-deploy', 'Skip automatic helm upgrade/rollout after image rebuild')
    .option('--umbrella', 'Rebuild umbrella chart dependencies after updates', false)
    .action(async (subaction, pipelineFile, opts) => {
      if (subaction === 'blueprints') {
        const list = getBuiltinBlueprints();
        console.log(`Available Built-in Blueprints (${list.length}):`);
        for (const b of list) {
          console.log(`  • ${b.metadata.name.padEnd(30)} : ${b.metadata.description}`);
        }
        return;
      }

      // Reject unknown subactions before loading any pipeline file —
      // an unknown subaction must not need a valid waffle.yaml to fail.
      if (!['validate', 'run', 'watch'].includes(subaction)) {
        console.error(`Unknown waffle subaction: '${subaction}'. Expected: run, validate, blueprints, watch.`);
        process.exit(1);
      }

      // Batch D10: resolve the pipeline through loadWafflePipeline so a
      // directory input resolves to the manifest inside it (instead of
      // crashing with EISDIR) and a schema-invalid file fails with a
      // clean error (instead of a stack trace). The resolved path is
      // logged — the old silent fallback to /root/charts/waffle.yaml
      // is now visible.
      const candidate =
        pipelineFile ||
        (fs.existsSync(path.join(process.cwd(), 'charts', 'waffle.yaml'))
          ? path.join(process.cwd(), 'charts', 'waffle.yaml')
          : fs.existsSync('/root/charts/waffle.yaml')
          ? '/root/charts/waffle.yaml'
          : path.join(process.cwd(), 'waffle.yaml'));

      let loaded: Awaited<ReturnType<typeof loadWafflePipeline>>;
      try {
        loaded = await loadWafflePipeline(candidate);
      } catch (err) {
        fail(`Failed to load Waffle pipeline from '${candidate}': ${errMsg(err)}`);
      }
      const { pipeline: pipe, manifestPath, baseDir } = loaded;
      console.log(`Using pipeline: ${manifestPath}`);

      try {
        if (subaction === 'validate') {
          const res = validateWafflePipeline(pipe, baseDir);
          console.log(res.valid ? `✔ Pipeline '${pipe.metadata.name}' valid` : `✖ Validation failed: ${res.errors.join(', ')}`);
          if (!res.valid) process.exit(1);
        } else if (subaction === 'run') {
          console.log(`==> Running Waffle pipeline '${pipe.metadata.name}'...${opts.dryRun ? ' (DRY-RUN)' : ''}`);
          const runner = new WaffleRunner(baseDir);
          runner.on('progress', (p) => {
            if (p.currentStep) console.log(`  ▶ Step: ${p.currentStep} (${p.status})`);
          });
          const record = await runner.executePipeline({
            sourceId: pipe.metadata.name,
            pipeline: pipe,
            baseDir,
            dryRun: opts.dryRun,
          });
          // Batch D9: a failed/cancelled run used to print ✔ anyway.
          if (record.status !== 'completed') {
            const failed = Object.values(record.stages).flatMap((s) =>
              Object.values(s.steps).filter((st) => st.status === 'failed'),
            );
            const detail = failed
              .map((st) => `${st.stepId}: ${st.error ?? 'failed'}`)
              .join('; ');
            fail(
              `Pipeline finished with status: ${record.status.toUpperCase()} (${record.failedSteps} failed step(s))` +
                (detail ? ` — ${detail}` : '') +
                (record.error ? `: ${record.error}` : ''),
            );
          }
          console.log(`✔ Pipeline finished with status: ${record.status.toUpperCase()}${opts.dryRun ? ' (DRY-RUN)' : ''}`);
        } else if (subaction === 'watch') {
          const intervalMs = Math.max(1000, (parseInt(opts.interval, 10) || 5) * 1000);
          const targetList = opts.targets ? String(opts.targets).split(',').map((s: string) => s.trim()) : undefined;

          console.log(`==> Initializing Waffle Watcher for pipeline '${pipe.metadata.name}'...`);
          const watcher = new WaffleWatcher({
            projectRoot: process.cwd(),
            pipelinePath: manifestPath,
            intervalMs,
            fetchRemote: Boolean(opts.fetch),
            autoDeploy: opts.deploy !== false,
            rebuildUmbrella: Boolean(opts.umbrella),
            dryRun: Boolean(opts.dryRun),
            targets: targetList,
          });

          await watcher.init();

          if (opts.once) {
            console.log('==> Running single-pass repository check...');
            const result = await watcher.checkOnce();
            for (const r of result.rebuilds) {
              console.log(
                `  • [${r.target}] image=${r.image} duration=${(r.durationMs / 1000).toFixed(1)}s deployed=${
                  r.deployed ? 'yes' : 'no'
                }${r.error ? ` error=${r.error}` : ''}`,
              );
            }
            // Batch D9: a watch pass with failed rebuilds used to print ✔.
            const failedRebuilds = result.rebuilds.filter((r) => r.error);
            if (failedRebuilds.length > 0) {
              fail(
                `Watch pass had ${failedRebuilds.length} failed rebuild(s): ` +
                  failedRebuilds.map((r) => `${r.target}: ${r.error}`).join('; '),
              );
            }
            console.log(
              `✔ Watch pass completed at ${result.timestamp}: ${result.changesDetected} change(s) detected, ${result.rebuilds.length} rebuild(s) executed.`,
            );
            return;
          }

          // Batch S4-N-L2: log the computed interval, not the raw flag —
          // `--interval 0.5` runs every 5s (clamped to the 1s floor via
          // Math.max above), it must not log `0.5s`.
          console.log(`==> Watching repositories every ${intervalMs / 1000}s (press Ctrl+C to exit)...`);
          watcher.start();

          const handleShutdown = () => {
            console.log('\n==> Shutting down Waffle Watcher...');
            watcher.stop();
            process.exit(0);
          };
          process.on('SIGINT', handleShutdown);
          process.on('SIGTERM', handleShutdown);

          // Keep process running until signal
          await new Promise(() => {});
        } else {
          console.error(`Unknown waffle subaction: '${subaction}'. Expected: run, validate, blueprints, watch.`);
          process.exit(1);
        }
      } catch (err) {
        fail(`Waffle ${subaction} failed: ${errMsg(err)}`);
      }
    });

  // Command: ingress
  program
    .command('ingress [action]')
    .description('Manage Ingress controllers, TLS issuers, and certificates')
    .option('--letsencrypt', "Use production Let's Encrypt issuers for `certs` instead of local mkcert")
    .action(async (action = 'status', opts) => {
      if (!['status', 'deploy', 'certs'].includes(action)) {
        unknownAction('ingress', action, ['status', 'deploy', 'certs']);
      }
      try {
        if (action === 'status') {
          const s = await getIngressFabricStatus(process.cwd());
          console.log(`Active Ingress Provider: ${s.activeProvider.toUpperCase()} (${s.isControllerReady ? 'Ready' : 'Pending/Offline'})`);
          console.log(`Ingress Classes: ${s.ingressClasses.join(', ') || 'none'}`);
          console.log(`Cert-Manager: Installed=${s.certManager.isInstalled} PodsReady=${s.certManager.podsReady}`);
          console.log(`Issuers (${s.certManager.issuers.length}): ${s.certManager.issuers.map(i => `${i.name} [${i.ready ? 'Ready' : 'NotReady'}]`).join(', ') || 'none'}`);
          console.log(`Discovered Ingress Routes (${s.ingresses.length}):`);
          for (const ing of s.ingresses) {
            console.log(`  • ${ing.namespace.padEnd(16)} ${ing.name.padEnd(25)} -> ${ing.host}`);
          }
        } else if (action === 'deploy') {
          console.log('==> Deploying Ingress & TLS fabric...');
          const res = await deployIngressFabric(process.cwd());
          // Batch D9: a failed deploy used to print ✖ but still exit 0.
          if (!res.success) {
            fail(`Ingress deploy failed: ${res.message}${res.error ? `: ${res.error}` : ''}`);
          }
          console.log(`✔ ${res.message}`);
        } else if (action === 'certs') {
          // Batch D10: `certs` used to silently fall back from mkcert to
          // production Let's Encrypt, and a double failure crashed with
          // a stack trace. mkcert is now the only default; Let's
          // Encrypt requires an explicit --letsencrypt.
          if (opts.letsencrypt) {
            console.log("==> Setting up certificates with Let's Encrypt...");
            const res = await setupLetsEncrypt(process.cwd());
            console.log(`✔ ${res.output}`);
          } else {
            console.log('==> Setting up certificates with mkcert...');
            try {
              const res = await setupMkcert(process.cwd());
              console.log(`✔ ${res.output}`);
            } catch (err) {
              fail(
                `mkcert setup failed: ${errMsg(err)}. Refusing to fall back to production Let's Encrypt automatically — ` +
                  `re-run 'vow ingress certs --letsencrypt' to use Let's Encrypt instead.`,
              );
            }
          }
        }
      } catch (err) {
        fail(`Ingress ${action} failed: ${errMsg(err)}`);
      }
    });

  // Command: storage
  program
    .command('storage [action] [arg]')
    .description('Manage distributed storage fabric, OpenEBS LocalPV, and performance benchmarks')
    .action(async (action = 'status', arg) => {
      if (!['status', 'deploy', 'bench'].includes(action)) {
        unknownAction('storage', action, ['status', 'deploy', 'bench']);
      }
      try {
        if (action === 'status') {
          const s = await getStorageFabricStatus(process.cwd());
          console.log(`Primary Storage Engine: ${s.primaryEngine}`);
          console.log(`StorageClasses (${s.storageClasses.length}): ${s.storageClasses.map(c => `${c.name}${c.isDefault ? ' (default)' : ''}`).join(', ') || 'none'}`);
          console.log(`Volumes: ${s.totalPVs} PVs | ${s.boundPVCs} Bound PVCs | ${s.unboundPVCs} Pending PVCs`);
          console.log(`Host Volume Groups: ${s.hostVolumeGroups.join(', ') || 'none detected'}`);
          console.log(`Prerequisites (${s.prereqs.length}): ${s.prereqs.map(p => `${p.name}: ${p.passed ? 'PASS' : 'WARN'}`).join(' | ')}`);
        } else if (action === 'deploy') {
          console.log('==> Deploying OpenEBS storage fabric...');
          const res = await deployOpenEBS(process.cwd());
          // Batch D9: deploy used to print ✔ unconditionally (and the
          // underlying helm failure threw, crashing with a stack trace).
          if (!res.success) {
            fail(`OpenEBS deploy failed: ${res.output}`);
          }
          console.log(`✔ OpenEBS deployed: ${res.output}`);
        } else if (action === 'bench') {
          const sc = arg || 'local-path';
          console.log(`==> Running storage benchmark against StorageClass '${sc}'...`);
          const res = await runStorageBenchmark(process.cwd(), sc);
          if (res.success) {
            console.log(`✔ Benchmark completed on '${sc}': Write Speed = ${res.writeSpeedMbSec} MB/s | Est IOPS = ${res.iops} | Latency = ${res.latencyMs}ms`);
          } else {
            // Batch D9: bench printed ✖ but exited 0.
            fail(`Benchmark failed: ${res.error}`);
          }
        }
      } catch (err) {
        fail(`Storage ${action} failed: ${errMsg(err)}`);
      }
    });

  // Command: app
  program
    .command('app <action> [appId]')
    .description('Manage application catalog, lifecycle, and deployments')
    .option('--engine <engine>', 'Deployment engine (argocd, helm, flux)', 'argocd')
    .action(async (action, appId, opts) => {
      if (!['list', 'deploy', 'remove', 'status'].includes(action)) {
        unknownAction('app', action, ['list', 'deploy', 'remove', 'status']);
      }
      try {
        if (action === 'list') {
          const apps = listCatalogApps(process.cwd());
          console.log(`Application Catalog (${apps.length} available):`);
          for (const a of apps) {
            console.log(`  • ${a.appId.padEnd(24)} [${a.category.padEnd(26)}] defaultNs=${a.defaultNamespace.padEnd(16)} (argo=${a.hasArgoManifest}, helm=${a.hasLocalChart})`);
          }
        } else if (action === 'deploy') {
          if (!appId) {
            fail('app deploy requires an appId (e.g. vow app deploy nextcloud)');
          }
          console.log(`==> Deploying application '${appId}' using engine '${opts.engine}'...`);
          const res = await deployCatalogApp(process.cwd(), appId, { engine: opts.engine });
          // Batch D9: a failed deploy used to print ✖ but still exit 0.
          if (!res.success) {
            fail(`Deploy failed: ${res.message}${res.error ? `: ${res.error}` : ''}`);
          }
          console.log(`✔ ${res.message}`);
        } else if (action === 'remove') {
          if (!appId) {
            fail('app remove requires an appId (e.g. vow app remove nextcloud)');
          }
          const res = await removeCatalogApp(process.cwd(), appId);
          // Batch D9: removeCatalogApp used to report success even when
          // both underlying removals failed (see app-deployer.ts).
          if (!res.success) {
            fail(`Remove failed: ${res.message}`);
          }
          console.log(`✔ ${res.message}`);
        } else if (action === 'status') {
          if (!appId) {
            fail('app status requires an appId');
          }
          const s = await getCatalogAppStatus(process.cwd(), appId);
          console.log(`App '${appId}': Deployed=${s.isDeployed} Status=${s.status.toUpperCase()} (Pods: ${s.pods.length}, ArgoSync: ${s.argoSyncStatus || 'N/A'})`);
          for (const p of s.pods) {
            console.log(`  • ${p.name.padEnd(30)} ${p.status.padEnd(12)} ready=${p.ready} restarts=${p.restarts}`);
          }
        }
      } catch (err) {
        fail(`App ${action} failed: ${errMsg(err)}`);
      }
    });

  // Command: k3s
  program
    .command('k3s <action> [nodeName]')
    .description('Production K3s cluster administration, health watchdog, and CIS hardening')
    .option('--force', 'Allow forceful drain: evict DaemonSet pods, delete emptyDir data, and force eviction')
    .action(async (action, nodeName, opts) => {
      const knownActions = ['health', 'cis', 'nodes', 'drain', 'cordon', 'uncordon'];
      if (!knownActions.includes(action)) {
        // Batch D10: `vow k3s add-node …` used to silently exit 0 doing
        // nothing. Node provisioning lives in the shell dispatcher, not
        // the Ink CLI — say so instead of pretending to run it.
        if (action === 'add-node') {
          console.error(
            `Unknown k3s action: 'add-node'. The Ink CLI does not provision nodes; ` +
              `use './up k3s:add-node --role agent' (see README) instead.`,
          );
          process.exit(1);
        }
        unknownAction('k3s', action, knownActions);
      }
      try {
        if (action === 'health') {
          const h = await getK3sHealthScore(process.cwd());
          console.log(`K3s Health Score: ${h.score}/100 [${h.grade}] | Latency: ${h.apiLatencyMs}ms | etcd: ${h.etcdQuorum ? 'HEALTHY' : 'DEGRADED'}`);
          console.log(`Nodes: ${h.nodes.total} total (${h.nodes.ready} ready, ${h.nodes.notReady} not-ready)`);
          console.log(`Pods: ${h.pods.total} total (${h.pods.running} running, ${h.pods.failing} failing, ${h.pods.totalRestarts} restarts)`);
          if (h.recommendations.length > 0) {
            console.log(`Alerts & Recommendations (${h.recommendations.length}):`);
            for (const r of h.recommendations) console.log(`  ⚠ ${r}`);
          }
        } else if (action === 'cis') {
          const c = await runK3sCisAudit(process.cwd());
          console.log(`CIS Benchmark Compliance: ${c.scorePercentage}% (${c.passedChecks} PASS / ${c.failedChecks} FAIL / ${c.warnChecks} WARN)`);
          for (const f of c.findings) {
            console.log(`  [${f.status.padEnd(4)}] ${f.id.padEnd(10)} ${f.description.padEnd(40)} ${f.details}`);
            if (f.remediation) console.log(`         ↪ Fix: ${f.remediation}`);
          }
        } else if (action === 'nodes') {
          const nodes = await getK3sNodes(process.cwd());
          console.log(`Cluster Nodes (${nodes.length}):`);
          for (const n of nodes) {
            console.log(`  • ${n.name.padEnd(20)} ${n.status.padEnd(12)} IP=${n.internalIp.padEnd(16)} roles=${n.roles.join(',')} version=${n.kubeletVersion}`);
          }
        } else if (action === 'drain') {
          if (!nodeName) {
            fail('k3s drain requires a node name');
          }
          // Batch D10: the destructive drain flags now require explicit
          // --force. Without it the drain runs kubectl's safe defaults
          // (no DaemonSet eviction, no emptyDir deletion, no force).
          console.log(
            `==> Draining node '${nodeName}'...` +
              (opts.force
                ? ' (--force: DaemonSet pods will be evicted, emptyDir data deleted)'
                : ' (safe mode: pass --force to evict DaemonSet pods and delete emptyDir data)'),
          );
          const res = await drainK3sNodeLive(
            process.cwd(),
            nodeName,
            opts.force ? { force: true, ignoreDaemonsets: true, deleteEmptyDir: true } : {},
          );
          // Batch D9: a failed drain used to print ✖ but still exit 0.
          if (!res.success) {
            fail(`Drain failed: ${res.output}`);
          }
          console.log(`✔ Node drained: ${res.output}`);
        } else if (action === 'cordon' || action === 'uncordon') {
          if (!nodeName) {
            fail('node name required');
          }
          const res = await cordonK3sNodeLive(process.cwd(), nodeName, action === 'uncordon');
          // Batch D9: a failed cordon/uncordon used to print ✖ but exit 0.
          if (!res.success) {
            fail(`${action} failed: ${res.message}`);
          }
          console.log(`✔ ${res.message}`);
        }
      } catch (err) {
        fail(`k3s ${action} failed: ${errMsg(err)}`);
      }
    });

  return program;
}

export type DispatchMode = 'authz' | 'tui' | 'commander';

/**
 * Entry-point dispatch (Batch D10 — the old `--interactive anywhere
 * hijacks the command` behaviour is gone):
 * - `vow authz ...` is delegated raw to the orchestrator's authz CLI
 *   (commander would mangle its flags, so it bypasses the parser);
 * - no args, or -i/--interactive with NO command token, launches the
 *   TUI (`--dry-run` alongside it is threaded through to the App);
 * - anything with a command token goes through commander, so
 *   `vow up --interactive` reaches the up command's own --interactive
 *   option (with --dry-run threaded into the TUI it renders) instead
 *   of being hijacked into the bare menu TUI and dropping --dry-run.
 */
export function resolveDispatch(rawArgs: string[]): DispatchMode {
  if (rawArgs[0] === 'authz') return 'authz';
  const firstCommand = rawArgs.find((a) => !a.startsWith('-'));
  if (firstCommand === undefined) {
    if (
      rawArgs.length === 0 ||
      rawArgs.includes('-i') ||
      rawArgs.includes('--interactive')
    ) {
      return 'tui';
    }
    return 'commander';
  }
  return 'commander';
}
