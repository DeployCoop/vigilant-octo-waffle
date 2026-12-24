/**
 * Shell-free subprocess execution (bug-sweep fix, 2026-10-14).
 *
 * The codebase historically ran commands as interpolated strings through
 * `promisify(exec)` — i.e. `/bin/sh -c` — with `JSON.stringify` misused as
 * shell quoting. JSON double quotes do not stop `$(…)`, backticks or `$VAR`
 * expansion, and arguments without spaces went in completely raw, so any
 * caller-controlled value (a namespace, release name, image tag, webhook
 * app name) could break out into arbitrary shell execution.
 *
 * Everything in this module executes an argv array with `shell: false`:
 * arguments are passed to the binary verbatim and can never be re-parsed
 * by a shell. Use it instead of string commands wherever values are not
 * compile-time constants.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { redactSensitiveArgs, scrubUrlCredentials } from './redact.js';
import { spawnableCommand, validateCommand, type ValidateExemption } from './validate.js';

export { scrubUrlCredentials } from './redact.js';

function redactLabelArgs(args: string[]): string[] {
  return redactSensitiveArgs(args).map(scrubUrlCredentials);
}

export interface ExecArgvOptions {
  cwd?: string;
  /** Confinement root for cwd; accepted for parity with
   * RunCommandOptions (the guard itself lives in ProcessManager). */
  cwdRoot?: string;
  env?: NodeJS.ProcessEnv;
  /** Written to the child's stdin, which is then closed. */
  input?: string | Buffer;
  /** Max bytes captured per stream before the child is killed (default 10 MiB). */
  maxBuffer?: number;
  /** Kill the child after this many ms and reject. */
  timeoutMs?: number;
  /**
   * Buffer stdout and enforce maxBuffer on it (default true). Set false
   * for a streaming producer in a pipe, whose stdout is not captured.
   */
  captureStdout?: boolean;
  /**
   * Named exemption for an otherwise-banned internal shape
   * (kubectl exec data/chaos, docker commit, config use-context).
   * The reason travels with the call site; see validate.ts.
   */
  exemption?: ValidateExemption;
}

export interface ExecArgvResult {
  stdout: string;
  stderr: string;
  code: number | null;
}

export class ExecArgvError extends Error {
  stdout: string;
  stderr: string;
  code: number | null;
  constructor(message: string, result: ExecArgvResult) {
    super(message);
    this.name = 'ExecArgvError';
    this.stdout = result.stdout;
    this.stderr = result.stderr;
    this.code = result.code;
  }
}

const DEFAULT_MAX_BUFFER = 10 * 1024 * 1024;

/** Children currently running through this module (for cooperative abort). */
const activeChildren = new Set<ChildProcess>();

/** Kills every child started through this module. Used by pipeline abort. */
export function killActiveChildren(signal: NodeJS.Signals = 'SIGKILL'): void {
  for (const child of activeChildren) {
    try {
      child.kill(signal);
    } catch {
      // already gone
    }
  }
}

function collect(
  child: ChildProcess,
  cmdLabel: string,
  opts: ExecArgvOptions
): Promise<ExecArgvResult> {
  const maxBuffer = opts.maxBuffer ?? DEFAULT_MAX_BUFFER;
  return new Promise((resolve, reject) => {
    activeChildren.add(child);
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    let timedOut = false;

    const timer =
      opts.timeoutMs && opts.timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            try {
              child.kill('SIGKILL');
            } catch {
              // already gone
            }
          }, opts.timeoutMs)
        : null;

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      activeChildren.delete(child);
      fn();
    };

    child.stdout?.on('data', (d: Buffer) => {
      if (opts.captureStdout === false) return;
      stdoutBytes += d.length;
      if (stdoutBytes > maxBuffer) {
        finish(() =>
          reject(
            new ExecArgvError(`Command exceeded maxBuffer (${maxBuffer} bytes): ${cmdLabel}`, {
              stdout: Buffer.concat(stdoutChunks).toString('utf-8'),
              stderr: Buffer.concat(stderrChunks).toString('utf-8'),
              code: null,
            })
          )
        );
        try {
          child.kill('SIGKILL');
        } catch {
          // already gone
        }
        return;
      }
      stdoutChunks.push(d);
    });
    child.stderr?.on('data', (d: Buffer) => {
      stderrBytes += d.length;
      if (stderrBytes <= maxBuffer) stderrChunks.push(d);
    });
    // A child that exits early must not crash us with EPIPE on its stdin.
    child.stdin?.on('error', () => {});
    child.on('error', (err) => {
      finish(() =>
        reject(
          new ExecArgvError(`Failed to spawn ${cmdLabel}: ${err.message}`, {
            stdout: '',
            stderr: '',
            code: null,
          })
        )
      );
    });
    child.on('close', (code) => {
      const result: ExecArgvResult = {
        stdout: Buffer.concat(stdoutChunks).toString('utf-8'),
        stderr: Buffer.concat(stderrChunks).toString('utf-8'),
        code,
      };
      finish(() => {
        if (timedOut) {
          reject(
            new ExecArgvError(`Command timed out after ${opts.timeoutMs}ms: ${cmdLabel}`, result)
          );
        } else if (code === 0) {
          resolve(result);
        } else {
          reject(
            new ExecArgvError(
              `Command failed: ${cmdLabel}${result.stderr ? `\n${result.stderr.trim()}` : ''}`,
              result
            )
          );
        }
      });
    });

    if (opts.input !== undefined) {
      child.stdin?.end(opts.input);
    }
  });
}

/**
 * Runs `file` with an argv array, no shell. Resolves on exit code 0 and
 * rejects with ExecArgvError (carrying stdout/stderr/code) otherwise —
 * mirroring `promisify(exec)` semantics so call sites can migrate directly.
 */
export function execFileAsync(
  file: string,
  args: string[],
  opts: ExecArgvOptions = {}
): Promise<ExecArgvResult> {
  // Batch A choke point: every execFileAsync call validates under
  // the internal policy (denylist + identity/endpoint bans). This
  // path used to bypass validateCommand entirely (68 call sites).
  const validation = validateCommand(file, args, opts.cwd ?? process.cwd(), 'internal', opts.exemption);
  // Spawn exactly what the validator normalized: the command name is
  // drawn from the constant spawnable table by lookup, and the argv
  // is the validator's normalized argv. There is deliberately no
  // fallback to the caller's raw file/args — a validation result
  // without a spawnable normalization fails closed (CodeQL
  // js/command-line-injection family #292/#313/#320 tracked the raw
  // fallback into this spawn).
  const command = spawnableCommand(validation.normalizedCommand);
  if (
    !validation.allowed ||
    command === undefined ||
    validation.normalizedArgs === undefined ||
    validation.normalizedCwd === undefined
  ) {
    return Promise.reject(
      new ExecArgvError(
        `Command execution rejected by orchestrator allowlist: ${validation.reason ?? 'no spawnable normalization'}`,
        { stdout: '', stderr: '', code: null }
      )
    );
  }
  const child = spawn(command, validation.normalizedArgs, {
    cwd: validation.normalizedCwd,
    env: opts.env,
    shell: false,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  return collect(child, `${file} ${redactLabelArgs(args).join(' ')}`, opts);
}

/**
 * Streams `producer`'s stdout into `consumer`'s stdin (`a | b`) without a
 * shell and without buffering the stream in memory. Resolves when the
 * consumer exits 0; rejects if either side fails.
 */
export function pipeExecs(
  producer: { file: string; args: string[] },
  consumer: { file: string; args: string[] },
  opts: ExecArgvOptions & {
    /** Named exemptions per pipe side (sudo/ssh k3s ctr consumers). */
    producerExemption?: ValidateExemption;
    consumerExemption?: ValidateExemption;
  } = {}
): Promise<ExecArgvResult> {
  // Validate both sides, then spawn exactly the normalized shapes
  // (command from the constant spawnable table, normalized argv) —
  // never the caller's raw file/args. Same choke point as
  // execFileAsync; this path used to validate and then spawn raw.
  const sides: { command: string; args: string[]; cwd: string }[] = [];
  for (const [side, exemption] of [
    [producer, opts.producerExemption],
    [consumer, opts.consumerExemption],
  ] as const) {
    const validation = validateCommand(
      side.file,
      side.args,
      opts.cwd ?? process.cwd(),
      'internal',
      exemption
    );
    const command = spawnableCommand(validation.normalizedCommand);
    if (
      !validation.allowed ||
      command === undefined ||
      validation.normalizedArgs === undefined ||
      validation.normalizedCwd === undefined
    ) {
      return Promise.reject(
        new ExecArgvError(
          `Command execution rejected by orchestrator allowlist: ${validation.reason ?? 'no spawnable normalization'}`,
          { stdout: '', stderr: '', code: null }
        )
      );
    }
    sides.push({ command, args: validation.normalizedArgs, cwd: validation.normalizedCwd });
  }
  const label = `${producer.file} ${redactLabelArgs(producer.args).join(' ')} | ${consumer.file} ${redactLabelArgs(consumer.args).join(' ')}`;
  const [producerSide, consumerSide] = sides;
  if (!producerSide || !consumerSide) {
    return Promise.reject(
      new ExecArgvError('Command execution rejected by orchestrator allowlist: missing pipe side', {
        stdout: '',
        stderr: '',
        code: null,
      })
    );
  }
  const a = spawn(producerSide.command, producerSide.args, {
    cwd: producerSide.cwd,
    env: opts.env,
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const b = spawn(consumerSide.command, consumerSide.args, {
    cwd: consumerSide.cwd,
    env: opts.env,
    shell: false,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  activeChildren.add(a);
  activeChildren.add(b);
  a.stdout?.pipe(b.stdin!);
  // If the consumer dies early the producer's writes raise EPIPE on its
  // stdout socket via the pipe; swallow stream errors — exit codes decide.
  a.stdout?.on('error', () => {});
  b.stdin?.on('error', () => {});

  const aDone = collect(a, label, { ...opts, captureStdout: false }).catch((e) => e);
  const bDone = collect(b, label, opts);
  return Promise.all([aDone, bDone]).then(([aRes, bRes]) => {
    activeChildren.delete(a);
    activeChildren.delete(b);
    if (aRes instanceof Error) throw aRes;
    return bRes;
  });
}

/** True when `name` resolves to an executable on PATH (no shell needed). */
export async function commandExists(name: string): Promise<boolean> {
  const { accessSync, constants } = await import('node:fs');
  const path = await import('node:path');
  if (name.includes('/')) {
    try {
      accessSync(name, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  }
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!dir) continue;
    try {
      accessSync(path.join(dir, name), constants.X_OK);
      return true;
    } catch {
      // keep searching
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// Input validators for values that end up as Kubernetes object references.
// argv execution already prevents shell breakout; these additionally reject
// values that are not legal object names, so a bad value fails fast with a
// clear error instead of being reinterpreted by kubectl/helm flag parsing
// (e.g. a leading `-` turning a "name" into flags).
// ---------------------------------------------------------------------------

/** RFC 1123 label (namespace names, pod names are the DNS-subdomain superset below). */
export function isK8sLabel(value: string): boolean {
  return /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/.test(value) && value.length <= 63;
}

/** RFC 1123 subdomain (application names, release names, cluster
 * names, node names, pod names): dot-separated labels, each label
 * alphanumeric at both ends. Dotted hostnames (node1.example.com,
 * ip-10-0-0-1.ec2.internal) are legal here; 'a..b' / 'a-.b' are not. */
export function isK8sObjectName(value: string): boolean {
  return (
    /^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$/.test(value) &&
    value.length <= 253
  );
}

export function assertK8sObjectName(value: string, what: string): string {
  if (!isK8sObjectName(value)) {
    throw new Error(`Invalid ${what}: ${JSON.stringify(value)} (expected an RFC 1123 name)`);
  }
  return value;
}

export function assertK8sLabel(value: string, what: string): string {
  if (!isK8sLabel(value)) {
    throw new Error(`Invalid ${what}: ${JSON.stringify(value)} (expected an RFC 1123 label)`);
  }
  return value;
}

/**
 * Minimal guard for caller-supplied values that reach a script or CLI as a
 * flag value or bare positional (Batch F4 dash-led vacuous success): host
 * names, file paths, runbook/snapshot names and the like have no shape
 * rule of their own, but a value that is empty or starts with `-` would
 * be re-read as a flag by the downstream parser (`--help` exits 0 and
 * the task is marked `completed`). Trims and returns the value so call
 * sites can use it directly in place of `.trim()`.
 */
export function assertNotFlag(value: string, what: string): string {
  const trimmed = value.trim();
  if (!trimmed || trimmed.startsWith('-')) {
    throw new Error(
      `Invalid ${what}: ${JSON.stringify(value)} (must not be empty or start with '-')`
    );
  }
  return trimmed;
}

/** Dotted-quad IPv4 literal with in-range octets. */
export function isIpv4Literal(value: string): boolean {
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(value);
  return v4 !== null && v4.slice(1).every((octet) => Number(octet) <= 255);
}

/** IP address literal (dotted-quad IPv4 with in-range octets, or an IPv6 form). */
export function isIpAddressLiteral(value: string): boolean {
  if (isIpv4Literal(value)) return true;
  return /^[0-9a-fA-F:]+$/.test(value) && value.includes(':') && value.length <= 45;
}

/** Docker image reference (`name[:tag][@digest]`, optionally registry-prefixed). */
export function isImageRef(value: string): boolean {
  return /^[a-z0-9][a-z0-9._/:@-]*$/i.test(value) && !value.startsWith('-') && value.length <= 255;
}

export function assertImageRef(value: string, what = 'image reference'): string {
  if (!isImageRef(value)) {
    throw new Error(`Invalid ${what}: ${JSON.stringify(value)}`);
  }
  return value;
}
