import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { randomBytes } from 'node:crypto';

/** Sessions are killed after this long without input or output. */
const SESSION_IDLE_TIMEOUT_MS = 30 * 60 * 1000;

export interface ExecSessionOptions {
  namespace: string;
  podName: string;
  containerName?: string;
  command?: string[];
  cols?: number;
  rows?: number;
  /**
   * Principal that created the session (M3). Input/close/stream access is
   * bound to this principal by the API route; `null` means the session was
   * created with authz disabled / no resolved principal, and only a caller
   * that likewise resolves to no principal may use it.
   */
  ownerPrincipalId?: string | null;
}

/** DNS-1123 label (namespace, container name): max 63 chars. */
const K8S_LABEL_RE = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;
/** DNS-1123 subdomain (pod name): labels joined by dots, max 253 chars. */
const K8S_SUBDOMAIN_RE = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$/;

/**
 * Validates exec target/command shape before anything reaches
 * `spawn('kubectl', …)` (M3). Names must be strings matching the k8s
 * naming rules, which also rejects flag-like values (leading `-`) that
 * could otherwise be parsed as kubectl options in the positional slot.
 * Returns an error message, or null when valid. The API route runs the
 * same checks to answer 400; this is the backstop for other callers.
 */
export function validateExecSessionOptions(options: ExecSessionOptions): string | null {
  const { namespace, podName, containerName, command } = options;
  if (typeof namespace !== 'string' || namespace.length > 63 || !K8S_LABEL_RE.test(namespace)) {
    return 'namespace must be a valid Kubernetes namespace name';
  }
  if (typeof podName !== 'string' || podName.length > 253 || !K8S_SUBDOMAIN_RE.test(podName)) {
    return 'podName must be a valid Kubernetes pod name';
  }
  if (
    containerName !== undefined &&
    (typeof containerName !== 'string' ||
      containerName.length > 63 ||
      !K8S_LABEL_RE.test(containerName))
  ) {
    return 'containerName must be a valid Kubernetes container name';
  }
  if (command !== undefined) {
    if (
      !Array.isArray(command) ||
      command.length === 0 ||
      command.length > 128 ||
      command.some((part) => typeof part !== 'string' || part.length === 0)
    ) {
      return 'command must be a non-empty array of strings';
    }
  }
  return null;
}

export class ContainerExecSession extends EventEmitter {
  public id: string;
  /** Creating principal (M3); see ExecSessionOptions.ownerPrincipalId. */
  public readonly ownerPrincipalId: string | null;
  private process?: ChildProcess;
  private isAlive = false;
  private closeEmitted = false;
  private lastActivity = Date.now();
  private idleTimer?: NodeJS.Timeout;

  constructor(public options: ExecSessionOptions) {
    super();
    this.ownerPrincipalId = options.ownerPrincipalId ?? null;
    // Was 8 chars of Math.random: collisions silently overwrote a live
    // session in the manager map, and ids were guessable by any other
    // k8s:exec holder.
    this.id = randomBytes(12).toString('hex');
  }

  private emitCloseOnce(code: number): void {
    if (this.closeEmitted) return;
    this.closeEmitted = true;
    if (this.idleTimer) clearInterval(this.idleTimer);
    this.emit('close', code);
  }

  private touch(): void {
    this.lastActivity = Date.now();
  }

  public start(): void {
    const args: string[] = ['exec', '-i'];
    if (this.options.namespace) {
      args.push('-n', this.options.namespace);
    }
    if (this.options.containerName) {
      args.push('-c', this.options.containerName);
    }
    args.push(this.options.podName);
    args.push('--');

    const cmd = this.options.command && this.options.command.length > 0
      ? this.options.command
      : ['/bin/sh', '-c', 'command -v bash >/dev/null 2>&1 && exec bash || exec sh'];

    args.push(...cmd);

    this.process = spawn('kubectl', args, {
      env: {
        ...process.env,
        TERM: 'xterm-256color',
        COLUMNS: String(this.options.cols || 80),
        LINES: String(this.options.rows || 24),
      },
    });

    this.isAlive = true;
    this.touch();
    this.idleTimer = setInterval(() => {
      if (this.isAlive && Date.now() - this.lastActivity > SESSION_IDLE_TIMEOUT_MS) {
        this.kill();
      }
    }, 60_000);
    this.idleTimer.unref?.();

    // Writing to a dead kubectl raises EPIPE on stdin; without a handler
    // that is an uncaught exception.
    this.process.stdin?.on('error', () => {});

    this.process.stdout?.on('data', (chunk: Buffer) => {
      this.touch();
      this.emit('data', chunk.toString('utf-8'));
    });

    this.process.stderr?.on('data', (chunk: Buffer) => {
      this.touch();
      this.emit('data', chunk.toString('utf-8'));
    });

    this.process.on('close', (code) => {
      this.isAlive = false;
      this.emitCloseOnce(code ?? 0);
    });

    this.process.on('error', (err) => {
      this.isAlive = false;
      // Same unlistened-'error' hazard as the task executor: re-emit
      // only when someone is listening, and always surface a close so
      // the manager does not leak the session in its map.
      if (this.listenerCount('error') > 0) {
        this.emit('error', err);
      }
      this.emitCloseOnce(1);
    });
  }

  public write(data: string): void {
    if (this.process && this.isAlive && this.process.stdin?.writable) {
      this.touch();
      this.process.stdin.write(data);
    }
  }

  public kill(): void {
    if (this.process && this.isAlive) {
      this.isAlive = false;
      this.process.kill('SIGTERM');
    }
  }

  public get running(): boolean {
    return this.isAlive;
  }
}

class ExecSessionManager {
  private sessions = new Map<string, ContainerExecSession>();

  public createSession(options: ExecSessionOptions): ContainerExecSession {
    const invalid = validateExecSessionOptions(options);
    if (invalid) throw new Error(invalid);
    const session = new ContainerExecSession(options);
    this.sessions.set(session.id, session);

    session.on('close', () => {
      this.sessions.delete(session.id);
    });

    session.start();
    return session;
  }

  public getSession(id: string): ContainerExecSession | undefined {
    return this.sessions.get(id);
  }

  public closeSession(id: string): void {
    const session = this.sessions.get(id);
    if (session) {
      session.kill();
      this.sessions.delete(id);
    }
  }
}

export const execSessionManager = new ExecSessionManager();
