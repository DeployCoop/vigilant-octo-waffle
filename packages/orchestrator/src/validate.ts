/**
 * Command validation with two policies (bug-hunt Batch A).
 *
 * - `generic`: caller-supplied commands (POST /api/tasks/run). A
 *   read-only diagnostics allowlist: kubectl get/describe/logs/top
 *   (never secrets), helm list/status/history/get (never values),
 *   docker images/ps/inspect, git status/log/diff, and similarly
 *   read-only shapes for the other allowlisted binaries. Mutating,
 *   exec-ing, and endpoint/identity-redirecting shapes are rejected.
 * - `internal`: orchestrator code paths (ProcessManager default,
 *   execFileAsync, pipeExecs). A denylist: mutating subcommands are
 *   allowed, but identity/endpoint flags, code-execution flags, and
 *   exec-class subcommands are banned unless the call site carries a
 *   named exemption (see ValidateExemption) stating why that exact
 *   shape is intentional there.
 *
 * Both policies ban the identity/endpoint flag family outright:
 * kubectl -s/--server/--as family/--token/--kubeconfig/--context/
 * --proxy-url/--insecure-skip-tls-verify..., helm --kube-* family, and
 * docker --host/--context/--config/--tls family. No internal caller uses
 * them (verified by search); cluster access always goes through the
 * operator's configured kubeconfig/docker context.
 */
import * as path from 'node:path';
import * as fs from 'node:fs';

export type CommandPolicy = 'generic' | 'internal';

/**
 * Named, reason-carrying exemptions for internal shapes that the
 * denylist otherwise bans. Each is granted at exactly the call site
 * that needs it — never re-routed, never inferred from argv alone.
 */
export type ValidateExemption =
  /** data.ts: kubectl exec into a postgres pod to run psql (data:query). */
  | 'kubectl-exec-data'
  /** chaos.ts: kubectl exec CPU burner into a pod (chaos experiment). */
  | 'kubectl-exec-chaos'
  /** backup.ts: docker commit a container into a backup image. */
  | 'docker-commit'
  /** k8s.ts fleet switch: kubectl config use-context. */
  | 'kubectl-config-use-context'
  /** waffle/images.ts pipe consumer: sudo k3s ctr images import. */
  | 'pipe-sudo-k3s-ctr'
  /** waffle/images.ts pipe consumer: ssh <peer> sudo k3s ctr import. */
  | 'pipe-ssh-k3s-ctr';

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
 * The only command names a spawn site may execute, as a constant
 * table: the value handed to spawn() is drawn from this table by
 * lookup on the validator's normalized command, never the caller's
 * string itself. Covers ALLOWED_EXECUTABLES plus the two internal
 * shapes validateCommand normalizes to ('bash' for authorized
 * project scripts, 'sudo' for the named pipe exemption). A
 * normalized command missing from the table fails closed at the
 * spawn site instead of falling back to the raw caller input.
 */
const SPAWNABLE_COMMANDS: Readonly<Record<string, string>> = {
  kubectl: 'kubectl',
  helm: 'helm',
  kind: 'kind',
  k3d: 'k3d',
  k3s: 'k3s',
  argocd: 'argocd',
  flux: 'flux',
  velero: 'velero',
  docker: 'docker',
  mkcert: 'mkcert',
  echo: 'echo',
  ssh: 'ssh',
  scp: 'scp',
  git: 'git',
  hubble: 'hubble',
  bash: 'bash',
  sudo: 'sudo',
};

/** Constant-table lookup for a validator-normalized command name. */
export function spawnableCommand(normalized: string | undefined): string | undefined {
  return normalized === undefined ? undefined : SPAWNABLE_COMMANDS[normalized];
}

/**
 * Flag-aware subcommand extraction. A value-taking flag's separate
 * value is also a non-dash token — `kubectl -n foo exec …` must not
 * read `foo` as the subcommand and miss the `exec` ban. Walk the
 * args, skipping values of known value-taking flags in `--flag value`
 * and `--flag=value` forms; `--` terminates flags.
 */
export function firstSubcommand(
  args: string[],
  valueFlags: ReadonlySet<string>
): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined) continue;
    if (arg === '--') return args[i + 1];
    if (valueFlags.has(arg)) {
      i++;
      continue;
    }
    if (arg.startsWith('-')) continue;
    return arg;
  }
  return undefined;
}

/** Positional tokens after the subcommand (flag values skipped). */
function positionalsAfterSubcommand(
  args: string[],
  valueFlags: ReadonlySet<string>
): string[] {
  const out: string[] = [];
  let seenSubcommand = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined) continue;
    if (arg === '--') {
      if (!seenSubcommand && args[i + 1]) {
        seenSubcommand = true;
        i++;
      }
      continue;
    }
    if (valueFlags.has(arg)) {
      i++;
      continue;
    }
    if (arg.startsWith('-')) continue;
    if (!seenSubcommand) {
      seenSubcommand = true;
      continue;
    }
    out.push(arg);
  }
  return out;
}

/**
 * kubectl global flags that take a separate value (complete table
 * from `kubectl options`, plus newer-kubectl flags: --proxy-url,
 * --as-user-extra, --kuberc, --log-*). Subcommand masking through
 * any of these must fail: the value is skipped, the real subcommand
 * is judged.
 */
export const KUBECTL_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-n', '--namespace',
  '-s', '--server',
  '--kubeconfig', '--kuberc',
  '--context', '--cluster', '--user', '--username', '--password',
  '--client-certificate', '--client-key', '--certificate-authority',
  '--tls-server-name', '--token', '--proxy-url',
  '--as', '--as-group', '--as-uid', '--as-user-extra',
  '-o', '--output',
  '--selector', '-l', '--field-selector', '--sort-by',
  '--cache-dir', '--request-timeout',
  '--profile', '--profile-output',
  '-v', '--v', '--vmodule',
  '--log-flush-frequency', '--log-dir', '--log-file', '--log-file-max-size',
  '--log-json-info-buffer-size', '--log-json-split-stream',
  '--logtostderr', '--alsologtostderr', '--stderrthreshold',
  '-f', '--filename', '-k', '--kustomize',
  '--template', '--sort-by',
]);

/** kubectl identity/endpoint flags: banned under both policies. */
const KUBECTL_IDENTITY_FLAGS: ReadonlySet<string> = new Set([
  '-s', '--server',
  '--as', '--as-group', '--as-uid', '--as-user-extra',
  '--token', '--kubeconfig', '--kuberc', '--context', '--cluster',
  '--user', '--username', '--password',
  '--client-certificate', '--client-key', '--certificate-authority',
  '--tls-server-name', '--proxy-url', '--insecure-skip-tls-verify',
]);

/** helm global flags that take a separate value (`helm --help`). */
export const HELM_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-n', '--namespace',
  '--kube-apiserver', '--kube-as-group', '--kube-as-user',
  '--kube-ca-file', '--kube-context', '--kube-tls-server-name',
  '--kube-token', '--kubeconfig',
  '--burst-limit', '--qps',
  '--registry-config', '--repository-cache', '--repository-config',
  '--set', '--set-string', '--set-file', '--set-json',
  '-f', '--values', '--version', '--repo', '--username', '--password',
  '--ca-file', '--cert-file', '--key-file', '--timeout', '--output', '-o',
]);

/** Docker global flags that take a separate value (see `docker --help`). */
export const DOCKER_GLOBAL_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '--config', '--host', '-H', '--context', '-c', '--log-level', '-l',
  '--tlskey', '--tlscert', '--tlscacert',
]);

/** hubble observe flags that take a separate value. */
const HUBBLE_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '--server', '--output', '--last', '--namespace', '--protocol', '--verdict',
  '--since', '--until', '--request-timeout', '--to-port', '--from-port',
  '--from-pod', '--to-pod', '--from-namespace', '--to-namespace',
  '--from-ip', '--to-ip', '--http-method', '--http-status', '--label',
  '--pod', '--type', '--node-name',
]);

/** Flag name of a token (`--flag=value` -> `--flag`, else the token). */
function flagName(arg: string): string {
  const eq = arg.indexOf('=');
  return eq > 0 && arg.startsWith('-') ? arg.slice(0, eq) : arg;
}

function identityFlagRejection(
  binary: string,
  args: string[]
): string | null {
  for (const arg of args) {
    const name = flagName(arg);
    if (binary === 'kubectl' && KUBECTL_IDENTITY_FLAGS.has(name)) {
      return `kubectl ${name} is forbidden: identity/endpoint flags would redirect cluster credentials or impersonate another identity`;
    }
    if (binary === 'helm' && (name.startsWith('--kube-') || name === '--kubeconfig')) {
      return `helm ${name} is forbidden: identity/endpoint flags would redirect cluster credentials or impersonate another identity`;
    }
    if (
      binary === 'docker' &&
      (name === '--host' ||
        name === '-H' ||
        name === '--context' ||
        name === '--config' ||
        name.startsWith('--tls'))
    ) {
      return `docker ${name} is forbidden: it would redirect the Docker client to another daemon/context or credential set`;
    }
  }
  return null;
}

function gitRejection(args: string[], policy: CommandPolicy): string | null {
  for (const arg of args) {
    if (
      arg === '-c' ||
      (arg.startsWith('-c') && arg.length > 2 && !arg.startsWith('--')) ||
      arg.startsWith('--config') ||
      arg.startsWith('--exec-path') ||
      arg === '-u' ||
      // Attached form (S1-M8): -u<cmd> is --upload-pack=<cmd>.
      (arg.startsWith('-u') && arg.length > 2 && !arg.startsWith('--')) ||
      arg.startsWith('--upload-pack') ||
      arg.startsWith('--receive-pack') ||
      arg.startsWith('ext::')
    ) {
      return `git argument "${arg.split("=")[0]}" can execute arbitrary commands (config/transport injection) and is forbidden`;
    }
  }
  if (policy === 'generic') {
    const sub = firstSubcommand(args, new Set(['-C', '--git-dir', '--work-tree']));
    const allowed = new Set([
      'status', 'log', 'diff', 'show', 'rev-parse', 'describe',
      'ls-files', 'branch', 'remote', '--version', 'version',
    ]);
    if (!sub || !allowed.has(sub)) {
      return `git subcommand "${sub ?? '(none)'}" is not in the generic read-only allowlist (${[...allowed].join(', ')})`;
    }
    if (sub === 'branch' && args.some((a) => ['-d', '-D', '-m', '-M', '-c', '-C', '--delete', '--move', '--copy'].includes(a))) {
      return 'git branch mutation flags are forbidden through the generic executor';
    }
    if (sub === 'remote' && args.some((a) => ['add', 'remove', 'rm', 'rename', 'set-url', 'prune', 'update'].includes(a))) {
      return 'git remote mutation is forbidden through the generic executor';
    }
  }
  return null;
}

function sshRejection(binary: string, args: string[], policy: CommandPolicy): string | null {
  if (policy === 'generic') {
    return `${binary} is forbidden through the generic executor (not a read-only diagnostic)`;
  }
  const localExecKeys = ['proxycommand', 'localcommand', 'permitlocalcommand', 'pkcs11provider', 'securitykeyprovider'];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined) continue;
    if (arg === '-F' || (arg.startsWith('-F') && arg.length > 2)) {
      return `${binary} -F (custom config file) is forbidden: the config can contain ProxyCommand`;
    }
    if (binary === 'scp' && (arg === '-S' || (arg.startsWith('-S') && arg.length > 2))) {
      return 'scp -S (custom connection program) is forbidden';
    }
    const optValue = arg === '-o' ? args[i + 1] : arg.startsWith('-o') ? arg.slice(2) : undefined;
    if (optValue) {
      const key = optValue.split(/[=\s]+/)[0]?.trim().toLowerCase();
      if (key && localExecKeys.includes(key)) {
        return `${binary} option "${key}" executes a local command/library and is forbidden`;
      }
    }
    const bareKey = arg.split('=')[0]?.trim().toLowerCase();
    if (arg.includes('=') && bareKey && localExecKeys.includes(bareKey)) {
      return `${binary} option "${bareKey}" executes a local command/library and is forbidden`;
    }
  }
  return null;
}

function dockerRejection(
  args: string[],
  policy: CommandPolicy,
  exemption?: ValidateExemption
): string | null {
  const sub = firstSubcommand(args, DOCKER_GLOBAL_VALUE_FLAGS);
  if (policy === 'generic') {
    const allowed = new Set([
      'images', 'image', 'ps', 'inspect', 'version', 'info', 'history', 'stats', 'system',
    ]);
    if (!sub || !allowed.has(sub)) {
      return `docker subcommand "${sub ?? '(none)'}" is not in the generic read-only allowlist (${[...allowed].join(', ')})`;
    }
    if (sub === 'image') {
      const second = positionalsAfterSubcommand(args, DOCKER_GLOBAL_VALUE_FLAGS)[0];
      if (second && !['ls', 'list', 'inspect', 'history'].includes(second)) {
        return `docker image ${second} is not read-only and is forbidden through the generic executor`;
      }
    }
    if (sub === 'system') {
      const second = positionalsAfterSubcommand(args, DOCKER_GLOBAL_VALUE_FLAGS)[0];
      if (second !== 'df' && second !== 'info') {
        return `docker system ${second ?? '(none)'} is not read-only and is forbidden through the generic executor`;
      }
    }
    return null;
  }
  const allowed = new Set([
    'build', 'push', 'pull', 'tag', 'save', 'load', 'images', 'image',
    'ps', 'inspect', 'version', 'info', 'login', 'logout', 'rmi', 'history',
  ]);
  if (sub === 'commit' && exemption === 'docker-commit') return null;
  if (sub && !allowed.has(sub)) {
    return `docker subcommand "${sub}" is forbidden through the task executor (container execution/management is out of scope; allowed: ${[...allowed].join(', ')})`;
  }
  return null;
}

function helmRejection(args: string[], policy: CommandPolicy): string | null {
  for (const arg of args) {
    if (arg === '--post-renderer' || arg.startsWith('--post-renderer=')) {
      return 'helm --post-renderer executes an arbitrary binary/plugin and is forbidden';
    }
  }
  const sub = firstSubcommand(args, HELM_VALUE_FLAGS);
  if (policy === 'generic') {
    const allowed = new Set([
      'list', 'status', 'history', 'get', 'search', 'show', 'version', 'env', 'repo', 'dependency',
    ]);
    if (!sub || !allowed.has(sub)) {
      return `helm subcommand "${sub ?? '(none)'}" is not in the generic read-only allowlist (${[...allowed].join(', ')})`;
    }
    if (sub === 'get') {
      const second = positionalsAfterSubcommand(args, HELM_VALUE_FLAGS)[0];
      // `helm get values` dumps release values, secrets included.
      if (second === 'values' || second === 'all') {
        return `helm get ${second} is forbidden through the generic executor (release values carry secrets)`;
      }
    }
    if (sub === 'repo') {
      const second = positionalsAfterSubcommand(args, HELM_VALUE_FLAGS)[0];
      if (second && second !== 'list') {
        return `helm repo ${second} mutates repository config and is forbidden through the generic executor`;
      }
    }
    if (sub === 'dependency') {
      const second = positionalsAfterSubcommand(args, HELM_VALUE_FLAGS)[0];
      if (second && second !== 'list') {
        return `helm dependency ${second} is forbidden through the generic executor`;
      }
    }
    return null;
  }
  if (sub === 'plugin') {
    const second = positionalsAfterSubcommand(args, HELM_VALUE_FLAGS)[0];
    if (second !== 'list') {
      return 'helm plugin install/uninstall/update executes third-party code and is forbidden';
    }
  }
  return null;
}

function kubectlRejection(
  args: string[],
  policy: CommandPolicy,
  exemption?: ValidateExemption
): string | null {
  const sub = firstSubcommand(args, KUBECTL_VALUE_FLAGS);
  if (policy === 'generic') {
    const allowed = new Set([
      'get', 'describe', 'logs', 'top', 'version', 'api-resources',
      'api-versions', 'explain', 'cluster-info', 'config', 'rollout',
      'wait', 'auth', 'events',
    ]);
    if (!sub || !allowed.has(sub)) {
      return `kubectl subcommand "${sub ?? '(none)'}" is not in the generic read-only allowlist (${[...allowed].join(', ')})`;
    }
    if (sub === 'get' || sub === 'describe') {
      const resource = positionalsAfterSubcommand(args, KUBECTL_VALUE_FLAGS)[0] ?? '';
      const type = (resource.split('/')[0] ?? '').toLowerCase();
      if (type === 'secret' || type === 'secrets' || type.startsWith('secret.')) {
        return `kubectl ${sub} secrets is forbidden through the generic executor (use the permission-gated secrets routes)`;
      }
    }
    if (sub === 'config') {
      const second = positionalsAfterSubcommand(args, KUBECTL_VALUE_FLAGS)[0];
      if (!second || !['current-context', 'get-contexts', 'get-clusters', 'get-users'].includes(second)) {
        return `kubectl config ${second ?? '(none)'} is forbidden through the generic executor (config mutation/view poisons or dumps the kubeconfig)`;
      }
    }
    if (sub === 'rollout') {
      const second = positionalsAfterSubcommand(args, KUBECTL_VALUE_FLAGS)[0];
      if (second !== 'status' && second !== 'history') {
        return `kubectl rollout ${second ?? '(none)'} mutates workloads and is forbidden through the generic executor`;
      }
    }
    if (sub === 'auth') {
      const second = positionalsAfterSubcommand(args, KUBECTL_VALUE_FLAGS)[0];
      if (second !== 'can-i' && second !== 'whoami') {
        return `kubectl auth ${second ?? '(none)'} is forbidden through the generic executor`;
      }
    }
    return null;
  }
  // Internal denylist.
  const execClass = ['exec', 'cp', 'port-forward', 'debug', 'attach', 'run', 'proxy'];
  if (sub && execClass.includes(sub)) {
    if (
      sub === 'exec' &&
      (exemption === 'kubectl-exec-data' || exemption === 'kubectl-exec-chaos')
    ) {
      return null;
    }
    return `kubectl ${sub} is forbidden through the task executor (exec-class access is permission-gated separately)`;
  }
  if (sub === 'config') {
    const second = positionalsAfterSubcommand(args, KUBECTL_VALUE_FLAGS)[0];
    if (second === 'use-context' && exemption === 'kubectl-config-use-context') {
      return null;
    }
    if (
      second &&
      !['current-context', 'get-contexts', 'get-clusters', 'get-users'].includes(second)
    ) {
      return `kubectl config ${second} is forbidden (kubeconfig mutation/view is not an orchestrator operation)`;
    }
  }
  return null;
}

function hubbleRejection(args: string[]): string | null {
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
    if (arg === undefined) continue;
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

/** Generic read-only shapes for the remaining allowlisted binaries. */
function genericOtherRejection(binary: string, args: string[]): string | null {
  const sub = firstSubcommand(args, new Set(['-n', '--namespace', '-o', '--output']));
  const second = positionalsAfterSubcommand(
    args,
    new Set(['-n', '--namespace', '-o', '--output'])
  )[0];
  switch (binary) {
    case 'echo':
      return null;
    case 'argocd':
      if (sub === 'version') return null;
      if (
        ['app', 'cluster', 'repo', 'proj'].includes(sub ?? '') &&
        ['list', 'get'].includes(second ?? '')
      ) {
        return null;
      }
      return `argocd ${sub ?? '(none)'} ${second ?? ''} is not in the generic read-only allowlist (app/cluster/repo/proj list|get, version)`;
    case 'flux':
      if (sub === 'get' || sub === 'check' || sub === 'version' || sub === '--version') return null;
      return `flux subcommand "${sub ?? '(none)'}" is not in the generic read-only allowlist (get, check, version)`;
    case 'velero':
      if (sub === 'version') return null;
      if (
        ['backup', 'restore', 'schedule'].includes(sub ?? '') &&
        ['get', 'describe', 'logs'].includes(second ?? '')
      ) {
        return null;
      }
      return `velero ${sub ?? '(none)'} ${second ?? ''} is not in the generic read-only allowlist (backup/restore/schedule get|describe|logs, version)`;
    case 'kind':
      if (sub === 'get' || sub === 'version') return null;
      return `kind subcommand "${sub ?? '(none)'}" is not in the generic read-only allowlist (get, version)`;
    case 'k3d':
      if (sub === 'version') return null;
      if (['cluster', 'node', 'image'].includes(sub ?? '') && second === 'list') return null;
      return `k3d ${sub ?? '(none)'} ${second ?? ''} is not in the generic read-only allowlist (cluster/node/image list, version)`;
    case 'k3s':
      if (args.every((a) => a === '--version' || a === '-v' || a === 'version')) return null;
      return 'k3s is forbidden through the generic executor except --version';
    case 'mkcert':
      if (args.length === 1 && args[0] === '-CAROOT') return null;
      return 'mkcert is forbidden through the generic executor except -CAROOT';
    default:
      return null;
  }
}

export function validateBinaryArgs(
  binary: string,
  args: string[],
  policy: CommandPolicy = 'generic',
  exemption?: ValidateExemption
): string | null {
  for (const arg of args) {
    if (arg.includes('\0') || arg.includes('\n')) {
      return 'Arguments must not contain NUL or newline characters';
    }
  }
  // Bare --help/-h prints help text and nothing else, both policies.
  if (args.length > 0 && args.every((a) => a === '--help' || a === '-h')) {
    return null;
  }
  const identity = identityFlagRejection(binary, args);
  if (identity) return identity;

  switch (binary) {
    case 'git':
      return gitRejection(args, policy);
    case 'ssh':
    case 'scp':
      return sshRejection(binary, args, policy);
    case 'docker':
      return dockerRejection(args, policy, exemption);
    case 'helm':
      return helmRejection(args, policy);
    case 'kubectl':
      return kubectlRejection(args, policy, exemption);
    case 'hubble':
      return hubbleRejection(args);
    case 'sudo':
      // Only the named pipe consumer shape, internal only.
      if (
        policy === 'internal' &&
        exemption === 'pipe-sudo-k3s-ctr' &&
        args[0] === 'k3s' &&
        args[1] === 'ctr'
      ) {
        return null;
      }
      return 'sudo is forbidden except the named pipe-sudo-k3s-ctr exemption';
    default:
      return policy === 'generic' ? genericOtherRejection(binary, args) : null;
  }
}

export interface CommandValidationResult {
  allowed: boolean;
  reason?: string;
  normalizedCommand?: string;
  normalizedArgs?: string[];
  /**
   * The working directory spawn must use: the realpath of the
   * requested cwd, verified to be an existing directory. Spawn sites
   * use exactly this — never the caller's raw cwd string (CodeQL
   * js/path-injection #321 tracked options.cwd into the spawn).
   */
  normalizedCwd?: string;
}

/**
 * Resolve a requested cwd to an absolute path. Existence/directory
 * verification happens at the spawn site (executor confinement
 * guard), not here — a filesystem sink in the validator is itself
 * a path-injection surface (CodeQL #327).
 */
function normalizeCwd(cwd: string): string | null {
  if (!cwd || typeof cwd !== 'string') return null;
  return path.resolve(cwd);
}

/**
 * Validates a command and argument list against the orchestrator
 * allowlist under the given policy (default generic — the safe
 * default for caller-supplied input; internal callers opt in).
 */
export function validateCommand(
  rawCommand: string,
  rawArgs: string[] = [],
  cwd: string = process.cwd(),
  policy: CommandPolicy = 'generic',
  exemption?: ValidateExemption
): CommandValidationResult {
  if (!rawCommand || typeof rawCommand !== 'string') {
    return { allowed: false, reason: 'Command must be a non-empty string' };
  }
  const trimmedCmd = rawCommand.trim();
  const normalizedCwd = normalizeCwd(cwd);
  if (normalizedCwd === null) {
    return { allowed: false, reason: `Working directory must be a non-empty string: ${cwd}` };
  }

  // Pipe-consumer exemptions name whole command shapes.
  if (policy === 'internal' && exemption === 'pipe-sudo-k3s-ctr' && trimmedCmd === 'sudo') {
    const rejection = validateBinaryArgs('sudo', rawArgs, policy, exemption);
    return rejection
      ? { allowed: false, reason: rejection }
      : { allowed: true, normalizedCommand: 'sudo', normalizedArgs: rawArgs, normalizedCwd };
  }
  if (policy === 'internal' && exemption === 'pipe-ssh-k3s-ctr' && trimmedCmd === 'ssh') {
    const rejection = sshRejection('ssh', rawArgs, policy);
    return rejection
      ? { allowed: false, reason: rejection }
      : { allowed: true, normalizedCommand: 'ssh', normalizedArgs: rawArgs, normalizedCwd };
  }

  if (trimmedCmd === './up' || trimmedCmd === 'up') {
    if (policy === 'generic') {
      return {
        allowed: false,
        reason: 'Project scripts are forbidden through the generic executor (read-only diagnostics only)',
      };
    }
    // Existence and confinement in one realpath pass (S1-L2): a
    // missing script (or root) fails realpath and is rejected; a
    // symlinked 'up' resolving anywhere but <root>/up is rejected.
    // The normalized script identity is the constant relative path
    // 'up', spawned with cwd as the working directory — the absolute
    // path built from the cwd parameter never reaches the spawn
    // (CodeQL js/path-injection / shell-command-constructed #289/#310).
    let realCwd: string;
    let realUp: string;
    try {
      realCwd = fs.realpathSync(path.resolve(cwd));
      realUp = fs.realpathSync(path.join(realCwd, 'up'));
    } catch {
      return { allowed: false, reason: 'Script "./up" does not exist in project root' };
    }
    if (realUp !== path.join(realCwd, 'up')) {
      return { allowed: false, reason: 'Script "./up" resolves outside the repository root (symlink escape)' };
    }
    return { allowed: true, normalizedCommand: 'bash', normalizedArgs: ['up', ...rawArgs], normalizedCwd };
  }

  if (trimmedCmd === 'bash' || trimmedCmd === '/bin/bash' || trimmedCmd === '/usr/bin/bash') {
    if (policy === 'generic') {
      return {
        allowed: false,
        reason: 'Project scripts are forbidden through the generic executor (read-only diagnostics only)',
      };
    }
    if (rawArgs.length === 0) {
      return { allowed: false, reason: 'Interactive bash or empty arguments are not permitted' };
    }
    for (const arg of rawArgs) {
      if (arg === '-c' || arg === '-s' || arg === '-i' || arg.startsWith('-c') || arg === '--rcfile') {
        return { allowed: false, reason: 'Bash shell evaluation flags (-c, -s, etc.) are strictly forbidden' };
      }
    }
    const scriptTarget = rawArgs[0];
    if (scriptTarget === undefined) {
      return { allowed: false, reason: 'Interactive bash or empty arguments are not permitted' };
    }
    const resolvedTarget = path.resolve(cwd, scriptTarget);
    const resolvedCwd = path.resolve(cwd);
    if (!resolvedTarget.startsWith(resolvedCwd + path.sep) && resolvedTarget !== resolvedCwd) {
      return { allowed: false, reason: 'Script path must remain within the repository root' };
    }
    const rel = path.relative(resolvedCwd, resolvedTarget);
    // Authorized script identity, as a shape: 'up', or a src/**/*.sh
    // path whose every segment starts alphanumeric/underscore (so no
    // '..', '.' or dotfile segment can ride along). This is the
    // string that reaches the spawn, relative to cwd.
    const isUpScript = rel === 'up';
    const isSrcScript =
      /^src(?:\/[A-Za-z0-9_][A-Za-z0-9_.-]*)+\.sh$/.test(rel.split(path.sep).join('/'));
    if (!isUpScript && !isSrcScript) {
      return {
        allowed: false,
        reason: `Target script "${rel}" is not an authorized project script (allowed: up, src/*.sh)`,
      };
    }
    // Existence and symlink confinement in one realpath pass: a
    // missing script fails realpath and is rejected (previously an
    // existsSync gate after a fall-through catch; a script that
    // exists but cannot be realpath'd now also fails closed).
    let realCwd: string;
    let realTarget: string;
    try {
      realCwd = fs.realpathSync(resolvedCwd);
      realTarget = fs.realpathSync(resolvedTarget);
    } catch {
      return { allowed: false, reason: `Target script "${rel}" does not exist on disk` };
    }
    const underRoot = realTarget === realCwd || realTarget.startsWith(realCwd + path.sep);
    const underSrc = realTarget.startsWith(path.join(realCwd, 'src') + path.sep);
    if (!underRoot || (isSrcScript && !underSrc)) {
      return {
        allowed: false,
        reason: `Target script "${rel}" resolves outside the repository root (symlink escape)`,
      };
    }
    // Normalized script identity is the confined relative path,
    // spawned with cwd as the working directory — never the
    // absolute path concatenated from the cwd parameter (CodeQL
    // js/path-injection / shell-command-constructed #290/#311/#312).
    return {
      allowed: true,
      normalizedCommand: 'bash',
      normalizedArgs: [rel, ...rawArgs.slice(1)],
      normalizedCwd,
    };
  }

  const baseBinary = path.basename(trimmedCmd);
  if (!ALLOWED_EXECUTABLES.has(baseBinary)) {
    return {
      allowed: false,
      reason: `Binary "${baseBinary}" is not in the orchestrator allowlist. Allowed binaries: ${Array.from(
        ALLOWED_EXECUTABLES
      ).join(', ')}, or bash with authorized project scripts (up, src/*.sh)`,
    };
  }
  if (trimmedCmd.includes('/') && !['/usr/bin/', '/usr/local/bin/', '/bin/'].some((p) => trimmedCmd.startsWith(p))) {
    return { allowed: false, reason: 'Custom path binaries outside standard system directories are not permitted' };
  }
  const argRejection = validateBinaryArgs(baseBinary, rawArgs, policy, exemption);
  if (argRejection) {
    return { allowed: false, reason: argRejection };
  }
  return { allowed: true, normalizedCommand: baseBinary, normalizedArgs: rawArgs, normalizedCwd };
}

/**
 * Environment keys scrubbed from generic-policy spawns: a caller who
 * cannot pass --kubeconfig/--host flags must not achieve the same
 * redirect through KUBECONFIG/DOCKER_HOST/HELM_KUBE* in the env the
 * route hands the executor (config.raw is operator env, but the
 * generic surface must not depend on that staying true).
 */
export const GENERIC_ENV_SCRUB_KEYS: ReadonlySet<string> = new Set([
  'KUBECONFIG',
  'DOCKER_HOST',
  'DOCKER_CONTEXT',
  'DOCKER_CONFIG',
  'DOCKER_TLS',
  'DOCKER_TLS_VERIFY',
  'DOCKER_CERT_PATH',
  'HELM_KUBEAPISERVER',
  'HELM_KUBECAFILE',
  'HELM_KUBEASGROUPS',
  'HELM_KUBEASUSER',
  'HELM_KUBECONTEXT',
  'HELM_KUBETOKEN',
  'HELM_KUBEINSECURE_SKIP_TLS_VERIFY',
  'HELM_KUBETLS_SERVER_NAME',
]);

export function scrubGenericEnv(
  env: Record<string, string | undefined>
): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(env)) {
    if (!GENERIC_ENV_SCRUB_KEYS.has(key)) out[key] = value;
  }
  return out;
}
