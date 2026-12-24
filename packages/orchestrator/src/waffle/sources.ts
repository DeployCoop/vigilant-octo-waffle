/**
 * Waffle pipeline sources and their manager (WS6 split of waffle.ts).
 * Behavior-preserving file motion only — see the WS6 decomposition PR.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';

import { getChartsDirectory } from '../config.js';
import { execAsync } from './shared.js';
import { execFileAsync } from '../exec-argv.js';
import { type WafflePipelineMetadata, type WafflePipeline, loadWafflePipeline, validateWafflePipeline } from './schema.js';

// ============================================================================
// 3. MULTI-SOURCE MONITORING & REGISTRATION
// ============================================================================

/** Redacts any `scheme://userinfo@` credential from a URL for display/storage in errors. */
export function redactGitUrl(url: string): string {
  // Manual scan (no regex): a credential pattern over uncontrolled
  // input is a polynomial-backtracking risk (CodeQL js/polynomial-redos).
  let out = '';
  let rest = url;
  for (;;) {
    const schemeEnd = rest.indexOf('://');
    if (schemeEnd <= 0) return out + rest;
    const authorityStart = schemeEnd + 3;
    const at = rest.indexOf('@', authorityStart);
    if (at === -1) return out + rest;
    const slash = rest.indexOf('/', authorityStart);
    const spaceAt = rest.slice(authorityStart, at).search(/\s/);
    if ((slash !== -1 && slash < at) || spaceAt !== -1) {
      // '@' is in the path or after whitespace, not userinfo; emit
      // through the scheme and keep scanning the remainder.
      out += rest.slice(0, authorityStart);
      rest = rest.slice(authorityStart);
      continue;
    }
    out += rest.slice(0, authorityStart) + '***@';
    rest = rest.slice(at + 1);
  }
}

/** Redacts embedded URL credentials anywhere in an error message. */
function redactCredentialText(text: string): string {
  return redactGitUrl(text);
}

/**
 * Git URL / branch validation for source registration (bug-hunt B12).
 *
 * Previously `addSource`/`syncSource` passed `pathOrUrl` straight to
 * `git clone` after only `.trim()`ing it, so an `ext::` transport URL or
 * an option-like value (`--upload-pack=…`) was parsed by git as a
 * transport/option rather than a repository location. This environment's
 * git blocks those shapes itself, but the safety must not rest on
 * git's version-dependent guards. Validation runs BEFORE the clone
 * try/catch blocks on purpose: those catches convert every failure
 * into a stored `status: 'error'`, which would silently swallow a
 * rejected URL instead of failing the registration loudly.
 */
export function validateGitSourceUrl(url: string): void {
  if (url.startsWith('-')) {
    throw new Error(
      `Git source URL "${redactGitUrl(url)}" must not begin with '-' (it would be parsed as a git option)`
    );
  }
  if (url.startsWith('ext::')) {
    throw new Error(
      'Git source URL must not use the ext:: transport (it executes an arbitrary command)'
    );
  }
  // Control characters / whitespace can smuggle option boundaries through
  // transports that re-split the URL. (Checked by code point, not a
  // regex, so no-control-regex stays satisfied.)
  const hasControlOrWhitespace = [...url].some((ch) => {
    const code = ch.charCodeAt(0);
    return code <= 0x20 || code === 0x7f || /\s/.test(ch);
  });
  if (hasControlOrWhitespace) {
    throw new Error('Git source URL must not contain whitespace or control characters');
  }
  const isHttps = url.startsWith('https://');
  const isSsh = url.startsWith('ssh://');
  // scp-like syntax: [user@]host:path — no scheme, exactly one colon
  // separating a hostname from a path, and no leading dash (checked above).
  const isScpLike = /^[^/:@\s]+@[^/:@\s]+:[^:\s][^\s]*$/.test(url);
  if (!isHttps && !isSsh && !isScpLike) {
    throw new Error(
      `Git source URL "${redactGitUrl(url)}" is not an allowed shape (expected https://, ssh://, or user@host:path)`
    );
  }
  // Embedded credentials would be persisted plaintext in
  // .vow_waffles.json and echoed by git in error output. Reject them:
  // any password, and any userinfo at all on https URLs (a bare
  // `https://token@host` is a credential too). An ssh username
  // (`ssh://git@host`, scp-like `git@host:path`) is not a secret and
  // stays allowed. Use a credential helper / ssh key instead.
  if (isHttps || isSsh) {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new Error(`Git source URL "${redactGitUrl(url)}" is not a valid URL`);
    }
    if (!parsed.hostname) {
      throw new Error(`Git source URL "${redactGitUrl(url)}" has no host`);
    }
    if (parsed.password || (isHttps && parsed.username)) {
      throw new Error(
        'Git source URL must not contain embedded credentials; use a credential helper or ssh key instead'
      );
    }
  }
}

/** Same leading-dash rule as `assertSafeGitValue` (waffle/images.ts). */
export function validateGitBranch(branch: string): void {
  if (branch.startsWith('-')) {
    throw new Error(
      `Git branch "${branch}" must not begin with '-' (it would be parsed as a git option)`
    );
  }
}

/**
 * Resolves a path through symlinks as far as it exists on disk: the
 * deepest existing ancestor is realpath'd and the non-existent suffix
 * re-appended. Lexical `path.resolve` containment alone lets a symlink
 * inside the allowed root point outside it.
 */
function resolveRealPath(target: string): string {
  const resolved = path.resolve(target);
  const suffix: string[] = [];
  let current = resolved;
  for (;;) {
    try {
      return suffix.length === 0
        ? fs.realpathSync(current)
        : path.join(fs.realpathSync(current), ...suffix);
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return resolved;
      suffix.unshift(path.basename(current));
      current = parent;
    }
  }
}

function isPathInside(baseDir: string, target: string, allowEqual: boolean): boolean {
  const realBase = resolveRealPath(baseDir);
  const realTarget = resolveRealPath(target);
  if (realTarget === realBase) return allowEqual;
  return realTarget.startsWith(realBase + path.sep);
}

/**
 * Local-directory sources must be absolute paths contained in the project
 * root: a relative or outside-root directory would let a source
 * registration point the pipeline loader (and chart scans) at arbitrary
 * on-disk trees. Containment is checked on realpaths, so a symlink
 * inside the root pointing outside is rejected too.
 */
export function validateLocalSourcePath(projectRoot: string, dir: string): void {
  if (!path.isAbsolute(dir)) {
    throw new Error(`Local source directory "${dir}" must be an absolute path`);
  }
  if (!isPathInside(projectRoot, dir, true)) {
    throw new Error(
      `Local source directory "${dir}" must be inside the project root "${path.resolve(projectRoot)}"`
    );
  }
}

export interface WaffleSource {
  id: string;
  name: string;
  type: 'local' | 'git' | 'blueprint';
  pathOrUrl: string;
  branch?: string;
  currentSha?: string;
  lastSynced?: string;
  status: 'ready' | 'syncing' | 'error' | 'unreachable';
  errorMessage?: string;
  pipelineMetadata?: WafflePipelineMetadata;
  chartCount: number;
  stagesCount: number;
  stepsCount: number;
  localPath: string;
  blueprintId?: string;
}

export class WaffleSourceManager {
  private sourcesFile: string;
  private cacheDir: string;
  private projectRoot: string;

  constructor(projectRoot: string) {
    this.projectRoot = projectRoot;
    this.sourcesFile = path.join(projectRoot, '.vow_waffles.json');
    this.cacheDir = path.join(projectRoot, '.vow-cache', 'waffles');
  }

  /**
   * Initializes cache directories and seeds the sources file if needed
   */
  public async init(): Promise<void> {
    if (!fs.existsSync(this.cacheDir)) {
      await fs.promises.mkdir(this.cacheDir, { recursive: true });
    }

    if (!fs.existsSync(this.sourcesFile)) {
      const initialSources: WaffleSource[] = [];

      // Auto-detect if project has a charts directory with waffle.yaml
      const chartsDir = getChartsDirectory(this.projectRoot);
      const chartsWaffle = path.join(chartsDir, 'waffle.yaml');
      if (fs.existsSync(chartsWaffle)) {
        try {
          const { pipeline } = await loadWafflePipeline(chartsDir);
          const validation = validateWafflePipeline(pipeline, chartsDir);
          initialSources.push({
            id: 'local-charts',
            name: pipeline.metadata.name || 'Local Charts Ecosystem',
            type: 'local',
            pathOrUrl: chartsDir,
            status: validation.valid ? 'ready' : 'error',
            errorMessage: validation.errors[0],
            pipelineMetadata: pipeline.metadata,
            chartCount: fs.readdirSync(chartsDir).filter((f) => {
              const p = path.join(chartsDir, f);
              return fs.statSync(p).isDirectory() && (fs.existsSync(path.join(p, 'Chart.yaml')) || fs.existsSync(path.join(p, 'Chart.yml')));
            }).length,
            stagesCount: validation.stagesCount,
            stepsCount: validation.stepsCount,
            localPath: chartsDir,
            lastSynced: new Date().toISOString(),
          });
        } catch {
          // ignore seed errors
        }
      }

      await this.saveSources(initialSources);
    }
  }

  /**
   * Retrieves all registered sources. A corrupt sources file fails
   * loudly (after backing the corrupt bytes up beside it) instead of
   * returning [] — the old behavior let the next addSource overwrite
   * the file and silently drop every registered source.
   */
  public async getSources(): Promise<WaffleSource[]> {
    await this.init();
    let raw: string;
    try {
      raw = await fs.promises.readFile(this.sourcesFile, 'utf-8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return [];
      throw err;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      const backup = await this.backupCorruptSourcesFile();
      throw new Error(
        `Waffle sources file ${this.sourcesFile} is corrupt JSON (${err instanceof Error ? err.message : String(err)}); ` +
          `backed up to ${backup} and refusing to treat it as empty`,
        { cause: err }
      );
    }
    if (!Array.isArray(parsed)) {
      const backup = await this.backupCorruptSourcesFile();
      throw new Error(
        `Waffle sources file ${this.sourcesFile} does not contain a JSON array; ` +
          `backed up to ${backup} and refusing to treat it as empty`
      );
    }
    return parsed as WaffleSource[];
  }

  private async backupCorruptSourcesFile(): Promise<string> {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const backup = `${this.sourcesFile}.corrupt-${stamp}-${randomBytes(4).toString('hex')}`;
    try {
      await fs.promises.copyFile(this.sourcesFile, backup);
      await fs.promises.chmod(backup, 0o600).catch(() => undefined);
      return backup;
    } catch {
      return '(backup failed)';
    }
  }

  /**
   * Saves source list to .vow_waffles.json atomically (temp file in the
   * same directory + fsync + rename) with mode 0600: a crash mid-write
   * cannot truncate the registry, and the file may reference private
   * repository locations.
   */
  public async saveSources(sources: WaffleSource[]): Promise<void> {
    const dir = path.dirname(this.sourcesFile);
    await fs.promises.mkdir(dir, { recursive: true });
    const tmp = path.join(
      dir,
      `.vow_waffles.json.tmp-${process.pid}-${randomBytes(8).toString('hex')}`
    );
    try {
      const handle = await fs.promises.open(tmp, 'w', 0o600);
      try {
        await handle.writeFile(JSON.stringify(sources, null, 2), 'utf-8');
        await handle.sync();
      } finally {
        await handle.close();
      }
      await fs.promises.chmod(tmp, 0o600);
      await fs.promises.rename(tmp, this.sourcesFile);
      await fs.promises.chmod(this.sourcesFile, 0o600);
    } catch (err) {
      await fs.promises.unlink(tmp).catch(() => undefined);
      throw err;
    }
  }

  /**
   * A stored git source's localPath is only ever a clone directory this
   * manager created under its cache dir. Anything else in a hand-edited
   * or corrupted .vow_waffles.json must not become a clone/fetch/reset
   * cwd or a recursive-delete target.
   */
  private assertGitLocalPathContained(localPath: string): void {
    if (typeof localPath !== 'string' || !path.isAbsolute(localPath)) {
      throw new Error(`Stored waffle source localPath "${String(localPath)}" is not an absolute path`);
    }
    if (!isPathInside(this.cacheDir, localPath, false)) {
      throw new Error(
        `Stored waffle source localPath "${localPath}" is outside the waffle cache directory "${this.cacheDir}"; refusing to sync or delete it`
      );
    }
    // A symlinked clone dir could redirect fetch/reset/rm elsewhere
    // even when its realpath happens to land back inside the cache.
    try {
      if (fs.lstatSync(localPath).isSymbolicLink()) {
        throw new Error(
          `Stored waffle source localPath "${localPath}" is a symlink; refusing to sync or delete through it`
        );
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
    }
  }

  /** Containment check for any stored source before trusting localPath. */
  private assertStoredLocalPathContained(source: WaffleSource): void {
    if (source.type === 'git') {
      this.assertGitLocalPathContained(source.localPath);
    } else {
      validateLocalSourcePath(this.projectRoot, source.localPath);
    }
  }

  /**
   * Registers a new local directory or remote Git URL
   */
  public async addSource(input: {
    type: 'local' | 'git';
    pathOrUrl: string;
    name?: string;
    branch?: string;
  }): Promise<WaffleSource> {
    await this.init();
    const sources = await this.getSources();

    const normalizedPath = input.pathOrUrl.trim();
    // Validate BEFORE the clone try/catch below: that catch converts
    // every failure into a stored 'error' status, which must not swallow
    // a rejected URL/branch.
    if (input.type === 'git') {
      validateGitSourceUrl(normalizedPath);
      if (input.branch) validateGitBranch(input.branch);
    } else {
      validateLocalSourcePath(this.projectRoot, normalizedPath);
    }
    const existing = sources.find((s) => s.pathOrUrl === normalizedPath);
    if (existing) {
      throw new Error(`Waffle source with path/URL "${redactGitUrl(normalizedPath)}" is already registered (id: ${existing.id})`);
    }

    const id = `waffle-${Date.now().toString(36)}-${randomBytes(8).toString('hex')}`;
    let localPath = normalizedPath;
    let currentSha: string | undefined;
    let pipelineMetadata: WafflePipelineMetadata | undefined;
    let chartCount = 0;
    let stagesCount = 0;
    let stepsCount = 0;
    let status: WaffleSource['status'] = 'ready';
    let errorMessage: string | undefined;

    if (input.type === 'git') {
      const targetDir = path.join(this.cacheDir, id);
      localPath = targetDir;
      try {
        const cloneArgs = ['clone', '--depth', '1'];
        if (input.branch) cloneArgs.push('-b', input.branch);
        // '--' keeps the URL positional even if a future validator change
        // lets a dash-led value through.
        cloneArgs.push('--', normalizedPath, targetDir);
        await execFileAsync('git', cloneArgs, { timeoutMs: 120_000 });
        const { stdout: shaOut } = await execAsync('git rev-parse HEAD', { cwd: targetDir, timeout: 120_000 });
        currentSha = shaOut.trim();

        const { pipeline } = await loadWafflePipeline(targetDir);
        const validation = validateWafflePipeline(pipeline, targetDir);
        pipelineMetadata = pipeline.metadata;
        stagesCount = validation.stagesCount;
        stepsCount = validation.stepsCount;
        chartCount = fs.readdirSync(targetDir).filter((f) => {
          const p = path.join(targetDir, f);
          return fs.statSync(p).isDirectory() && (fs.existsSync(path.join(p, 'Chart.yaml')) || fs.existsSync(path.join(p, 'Chart.yml')));
        }).length;
        if (!validation.valid) {
          status = 'error';
          errorMessage = validation.errors.join('; ');
        }
      } catch (err) {
        status = 'error';
        errorMessage = redactCredentialText(`Git clone/parse failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    } else {
      // Local directory
      if (!fs.existsSync(normalizedPath)) {
        throw new Error(`Directory does not exist on disk: ${normalizedPath}`);
      }
      try {
        const { pipeline } = await loadWafflePipeline(normalizedPath);
        const validation = validateWafflePipeline(pipeline, normalizedPath);
        pipelineMetadata = pipeline.metadata;
        stagesCount = validation.stagesCount;
        stepsCount = validation.stepsCount;
        chartCount = fs.readdirSync(normalizedPath).filter((f) => {
          const p = path.join(normalizedPath, f);
          try {
            return fs.statSync(p).isDirectory() && (fs.existsSync(path.join(p, 'Chart.yaml')) || fs.existsSync(path.join(p, 'Chart.yml')));
          } catch {
            return false;
          }
        }).length;
        if (!validation.valid) {
          status = 'error';
          errorMessage = validation.errors.join('; ');
        }
      } catch (err) {
        status = 'error';
        errorMessage = `Failed to load waffle.yaml: ${err instanceof Error ? err.message : String(err)}`;
      }
    }

    const newSource: WaffleSource = {
      id,
      name: input.name || pipelineMetadata?.name || path.basename(normalizedPath),
      type: input.type,
      pathOrUrl: normalizedPath,
      branch: input.branch || (input.type === 'git' ? 'main' : undefined),
      currentSha,
      lastSynced: new Date().toISOString(),
      status,
      errorMessage,
      pipelineMetadata,
      chartCount,
      stagesCount,
      stepsCount,
      localPath,
    };

    sources.push(newSource);
    await this.saveSources(sources);
    return newSource;
  }

  /**
   * Synchronizes / pulls updates for a registered source
   */
  public async syncSource(id: string): Promise<WaffleSource> {
    await this.init();
    const sources = await this.getSources();
    const sourceIndex = sources.findIndex((s) => s.id === id);
    if (sourceIndex === -1) {
      throw new Error(`Waffle source with ID "${id}" not found`);
    }

    const source = sources[sourceIndex];
    if (!source) throw new Error(`Waffle source with ID "${id}" not found`);
    // Re-validate a stored source before re-cloning: a source registered
    // before the URL allowlist existed (or edited by hand in
    // .vow_waffles.json) must not reach git unchecked. This throws
    // before the try/catch below so it fails loudly instead of becoming
    // a stored 'error' status.
    if (source.type === 'git') {
      validateGitSourceUrl(source.pathOrUrl);
      if (source.branch) validateGitBranch(source.branch);
    }
    // The stored localPath is the clone/fetch/reset target: it must be
    // contained (git: under the cache dir; local: under the project
    // root, realpath-checked) before anything runs against it.
    this.assertStoredLocalPathContained(source);
    source.status = 'syncing';
    await this.saveSources(sources);

    try {
      if (source.type === 'git') {
        const targetDir = source.localPath;
        if (!fs.existsSync(targetDir)) {
          const cloneArgs = ['clone', '--depth', '1'];
          if (source.branch) cloneArgs.push('-b', source.branch);
          cloneArgs.push('--', source.pathOrUrl, targetDir);
          await execFileAsync('git', cloneArgs, { timeoutMs: 120_000 });
        } else {
          await execAsync('git fetch --depth 1', { cwd: targetDir, timeout: 120_000 });
          await execAsync('git reset --hard FETCH_HEAD', { cwd: targetDir, timeout: 120_000 });
        }
        const { stdout: shaOut } = await execAsync('git rev-parse HEAD', { cwd: targetDir, timeout: 120_000 });
        source.currentSha = shaOut.trim();
      }

      const { pipeline } = await loadWafflePipeline(source.localPath);
      const validation = validateWafflePipeline(pipeline, source.localPath);
      source.pipelineMetadata = pipeline.metadata;
      source.stagesCount = validation.stagesCount;
      source.stepsCount = validation.stepsCount;
      source.status = validation.valid ? 'ready' : 'error';
      source.errorMessage = validation.valid ? undefined : validation.errors.join('; ');
      source.chartCount = fs.readdirSync(source.localPath).filter((f) => {
        const p = path.join(source.localPath, f);
        try {
          return fs.statSync(p).isDirectory() && (fs.existsSync(path.join(p, 'Chart.yaml')) || fs.existsSync(path.join(p, 'Chart.yml')));
        } catch {
          return false;
        }
      }).length;
      source.lastSynced = new Date().toISOString();
    } catch (err) {
      source.status = 'error';
      source.errorMessage = redactCredentialText(`Sync failed: ${err instanceof Error ? err.message : String(err)}`);
      source.lastSynced = new Date().toISOString();
    }

    sources[sourceIndex] = source;
    await this.saveSources(sources);
    return source;
  }

  /**
   * Deletes a registered source
   */
  public async removeSource(id: string): Promise<boolean> {
    await this.init();
    const sources = await this.getSources();
    const source = sources.find((s) => s.id === id);
    if (!source) return false;

    if (source.type === 'git' && fs.existsSync(source.localPath)) {
      // Recursive delete only ever targets a contained clone dir. A
      // stored path outside the cache (or a symlink) throws and the
      // source stays registered, rather than deleting arbitrary trees.
      this.assertGitLocalPathContained(source.localPath);
      try {
        await fs.promises.rm(source.localPath, { recursive: true, force: true });
      } catch {
        // ignore deletion cleanup error
      }
    }

    const updated = sources.filter((s) => s.id !== id);
    await this.saveSources(updated);
    return true;
  }

  /**
   * Fetches the validated pipeline for a given source
   */
  public async getSourcePipeline(id: string): Promise<{ pipeline: WafflePipeline; source: WaffleSource }> {
    const sources = await this.getSources();
    const source = sources.find((s) => s.id === id);
    if (!source) {
      throw new Error(`Waffle source with ID "${id}" not found`);
    }

    this.assertStoredLocalPathContained(source);
    const { pipeline } = await loadWafflePipeline(source.localPath);
    return { pipeline, source };
  }
}
