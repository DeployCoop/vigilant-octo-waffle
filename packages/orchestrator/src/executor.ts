import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import * as path from 'node:path';
import * as fs from 'node:fs';
import {
  TaskStore,
  taskStorePath,
  taskToRecord,
  redactSensitiveArgs,
  type TaskRecord,
} from './taskStore.js';
import { findProjectRoot } from './config.js';
import { redactText } from './redact.js';

export const ALLOWED_EXECUTABLES = new Set([
  'kubectl',
  'helm',
  'kind',
  'k3d',
  'k3s',
  'argocd',
  'flux',
  'velero',
  'docker',
  'mkcert',
  'echo',
  'ssh',
  'scp',
  'git',
  'hubble',
]);

/**
 * Per-binary argument policy (bug-sweep fix, 2026-10-14).
 *
 * The allowlist used to validate only the binary NAME: any allowlisted
 * binary accepted arbitrary arguments, which quietly re-opened code
 * execution (`git -c core.sshCommand=...`, `ssh -o ProxyCommand=...`,
 * `docker run --privileged`, `helm --post-renderer`, GNU parallel).
 * Returns a rejection reason, or null when the arguments are acceptable.
 */
/**
 * Flag-aware subcommand extraction (bug-hunt Batch A2 fix).
 *
 * The old code took the first non-dash token as the subcommand, but a
 * value-taking flag's separate value is also a non-dash token — so
 * `kubectl -n foo exec …` read `foo` as the subcommand and missed the
 * `exec` ban, and `docker --tlskey images run …` read `images` (itself
 * allowed) and missed `run`. Walk the args, skipping the values of
 * known value-taking flags in both `--flag value` and `--flag=value`
 * forms (`--flag=value` tokens start with '-' and are skipped as flags),
 * and honor `--` as the flag terminator: the token after it is the
 * subcommand even if it starts with '-'. Returns the first remaining
 * non-flag token, or undefined when there is none.
 */
function firstSubcommand(args: string[], valueFlags: ReadonlySet<string>): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') {
      return args[i + 1];
    }
    if (valueFlags.has(arg)) {
      i++; // skip the flag's separate value
      continue;
    }
    if (arg.startsWith('-')) continue;
    return arg;
  }
  return undefined;
}

/** kubectl global flags that take a separate value (see `kubectl options`). */
const KUBECTL_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-n', '--namespace',
  '--kubeconfig',
  '--context', '--cluster', '--user', '--username', '--password',
  '--client-certificate', '--client-key', '--certificate-authority',
  '--tls-server-name', '--token',
  '--as', '--as-group', '--as-uid',
  '-o', '--output',
  '--selector', '-l', '--field-selector', '--sort-by',
  '--cache-dir', '--request-timeout',
]);

/** Docker global flags that take a separate value (see `docker --help`). */
const DOCKER_GLOBAL_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '--config', '--host', '-H', '--context', '-c', '--log-level', '-l',
  '--tlskey', '--tlscert', '--tlscacert',
]);

/** hubble observe flags that take a separate value (see `hubble observe --help`). */
const HUBBLE_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '--server', '--output', '--last', '--namespace', '--protocol', '--verdict',
  '--since', '--until', '--request-timeout', '--to-port', '--from-port',
  '--from-pod', '--to-pod', '--from-namespace', '--to-namespace',
  '--from-ip', '--to-ip', '--http-method', '--http-status', '--label',
  '--pod', '--type', '--node-name',
]);

export function validateBinaryArgs(binary: string, args: string[]): string | null {
  for (const arg of args) {
    if (arg.includes('\0') || arg.includes('\n')) {
      return 'Arguments must not contain NUL or newline characters';
    }
  }

  switch (binary) {
    case 'git': {
      for (const arg of args) {
        if (
          arg === '-c' ||
          // Attached form (Batch A6): git parses `-cuser.name=X` exactly
          // like `-c user.name=X`. (Only `-c` takes an attached value
          // among the blocked git flags; `-C` is the unrelated --git-dir
          // flag and is deliberately not matched — the check is
          // case-sensitive.)
          (arg.startsWith('-c') && arg.length > 2) ||
          arg.startsWith('--config') ||
          arg.startsWith('--exec-path') ||
          arg === '-u' ||
          arg.startsWith('--upload-pack') ||
          arg.startsWith('--receive-pack') ||
          arg.startsWith('ext::')
        ) {
          return `git argument "${arg}" can execute arbitrary commands (config/transport injection) and is forbidden`;
        }
      }
      return null;
    }
    case 'ssh':
    case 'scp': {
      const localExecKeys = ['proxycommand', 'localcommand', 'permitlocalcommand', 'pkcs11provider', 'securitykeyprovider'];
      for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        // Attached forms (Batch A6): ssh/scp parse `-F<file>` and
        // `scp -S<program>` exactly like their space-separated forms.
        if (arg === '-F' || (arg.startsWith('-F') && arg.length > 2)) {
          return `${binary} -F (custom config file) is forbidden: the config can contain ProxyCommand`;
        }
        if (binary === 'scp' && (arg === '-S' || (arg.startsWith('-S') && arg.length > 2))) {
          return 'scp -S (custom connection program) is forbidden';
        }
        const optValue = arg === '-o' ? args[i + 1] : arg.startsWith('-o') ? arg.slice(2) : undefined;
        if (optValue) {
          // Space form (Batch A6): `-o 'ProxyCommand id'` carries no '=',
          // so split the key on '=' AND whitespace — the old split on
          // '=' alone read 'proxycommand id' and missed the blocklist.
          const key = optValue.split(/[=\s]+/)[0]?.trim().toLowerCase();
          if (key && localExecKeys.includes(key)) {
            return `${binary} option "${key}" executes a local command/library and is forbidden`;
          }
        }
        // Combined form: a bare token like ProxyCommand=... as an -o value
        // is handled above; also catch it when smuggled as its own token.
        const bareKey = arg.split('=')[0]?.trim().toLowerCase();
        if (arg.includes('=') && bareKey && localExecKeys.includes(bareKey)) {
          return `${binary} option "${bareKey}" executes a local command/library and is forbidden`;
        }
      }
      return null;
    }
    case 'docker': {
      const allowedSubcommands = new Set([
        'build', 'push', 'pull', 'tag', 'save', 'load', 'images', 'image',
        'ps', 'inspect', 'version', 'info', 'login', 'logout', 'rmi', 'history',
      ]);
      const subcommand = firstSubcommand(args, DOCKER_GLOBAL_VALUE_FLAGS);
      if (subcommand && !allowedSubcommands.has(subcommand)) {
        return `docker subcommand "${subcommand}" is forbidden through the task executor (container execution/management is out of scope; allowed: ${[...allowedSubcommands].join(', ')})`;
      }
      return null;
    }
    case 'helm': {
      for (const arg of args) {
        if (arg === '--post-renderer' || arg.startsWith('--post-renderer=')) {
          // Helm 4 post-renderers must be installed plugins (executable
          // paths are rejected by helm itself); either form executes
          // code outside the chart, so the ban covers both.
          return 'helm --post-renderer executes an arbitrary binary/plugin and is forbidden';
        }
      }
      return null;
    }
    case 'kubectl': {
      for (const arg of args) {
        if (arg === '--server' || arg.startsWith('--server=')) {
          return 'kubectl --server is forbidden: it would send cluster credentials to an arbitrary endpoint';
        }
      }
      const subcommand = firstSubcommand(args, KUBECTL_VALUE_FLAGS);
      if (subcommand && ['exec', 'cp', 'port-forward'].includes(subcommand)) {
        return `kubectl ${subcommand} is forbidden through the generic task executor (use the dedicated exec route, which is permission-gated separately)`;
      }
      return null;
    }
    case 'hubble': {
      // Phase 2 (eBPF studio): the only permitted invocation is a
      // read-only `hubble observe` against a Hubble Relay. The policy
      // is a whitelist: anything else — another subcommand, a streaming
      // flag (--follow), a replay (--input-file), a config file
      // (--config), TLS credential flags (--tls-*), or a socket server
      // (--server unix://…) — is rejected. Values are validated
      // because the relay address is operator-controlled input.
      // A bare --help/-h is allowed: it prints help text and nothing else.
      if (args.length > 0 && args.every((a) => a === '--help' || a === '-h')) {
        return null;
      }
      const subcommand = firstSubcommand(args, HUBBLE_VALUE_FLAGS);
      if (subcommand !== 'observe') {
        return `hubble subcommand "${subcommand ?? '(none)'}" is forbidden through the task executor (only "observe" is allowed: a read-only relay query)`;
      }
      const isInt = (v: string, min: number, max: number): boolean => {
        const n = Number(v);
        return Number.isInteger(n) && n >= min && n <= max;
      };
      const isDuration = (v: string): boolean => /^\d+[smhd]$/.test(v);
      const isHostPort = (v: string): boolean =>
        /^[A-Za-z0-9.-]+:\d{1,5}$/.test(v) || /^\[[0-9a-fA-F:]+\]:\d{1,5}$/.test(v);
      const checks: Record<string, (v: string) => string | null> = {
        '--server': (v) => (isHostPort(v) ? null : 'must be host:port (no scheme, no unix:// socket)'),
        '--output': (v) => (v === 'json' || v === 'jsonpb' ? null : 'must be json or jsonpb'),
        '--last': (v) => (isInt(v, 1, 1000) ? null : 'must be an integer from 1 to 1000'),
        '--to-port': (v) => (isInt(v, 1, 65535) ? null : 'must be a port from 1 to 65535'),
        '--from-port': (v) => (isInt(v, 1, 65535) ? null : 'must be a port from 1 to 65535'),
        '--protocol': (v) =>
          ['dns', 'http', 'tcp', 'udp', 'kafka', 'grpc'].includes(v.toLowerCase())
            ? null
            : 'must be dns, http, tcp, udp, kafka or grpc',
        '--verdict': (v) =>
          ['FORWARDED', 'DROPPED', 'ERROR', 'AUDIT', 'REDIRECTED', 'TRACED'].includes(v)
            ? null
            : 'must be FORWARDED, DROPPED, ERROR, AUDIT, REDIRECTED or TRACED',
        '--since': (v) => (isDuration(v) ? null : 'must be a duration like 60s'),
        '--until': (v) => (isDuration(v) ? null : 'must be a duration like 60s'),
        '--request-timeout': (v) => (isDuration(v) ? null : 'must be a duration like 10s'),
      };
      let positionals = 0;
      for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        if (arg === '--') {
          return 'hubble "--" (flag terminator) is forbidden: it would let a later token be read as a positional';
        }
        if (arg.startsWith('-')) {
          const eq = arg.indexOf('=');
          const name = eq >= 0 ? arg.slice(0, eq) : arg;
          const attached = eq >= 0 ? arg.slice(eq + 1) : undefined;
          if (!HUBBLE_VALUE_FLAGS.has(name)) {
            return `hubble flag "${name}" is forbidden (only the small read-only observe flag set is allowed)`;
          }
          const value = attached ?? args[++i];
          if (value === undefined) {
            return `hubble flag "${name}" requires a value`;
          }
          const check = checks[name];
          if (check) {
            const bad = check(value);
            if (bad) return `hubble flag "${name}" ${bad}`;
          } else if (value.startsWith('-')) {
            return `hubble flag "${name}" requires a value`;
          }
          continue;
        }
        positionals++;
        if (positionals > 1) {
          return `hubble positional argument "${arg}" is forbidden (only the "observe" subcommand is allowed)`;
        }
      }
      return null;
    }
    default:
      return null;
  }
}

export interface CommandValidationResult {
  allowed: boolean;
  reason?: string;
  normalizedCommand?: string;
  normalizedArgs?: string[];
}

/**
 * Validates a command and argument list against the orchestrator allowlist.
 * Prevents arbitrary code execution and command injection.
 */
export function validateCommand(
  rawCommand: string,
  rawArgs: string[] = [],
  cwd: string = process.cwd()
): CommandValidationResult {
  if (!rawCommand || typeof rawCommand !== 'string') {
    return { allowed: false, reason: 'Command must be a non-empty string' };
  }

  const trimmedCmd = rawCommand.trim();

  // Direct script execution: e.g. "./up" or "up"
  if (trimmedCmd === './up' || trimmedCmd === 'up') {
    const upPath = path.resolve(cwd, 'up');
    if (!fs.existsSync(upPath)) {
      return { allowed: false, reason: 'Script "./up" does not exist in project root' };
    }
    return {
      allowed: true,
      normalizedCommand: 'bash',
      normalizedArgs: [upPath, ...rawArgs],
    };
  }

  // If command is bash
  if (trimmedCmd === 'bash' || trimmedCmd === '/bin/bash' || trimmedCmd === '/usr/bin/bash') {
    if (rawArgs.length === 0) {
      return { allowed: false, reason: 'Interactive bash or empty arguments are not permitted' };
    }

    // Disallow dangerous shell evaluation flags (-c, -s, -i, etc.)
    for (const arg of rawArgs) {
      if (arg === '-c' || arg === '-s' || arg === '-i' || arg.startsWith('-c') || arg === '--rcfile') {
        return { allowed: false, reason: 'Bash shell evaluation flags (-c, -s, etc.) are strictly forbidden' };
      }
    }

    const scriptTarget = rawArgs[0];
    const resolvedTarget = path.resolve(cwd, scriptTarget);
    const resolvedCwd = path.resolve(cwd);

    // Prevent directory traversal outside cwd
    if (!resolvedTarget.startsWith(resolvedCwd + path.sep) && resolvedTarget !== resolvedCwd) {
      return { allowed: false, reason: 'Script path must remain within the repository root' };
    }

    // Must be a recognized script (up, src/*.sh)
    const rel = path.relative(resolvedCwd, resolvedTarget);
    const isUpScript = rel === 'up';
    const isSrcScript = rel.startsWith('src' + path.sep) && rel.endsWith('.sh');

    if (!isUpScript && !isSrcScript) {
      return {
        allowed: false,
        reason: `Target script "${rel}" is not an authorized project script (allowed: up, src/*.sh)`,
      };
    }

    // Symlink confinement (bug-hunt Batch A7): the lexical checks above
    // only see the spelling of the path. A src/*.sh symlink pointing
    // outside the project would pass them and be executed by bash.
    // Resolve both sides and require the real path to stay under the
    // real project root (and under real src/ for src scripts). A
    // realpath failure (e.g. ENOENT) falls back to the lexical check,
    // since a nonexistent file fails closed at the existsSync gate
    // below and at spawn anyway.
    try {
      const realCwd = fs.realpathSync(resolvedCwd);
      const realTarget = fs.realpathSync(resolvedTarget);
      const underRoot = realTarget === realCwd || realTarget.startsWith(realCwd + path.sep);
      const underSrc = realTarget.startsWith(path.join(realCwd, 'src') + path.sep);
      if (!underRoot || (isSrcScript && !underSrc)) {
        return {
          allowed: false,
          reason: `Target script "${rel}" resolves outside the repository root (symlink escape)`,
        };
      }
    } catch {
      // Fall through to the lexical verdict + existsSync gate below.
    }

    if (!fs.existsSync(resolvedTarget)) {
      return { allowed: false, reason: `Target script "${rel}" does not exist on disk` };
    }

    return {
      allowed: true,
      normalizedCommand: 'bash',
      normalizedArgs: [resolvedTarget, ...rawArgs.slice(1)],
    };
  }

  // Check if binary is in ALLOWED_EXECUTABLES
  const baseBinary = path.basename(trimmedCmd);
  if (!ALLOWED_EXECUTABLES.has(baseBinary)) {
    return {
      allowed: false,
      reason: `Binary "${baseBinary}" is not in the orchestrator allowlist. Allowed binaries: ${Array.from(
        ALLOWED_EXECUTABLES
      ).join(', ')}, or bash with authorized project scripts (up, src/*.sh)`,
    };
  }

  // Ensure no path traversal in binary name
  if (trimmedCmd.includes('/') && !['/usr/bin/', '/usr/local/bin/', '/bin/'].some((p) => trimmedCmd.startsWith(p))) {
    return { allowed: false, reason: 'Custom path binaries outside standard system directories are not permitted' };
  }

  const argRejection = validateBinaryArgs(baseBinary, rawArgs);
  if (argRejection) {
    return { allowed: false, reason: argRejection };
  }

  return {
    allowed: true,
    normalizedCommand: baseBinary,
    normalizedArgs: rawArgs,
  };
}

export interface TaskLogEntry {
  timestamp: string;
  type: 'stdout' | 'stderr' | 'system';
  message: string;
}

export interface TaskRun {
  id: string;
  command: string;
  args: string[];
  cwd: string;
  status: 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted';
  exitCode?: number | null;
  startedAt: string;
  finishedAt?: string;
  logs: TaskLogEntry[];
  emitter: EventEmitter;
  childProcess?: ChildProcess;
  /**
   * Principal that launched the task (bug-hunt Batch A5 task scoping).
   * Null means a system task — watcher/runner/orchestrator-initiated, or
   * launched while authz is disabled — which stays visible to every
   * tasks:read holder. Persisted via TaskRecord.meta (no schema change).
   */
  principalId?: string | null;
}

/**
 * Process and task manager for orchestrator operations.
 *
 * Live tasks are tracked in memory; when a task store is attached
 * (see initTaskPersistence), task *records* write through to SQLite
 * under .vow/ and reads merge memory with persisted history, so a
 * process restart no longer orphans task history (WS5). PTY exec
 * sessions stay in-memory deliberately — they hold live OS resources
 * that cannot survive a restart.
 *
 * NOTE: Tasks and execution states are maintained in-memory within this single Node.js process.
 * Running under multi-instance, clustered, or stateless serverless runtimes will not share task state.
 * For production multi-replica deployments, backing state with Redis, PostgreSQL, or a persistent job queue is required.
 */
/**
 * Options for ProcessManager.runCommand / runCommandAndWait (Q8).
 *
 * `persist` defaults to true: the task record writes through to the
 * SQLite store like every other task. Set it false ONLY for
 * high-frequency background probes — the watcher poll loop's per-cycle
 * git checks — whose records would otherwise flood the store (one
 * record per target per poll, every few seconds, forever). A
 * non-persisted task still exists in memory with its logs and is still
 * pruned by the terminal-task cap; it simply never reaches SQLite.
 */
export interface RunCommandOptions {
  cwd: string;
  // Record<string, string | undefined> (not Record<string, string>):
  // callers pass getWaffleExecutionEnv(), which spreads process.env and
  // therefore carries `string | undefined` values — the same type spawn
  // accepts. NOT NodeJS.ProcessEnv: Next.js augments that type with
  // required members (NODE_ENV), which plain records cannot satisfy.
  env?: Record<string, string | undefined>;
  /** Kill the task (SIGTERM, then SIGKILL after a grace period) after this many ms. */
  timeoutMs?: number;
  /**
   * Principal launching the task (bug-hunt Batch A5 task scoping).
   * Omitted/null means a system task, visible to every tasks:read
   * holder. The web tasks/run route passes the caller; internal
   * orchestrator callers (k3s, copilot, cluster, …) do not yet
   * thread a principal, so their tasks stay system-visible.
   */
  principalId?: string | null;
  /**
   * Write to the child's stdin, then close it (mirrors
   * ExecArgvOptions.input in exec-argv.ts). Used by `kubectl apply
   * -f -` stdin sites, which previously went through execFileAsync.
   */
  input?: string | Buffer;
  /** Persist the task record to the SQLite store (default true). See above. */
  persist?: boolean;
  /** Called for every task log entry (stdout/stderr/system) as it lands. */
  onLog?: (entry: TaskLogEntry) => void;
}

/**
 * Result of ProcessManager.runCommandAndWait: the task's terminal
 * state plus its captured output. `stdout`/`stderr` are the joined
 * stdout/stderr log entries (system lines excluded); `logs` is the
 * full entry list, `taskId` identifies the task record.
 */
export interface CommandWaitResult {
  code: number | null;
  status: TaskRun['status'];
  logs: TaskLogEntry[];
  stdout: string;
  stderr: string;
  taskId: string;
}

/**
 * Throw when an awaited command did not exit 0, carrying the child's
 * stderr in the message (the same shape execFileAsync's ExecArgvError
 * used to give callers, so existing error handling keeps working).
 */
export function assertCommandSuccess(result: CommandWaitResult, label: string): void {
  if (result.code !== 0) {
    const detail = result.stderr.trim();
    throw new Error(
      `${label} failed (exit code ${result.code}${result.status === 'cancelled' ? ', cancelled' : ''})${detail ? `: ${detail}` : ''}`
    );
  }
}

/**
 * Batch E3: resolve a binary the way spawn(..., { shell: false }) does —
 * an executable file on the effective PATH, or an executable at an
 * explicit path. Returns the resolved path, or null when the binary is
 * absent. Used by runCommand to fail closed with a typed "not available
 * in this image" error instead of a bare spawn ENOENT: the image does
 * not ship every allowlisted binary (k3s is deliberately absent — see
 * the Dockerfile), so a missing binary must say so, not just fail to
 * spawn.
 */
function resolveBinaryOnPath(binary: string, envPath: string | undefined): string | null {
  if (binary.includes(path.sep)) {
    try {
      fs.accessSync(binary, fs.constants.X_OK);
      return binary;
    } catch {
      return null;
    }
  }
  const dirs = (envPath ?? '').split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    const candidate = path.join(dir, binary);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // Not in this directory — keep looking.
    }
  }
  return null;
}

export class ProcessManager {
  private tasks: Map<string, TaskRun> = new Map();
  private store: TaskStore | null = null;
  private lastFlush = new Map<string, number>();
  private autoAttachTried = false;
  /** Tasks created with `persist: false` — see RunCommandOptions. */
  private noPersist = new WeakSet<TaskRun>();

  /**
   * Lazy persistence (WS5): on the first task, if the task's cwd is
   * inside a VOW project (a src/default.env at or above it), open the
   * project's store, reconcile, and attach. This makes every entry
   * point (web routes, CLI, scripts) persistent without a boot hook,
   * while non-project cwds (unit tests, scratch dirs) stay in-memory.
   * VOW_TASK_STORE=off disables it; initTaskPersistence attaches
   * explicitly. Never throws.
   */
  private maybeAutoAttach(cwd: string): void {
    if (this.store || this.autoAttachTried) return;
    if (process.env.VOW_TASK_STORE === 'off') {
      this.autoAttachTried = true;
      return;
    }
    try {
      const root = findProjectRoot(cwd);
      if (!fs.existsSync(path.join(root, 'src', 'default.env'))) {
        // Definitive negative: not a project cwd. (Previously the tried
        // flag was also set when the attach THREW, permanently disabling
        // persistence for the process after one transient failure.)
        this.autoAttachTried = true;
        return;
      }
      const store = new TaskStore(taskStorePath(root));
      store.reconcileRunning();
      this.attachStore(store);
    } catch {
      // persistence is best-effort; leave autoAttachTried unset so the
      // next task retries instead of disabling persistence for good.
    }
  }

  /** Attach a persistent store; records write through from here on. */
  public attachStore(store: TaskStore): void {
    this.store = store;
  }

  public get attachedStore(): TaskStore | null {
    return this.store;
  }

  /** Write-through persistence: never throws (a store failure must
   *  not break task execution). Tasks created with `persist: false`
   *  never reach the store. */
  private persist(task: TaskRun): void {
    if (!this.store || this.noPersist.has(task)) return;
    try {
      this.store.upsert(taskToRecord(task));
      this.lastFlush.set(task.id, Date.now());
    } catch {
      // deliberately swallowed — see class doc
    }
  }
  private maxLogsPerTask = 2000;

  public createTask(
    command: string,
    args: string[],
    cwd: string,
    options: { principalId?: string | null; persist?: boolean } = {}
  ): TaskRun {
    this.maybeAutoAttach(cwd);
    const id = `task_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
    const emitter = new EventEmitter();

    const task: TaskRun = {
      id,
      command,
      args,
      cwd,
      status: 'running',
      startedAt: new Date().toISOString(),
      logs: [],
      emitter,
      principalId: options.principalId ?? null,
    };

    if (options.persist === false) {
      this.noPersist.add(task);
    }

    this.tasks.set(id, task);
    this.persist(task);
    this.pruneTasks();
    return task;
  }

  /**
   * Bounds the in-memory task map (bug-sweep fix): it previously grew
   * without limit for the life of the process, retaining every task and
   * its logs forever. Terminal tasks are kept up to a cap, newest first;
   * running tasks are never pruned.
   */
  private pruneTasks(): void {
    const MAX_TERMINAL_TASKS = 200;
    const terminal = [...this.tasks.values()]
      .filter((task) => task.status !== 'running')
      .sort((a, b) => new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime());
    for (const task of terminal.slice(MAX_TERMINAL_TASKS)) {
      this.tasks.delete(task.id);
      this.lastFlush.delete(task.id);
    }
  }

  public getTask(id: string): TaskRun | undefined {
    const live = this.tasks.get(id);
    if (live) return live;
    if (!this.store) return undefined;
    try {
      const record = this.store.get(id);
      return record ? hydrateRecord(record) : undefined;
    } catch {
      return undefined;
    }
  }

  public getAllTasks(): TaskRun[] {
    const merged = new Map<string, TaskRun>();
    if (this.store) {
      try {
        for (const record of this.store.list()) {
          merged.set(record.id, hydrateRecord(record));
        }
      } catch {
        // history unavailable; live tasks still return below
      }
    }
    for (const task of this.tasks.values()) {
      merged.set(task.id, task);
    }
    return Array.from(merged.values()).sort(
      (a, b) => new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime()
    );
  }

  public runCommand(
    command: string,
    args: string[],
    options: RunCommandOptions
  ): TaskRun {
    const validation = validateCommand(command, args, options.cwd);
    if (!validation.allowed) {
      throw new Error(`Command execution rejected by orchestrator allowlist: ${validation.reason}`);
    }

    const effectiveCmd = validation.normalizedCommand || command;
    const effectiveArgs = validation.normalizedArgs || args;

    const task = this.createTask(effectiveCmd, effectiveArgs, options.cwd, {
      principalId: options.principalId ?? null,
      persist: options.persist,
    });

    if (options.onLog) {
      task.emitter.on('log', options.onLog);
    }

    // The spawn uses the real args; the log line (which persists to
    // SQLite and is served via the tasks API) uses redacted ones, so a
    // join token or similar credential never lands in task logs.
    this.appendLog(
      task,
      'system',
      `Executing: ${effectiveCmd} ${redactSensitiveArgs(effectiveArgs).join(' ')}`
    );

    // Batch E3: fail closed with a typed error when the binary is not
    // installed, instead of a bare `spawn <bin> ENOENT` in the task
    // log. The effective PATH is the merged spawn env, so this resolves
    // exactly what spawn would resolve. Validation (allowlist + arg
    // policy) already ran above, so this never widens what may run —
    // it only names why an allowed route cannot run in this image
    // (k3s is the deliberate case: not shipped, see the Dockerfile).
    const effectivePath = { ...process.env, ...options.env }.PATH;
    if (!resolveBinaryOnPath(effectiveCmd, effectivePath)) {
      task.status = 'failed';
      task.finishedAt = new Date().toISOString();
      this.appendLog(
        task,
        'system',
        `Binary "${effectiveCmd}" is not available in this image: it is not installed on PATH, so this route cannot run here (see the Dockerfile base stage for the binaries this image ships).`
      );
      this.persist(task);
      task.emitter.emit('close', null);
      return task;
    }

    try {
      const child = spawn(effectiveCmd, effectiveArgs, {
        cwd: options.cwd,
        env: { ...process.env, ...options.env },
        shell: false,
      });

      task.childProcess = child;
      this.persist(task);

      // Stdin payload (Q8): `kubectl apply -f -` sites write their
      // manifest here, mirroring ExecArgvOptions.input. Swallow stdin
      // errors — a child that exits before reading raises EPIPE, which
      // must not crash the server; the exit code decides the outcome.
      if (options.input !== undefined) {
        child.stdin?.on('error', () => {});
        child.stdin?.end(options.input);
      }

      // Terminal-state handling is finalize-once: whichever of close /
      // error / cancel / timeout lands first owns the status, and 'close'
      // is emitted exactly once. Previously the child's close handler
      // unconditionally overwrote a user cancel back to failed/completed,
      // and the error handler emitted 'error' on an emitter with no
      // listeners — which Node turns into a thrown exception that can
      // crash the server process.
      let finalized = false;
      let timedOut = false;
      let timeoutTimer: NodeJS.Timeout | undefined;
      let killTimer: NodeJS.Timeout | undefined;

      const finalize = (status: TaskRun['status'], code: number | null, logLine: string): void => {
        if (finalized) return;
        finalized = true;
        if (timeoutTimer) clearTimeout(timeoutTimer);
        if (killTimer) clearTimeout(killTimer);
        task.exitCode = code;
        task.finishedAt = new Date().toISOString();
        task.status = status;
        this.appendLog(task, 'system', logLine);
        this.persist(task);
        task.emitter.emit('close', code);
      };
      taskFinalizers.set(task, finalize);

      if (options.timeoutMs && options.timeoutMs > 0) {
        timeoutTimer = setTimeout(() => {
          timedOut = true;
          this.appendLog(task, 'system', `Task timed out after ${options.timeoutMs}ms; terminating`);
          try {
            child.kill('SIGTERM');
          } catch {
            // already gone
          }
          killTimer = setTimeout(() => {
            if (child.exitCode === null && child.signalCode === null) {
              try {
                child.kill('SIGKILL');
              } catch {
                // already gone
              }
            }
          }, 5000);
          killTimer.unref?.();
        }, options.timeoutMs);
        timeoutTimer.unref?.();
      }

      child.stdout.on('data', (data: Buffer) => {
        const text = data.toString('utf-8');
        this.appendLog(task, 'stdout', text);
      });

      child.stderr.on('data', (data: Buffer) => {
        const text = data.toString('utf-8');
        this.appendLog(task, 'stderr', text);
      });

      child.on('close', (code: number | null) => {
        if (task.status === 'cancelled') {
          // Cancel already finalized the record; just note the real exit.
          this.appendLog(task, 'system', `Process exited with code ${code} after cancellation`);
          this.persist(task);
          return;
        }
        finalize(
          timedOut ? 'failed' : code === 0 ? 'completed' : 'failed',
          code,
          timedOut
            ? `Process terminated after timeout (code ${code})`
            : `Process exited with code ${code} (${code === 0 ? 'completed' : 'failed'})`
        );
      });

      child.on('error', (err: Error) => {
        if (task.status === 'cancelled') return;
        if (task.emitter.listenerCount('error') > 0) {
          task.emitter.emit('error', err);
        }
        finalize('failed', null, `Process error: ${err.message}`);
      });
    } catch (err) {
      // Spawn threw synchronously: the caller has not had a chance to
      // attach any listener yet, so emitting 'error' here would throw.
      // Record the failure on the task instead (status is the contract).
      task.status = 'failed';
      task.finishedAt = new Date().toISOString();
      this.appendLog(task, 'system', `Failed to spawn: ${err instanceof Error ? err.message : String(err)}`);
      this.persist(task);
      task.emitter.emit('close', null);
    }

    return task;
  }

  /**
   * Q8 await helper: run a validated command through the task
   * executor and resolve when the task closes, with its terminal
   * state and captured output. Unlike execFileAsync this RESOLVES on
   * a non-zero exit (callers check `code` / assertCommandSuccess) —
   * a spawn that fails synchronously (ENOENT, validation) resolves
   * with `code: null, status: 'failed'`, because runCommand records
   * the failure on the task and emits 'close' before returning.
   * A validation rejection is thrown synchronously by runCommand and
   * therefore rejects this promise.
   */
  public async runCommandAndWait(
    command: string,
    args: string[],
    options: RunCommandOptions
  ): Promise<CommandWaitResult> {
    const task = this.runCommand(command, args, options);
    return this.waitForTask(task);
  }

  /**
   * Resolve with the terminal result of a TaskRun launched elsewhere
   * (e.g. `ArgoManager.syncApp`), using the same close-wait as
   * `runCommandAndWait`. Resolves — never rejects — on a non-zero exit;
   * callers check `code` / `assertCommandSuccess`.
   */
  public async waitForTask(task: TaskRun): Promise<CommandWaitResult> {
    if (task.status !== 'running') {
      // Already finalized (synchronous spawn failure): 'close' was
      // emitted before runCommand returned, so no listener would fire.
      return this.waitResult(task);
    }
    const code = await new Promise<number | null>((resolve) => {
      task.emitter.once('close', (c: number | null) => resolve(c));
    });
    return this.waitResult(task, code);
  }

  private waitResult(task: TaskRun, code?: number | null): CommandWaitResult {
    const stdout = task.logs
      .filter((l) => l.type === 'stdout')
      .map((l) => l.message)
      .join('');
    const stderr = task.logs
      .filter((l) => l.type === 'stderr')
      .map((l) => l.message)
      .join('');
    return {
      code: code ?? task.exitCode ?? null,
      status: task.status,
      logs: [...task.logs],
      stdout,
      stderr,
      taskId: task.id,
    };
  }

  public cancelTask(id: string): boolean {
    const task = this.tasks.get(id);
    if (!task || task.status !== 'running' || !task.childProcess) {
      return false;
    }

    try {
      const child = task.childProcess;
      child.kill('SIGTERM');
      // Escalate: a child that ignores SIGTERM used to run forever while
      // its record claimed a finished state.
      const killTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          try {
            child.kill('SIGKILL');
          } catch {
            // already gone
          }
        }
      }, 5000);
      killTimer.unref?.();

      const finalize = taskFinalizers.get(task);
      if (finalize) {
        finalize('cancelled', -1, 'Process terminated by user');
      } else {
        task.status = 'cancelled';
        task.finishedAt = new Date().toISOString();
        this.appendLog(task, 'system', 'Process terminated by user');
        this.persist(task);
        task.emitter.emit('close', -1);
      }
      return true;
    } catch {
      return false;
    }
  }

  private appendLog(task: TaskRun, type: 'stdout' | 'stderr' | 'system', message: string): void {
    // Captured output is scrubbed at capture time (S1-H1), not only at
    // persistence: the in-memory log is what /api/tasks/stream serves,
    // and a script printing a join token must not reach any viewer.
    const entry: TaskLogEntry = {
      timestamp: new Date().toISOString(),
      type,
      message: type === 'system' ? message : redactText(message),
    };

    task.logs.push(entry);
    if (task.logs.length > this.maxLogsPerTask) {
      task.logs.shift();
    }

    // Write-through flush point, throttled: log streams can be hot,
    // and the transition flushes (start/close/cancel) carry the
    // state that matters most.
    if (this.store && Date.now() - (this.lastFlush.get(task.id) ?? 0) > 250) {
      this.persist(task);
    }

    task.emitter.emit('log', entry);
  }
}

/** Rebuild a TaskRun view from its persisted record (history). */
function hydrateRecord(record: TaskRecord): TaskRun {
  const meta = record.meta as {
    command?: string;
    args?: string[];
    cwd?: string;
    principalId?: string | null;
  };
  return {
    id: record.id,
    command: meta.command ?? record.label,
    args: meta.args ?? [],
    cwd: meta.cwd ?? '',
    status: record.status,
    exitCode: record.exitCode,
    startedAt: record.startedAt,
    finishedAt: record.endedAt ?? undefined,
    logs: record.logTail,
    emitter: new EventEmitter(),
    principalId: meta.principalId ?? null,
  };
}

/**
 * Per-task finalize callbacks registered by runCommand, keyed by the task
 * object. Lets cancelTask finalize through the same finalize-once path as
 * the child's own close/error handlers (so cancel state can't be
 * overwritten by the later close event, and 'close' emits exactly once).
 */
const taskFinalizers = new WeakMap<
  TaskRun,
  (status: TaskRun['status'], code: number | null, logLine: string) => void
>();

export const processManager = new ProcessManager();

let persistenceInitialized = false;

/**
 * Attach SQLite task persistence for a project (WS5): opens
 * <projectRoot>/.vow/state.db, reconciles tasks a previous process
 * left marked running, and attaches the store to the shared
 * processManager. Idempotent; returns the store, or null when
 * persistence is unavailable — it never throws, because task
 * execution must not depend on the history store.
 */
export function initTaskPersistence(projectRoot: string): TaskStore | null {
  if (persistenceInitialized) return processManager.attachedStore;
  persistenceInitialized = true;
  try {
    const store = new TaskStore(taskStorePath(projectRoot));
    store.reconcileRunning();
    processManager.attachStore(store);
    return store;
  } catch {
    return null;
  }
}
