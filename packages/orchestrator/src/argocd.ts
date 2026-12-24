import * as fs from 'node:fs';
import * as path from 'node:path';
import { substituteVariables } from './template.js';
import { mergeYamlStrings } from './yaml.js';
import {
  processManager,
  assertCommandSuccess,
  type CommandWaitResult,
  type RunCommandOptions,
  type TaskRun,
} from './executor.js';
import { loadProjectConfig } from './config.js';
import { assertK8sObjectName } from './exec-argv.js';
import { resolveArgoDir } from './app-aliases.js';

export interface ArgoAppManifestResult {
  appName: string;
  hasOverride: boolean;
  templatedYaml: string;
}

/** One entry of an application's ArgoCD sync history. */
export interface ArgoHistoryEntry {
  /** Per-app auto-incrementing history id (what `argocd app rollback` takes). */
  id: number;
  /** Revision the sync was performed against (git SHA, branch, or chart version). */
  revision: string;
  /** ISO timestamp the sync completed. */
  deployedAt: string;
}

/**
 * An application's history plus the live resource stats the rewind
 * snapshot contract needs. `resourceCount` / `healthyPercent` come
 * from the same `argocd app get` read as the history, so one CLI call
 * serves the whole snapshot row.
 */
export interface ArgoAppHistory {
  entries: ArgoHistoryEntry[];
  /** Number of resources the application currently manages. */
  resourceCount: number;
  /** Share of managed resources whose health status is Healthy (0–100). */
  healthyPercent: number;
  /** Revision the application is currently synced to, when known. */
  currentRevision?: string;
}

/** Awaitable command runner (defaults to the real executor). */
export type ArgoRunCommand = (
  command: string,
  args: string[],
  options: RunCommandOptions
) => Promise<CommandWaitResult>;

function defaultRun(
  command: string,
  args: string[],
  options: RunCommandOptions
): Promise<CommandWaitResult> {
  return processManager.runCommandAndWait(command, args, options);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/**
 * Parse the `status.history` records out of an `argocd app get -o json`
 * document, plus the live resource stats.
 *
 * NOTE: the history is read from `app get`, not `argocd app history`:
 * that command's `-o` only accepts `wide|id` (no JSON), so its table
 * would need fragile column parsing. `app get -o json` carries the
 * identical `status.history` records as structured JSON.
 */
export function parseArgoAppHistory(appJson: unknown): ArgoAppHistory {
  const doc = asRecord(appJson) ?? {};
  const status = asRecord(doc.status) ?? {};
  const entries: ArgoHistoryEntry[] = [];
  for (const raw of asArray(status.history)) {
    const entry = asRecord(raw);
    if (!entry) continue;
    const id = entry.id;
    const revision = entry.revision;
    const deployedAt = entry.deployedAt;
    if (
      typeof id !== 'number' ||
      !Number.isInteger(id) ||
      typeof revision !== 'string' ||
      !revision ||
      typeof deployedAt !== 'string' ||
      !deployedAt
    ) {
      continue;
    }
    entries.push({ id, revision, deployedAt });
  }
  const resources = asArray(status.resources);
  const resourceCount = resources.length;
  const healthyCount = resources.filter((raw) => {
    const health = asRecord(asRecord(raw)?.health);
    return health?.status === 'Healthy';
  }).length;
  const sync = asRecord(status.sync);
  const currentRevision =
    typeof sync?.revision === 'string' && sync.revision ? sync.revision : undefined;
  return {
    entries,
    resourceCount,
    healthyPercent: resourceCount === 0 ? 100 : Math.round((healthyCount / resourceCount) * 100),
    currentRevision,
  };
}

/**
 * Parse the resynced count out of an `argocd app get -o json` document:
 * the resources the last sync operation applied (`Synced` or `Pruned`
 * in `status.operationState.syncResult.resources`). Returns null when
 * the document carries no sync result — the count is then
 * unverifiable, and the caller must surface that instead of inventing
 * a number.
 */
export function parseArgoAppSyncResult(appJson: unknown): { resyncedCount: number } | null {
  const doc = asRecord(appJson) ?? {};
  const operationState = asRecord(asRecord(doc.status)?.operationState);
  const syncResult = asRecord(operationState?.syncResult);
  if (!syncResult) return null;
  const resources = asArray(syncResult.resources);
  let resyncedCount = 0;
  for (const raw of resources) {
    const status = asRecord(raw)?.status;
    if (status === 'Synced' || status === 'Pruned') resyncedCount += 1;
  }
  return { resyncedCount };
}

/**
 * A git revision as ArgoCD accepts it for `--revision`: a branch, tag,
 * or commit SHA. Anything else (spaces, shell metacharacters, option
 * lookalikes) is rejected before it reaches a command line. The
 * revision rewind passes here comes from ArgoCD's own history listing,
 * but the check is cheap and the method is public.
 */
export function assertArgoRevision(revision: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/.test(revision)) {
    throw new Error(`Invalid ArgoCD revision: ${JSON.stringify(revision)}`);
  }
  return revision;
}

export class ArgoManager {
  constructor(private projectRoot: string) {}

  /**
   * Reads, merges overrides, and templates an ArgoCD application manifest
   */
  public prepareAppManifest(appName: string): ArgoAppManifestResult {
    const config = loadProjectConfig(this.projectRoot);
    const baseArgoPath = path.join(this.projectRoot, 'argo', resolveArgoDir(appName), 'argocd.yaml');
    const overrideArgoPath = path.join(this.projectRoot, '.argo_overrides', resolveArgoDir(appName), 'argocd.yaml');

    if (!fs.existsSync(baseArgoPath)) {
      throw new Error(`Base Argo manifest not found at ${baseArgoPath}`);
    }

    let yamlContent = fs.readFileSync(baseArgoPath, 'utf-8');
    const hasOverride = fs.existsSync(overrideArgoPath);

    if (hasOverride) {
      const overrideContent = fs.readFileSync(overrideArgoPath, 'utf-8');
      yamlContent = mergeYamlStrings(yamlContent, overrideContent);
    }

    // Substitute variables using current configuration
    const templatedYaml = substituteVariables(yamlContent, config.raw, {
      preserveUnknown: true,
    });

    return {
      appName,
      hasOverride,
      templatedYaml,
    };
  }

  /**
   * Deploys an ArgoCD application using argocd app create --upsert
   */
  public deployApp(appName: string): TaskRun {
    const config = loadProjectConfig(this.projectRoot);
    const { templatedYaml } = this.prepareAppManifest(appName);

    // Save templated manifest to a temporary location
    const tmpDir = path.join(this.projectRoot, '.vow-cache', 'argo');
    if (!fs.existsSync(tmpDir)) {
      fs.mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
    }

    const tmpFile = path.join(tmpDir, `${appName}.yaml`);
    // Templated manifests carry substituted secrets: private file
    // mode, enforced with chmod because writeFileSync's mode only
    // applies when the file is first created (S2-H1).
    fs.writeFileSync(tmpFile, templatedYaml, { encoding: 'utf-8', mode: 0o600 });
    fs.chmodSync(tmpFile, 0o600);

    // $ARGOCD_CREATE_APP_EXTRA_ARGS is appended verbatim when the
    // operator sets it; TLS verification stays ON by default.
    // `--insecure` is therefore opt-in only (set it explicitly in
    // ARGOCD_CREATE_APP_EXTRA_ARGS for a self-signed local ArgoCD).
    const extraArgsRaw = config.raw['ARGOCD_CREATE_APP_EXTRA_ARGS']?.trim();
    const extraArgs = (extraArgsRaw ? extraArgsRaw : '')
      .split(/\s+/)
      .filter(Boolean);
    // Parity with src/argoRunner.bash: THIS_ARGOCD_INSECURE=1/true is
    // the explicit opt-in for a self-signed local ArgoCD.
    const insecureOptIn = config.raw['THIS_ARGOCD_INSECURE'];
    if ((insecureOptIn === '1' || insecureOptIn === 'true') && !extraArgs.includes('--insecure')) {
      extraArgs.push('--insecure');
    }
    const logLevel = config.raw['THIS_ARGO_LOG_LEVEL'] || 'info';

    return processManager.runCommand(
      'argocd',
      [
        'app',
        'create',
        '--upsert',
        ...extraArgs,
        '--name',
        appName,
        '--loglevel',
        logLevel,
        '--grpc-web',
        '-f',
        tmpFile,
      ],
      {
        cwd: this.projectRoot, cwdRoot: this.projectRoot,
        env: config.raw,
      }
    );
  }

  /**
   * Syncs an ArgoCD application, optionally to a specific revision
   * (a rewind). The revision is validated before it reaches the
   * command line; callers without one get the previous behaviour.
   */
  public syncApp(appName: string, opts: { revision?: string } = {}): TaskRun {
    const config = loadProjectConfig(this.projectRoot);

    // Positional app name: a dash-led value would be re-read as an
    // argocd flag (`argocd app sync --help` exits 0 → task `completed`).
    const args = ['app', 'sync', assertK8sObjectName(appName, 'application name')];
    if (opts.revision !== undefined) {
      args.push('--revision', assertArgoRevision(opts.revision));
    }
    args.push('--grpc-web');

    return processManager.runCommand('argocd', args, {
      cwd: this.projectRoot, cwdRoot: this.projectRoot,
      env: config.raw,
    });
  }

  /** Run an awaited argocd read against the project config env. */
  private async runArgoRead(
    args: string[],
    run: ArgoRunCommand,
    label: string
  ): Promise<CommandWaitResult> {
    const config = loadProjectConfig(this.projectRoot);
    const result = await run('argocd', args, {
      cwd: this.projectRoot, cwdRoot: this.projectRoot,
      env: config.raw,
    });
    assertCommandSuccess(result, label);
    return result;
  }

  /** Parse an `argocd app get -o json` document (shared by history + sync result). */
  private async fetchAppJson(
    appName: string,
    run: ArgoRunCommand
  ): Promise<unknown> {
    const result = await this.runArgoRead(
      ['app', 'get', appName, '-o', 'json', '--grpc-web'],
      run,
      `argocd app get ${appName}`
    );
    try {
      return JSON.parse(result.stdout) as unknown;
    } catch {
      throw new Error(`argocd app get ${appName} returned unparseable JSON`);
    }
  }

  /**
   * Reads an application's sync history (see `parseArgoAppHistory` for
   * why this goes through `app get` rather than `app history`).
   * A non-zero exit throws; an app with no history yields zero entries.
   */
  public async getAppHistory(
    appName: string,
    run: ArgoRunCommand = defaultRun
  ): Promise<ArgoAppHistory> {
    return parseArgoAppHistory(await this.fetchAppJson(appName, run));
  }

  /**
   * Renders an application's manifests at a specific revision
   * (`argocd app manifests --revision`, git source). Returns the raw
   * multi-document YAML stdout; a non-zero exit throws.
   */
  public async getAppManifests(
    appName: string,
    revision: string,
    run: ArgoRunCommand = defaultRun
  ): Promise<string> {
    const result = await this.runArgoRead(
      [
        'app',
        'manifests',
        appName,
        '--revision',
        assertArgoRevision(revision),
        '--source',
        'git',
        '--grpc-web',
      ],
      run,
      `argocd app manifests ${appName}`
    );
    return result.stdout;
  }

  /**
   * Reads the resynced count from the application's last sync
   * operation. Throws when the app carries no sync result — the count
   * is unverifiable then, and must not be guessed.
   */
  public async getAppSyncResult(
    appName: string,
    run: ArgoRunCommand = defaultRun
  ): Promise<{ resyncedCount: number }> {
    const parsed = parseArgoAppSyncResult(await this.fetchAppJson(appName, run));
    if (!parsed) {
      throw new Error(
        `argocd app get ${appName} carries no sync result; the resynced count cannot be verified`
      );
    }
    return parsed;
  }
}
