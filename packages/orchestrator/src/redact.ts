/**
 * One redaction implementation for every surface that records or
 * returns command/output text (bug-hunt Batch A S1-H1/S1-H5, S2-H1):
 * task log lines, task labels/meta.args, exec error labels, captured
 * stdout/stderr before persistence, route echoes, and rendered
 * (templated) manifests.
 *
 * The spawn/deploy itself always uses the real values; only recorded,
 * logged, or returned copies pass through here.
 */

export const REDACTED = '[redacted]';

/** Key names whose values are credentials wherever they appear. */
// Deliberately NOT matched: `certificate` / CA data (public material;
// the paired private key stays covered) and kubeconfig *paths*
// (kubeconfigPath, KUBECONFIG_PATH — a location, not content; bare
// `kubeconfig` inline content still masks). `auth` excludes
// author/authority (certificate-authority-data is public CA data).
const SECRET_KEY_PATTERN =
  /(password|passwd|secret|token|api[-_]?key|private[-_]?key|access[-_]?key|client[-_]?secret|client[-_]?key|tls[-_]?key|credential|encryption[-_]?key|kubeconfig(?!path|[-_]path|[-_]file)|auth(?!(?:or|ority)(?![a-z])))/i;

export function isSecretKey(key: string): boolean {
  return SECRET_KEY_PATTERN.test(key) || /^key$/i.test(key);
}

/**
 * Scrub credentials from one value for display, without a regular
 * expression over the whole string. Linear indexOf scan (the previous
 * regex was quadratic on hostile input — CodeQL js/polynomial-redos):
 * `scheme://user:password@host` becomes `scheme://user:[redacted]@host`.
 */
export function scrubUrlCredentials(arg: string): string {
  let out = '';
  let rest = arg;
  for (;;) {
    const scheme = rest.indexOf('://');
    if (scheme === -1) {
      out += rest;
      break;
    }
    const userStart = scheme + 3;
    const colon = rest.indexOf(':', userStart);
    if (colon === -1) {
      out += rest;
      break;
    }
    const at = rest.indexOf('@', colon + 1);
    if (at === -1) {
      out += rest;
      break;
    }
    const user = rest.slice(userStart, colon);
    const afterColon = rest.slice(colon + 1, at);
    if (
      user.length === 0 ||
      afterColon.length === 0 ||
      user.includes('/') ||
      /\s/.test(user) ||
      /\s/.test(afterColon)
    ) {
      out += rest.slice(0, userStart);
      rest = rest.slice(userStart);
      continue;
    }
    out += rest.slice(0, colon + 1) + REDACTED;
    rest = rest.slice(at);
  }
  return out;
}

/**
 * Scrub one `key=value` entry (a helm --set item, an env assignment).
 * Comma-joined --set values (`a=1,password=x,b=2`) are split so a
 * sensitive pair cannot hide behind a benign first pair; `\,` escapes
 * are left intact as part of the preceding value.
 */
export function scrubKeyValueEntry(entry: string): string {
  const parts: string[] = [];
  let current = '';
  for (let i = 0; i < entry.length; i++) {
    if (entry[i] === '\\' && entry[i + 1] === ',') {
      current += '\\,';
      i++;
      continue;
    }
    if (entry[i] === ',') {
      parts.push(current);
      current = '';
      continue;
    }
    current += entry[i];
  }
  parts.push(current);
  return parts
    .map((part) => {
      const eq = part.indexOf('=');
      if (eq <= 0) return scrubUrlCredentials(part);
      const key = part.slice(0, eq);
      // The last dotted segment decides: `db.password`, `auth.token`.
      const leaf = key.split('.').pop() ?? key;
      if (isSecretKey(leaf) || isSecretKey(key)) {
        return `${key}=${REDACTED}`;
      }
      return `${key}=${scrubUrlCredentials(part.slice(eq + 1))}`;
    })
    .join(',');
}

/** Flags whose following value (or `=value`) is always a credential. */
const SECRET_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '--token',
  '--password',
  '--passwd',
  '--kube-token',
  '--kube-password',
  '--client-key',
  '--as',
  '--as-group',
  '--as-uid',
  '--as-user-extra',
  '--username',
]);

/** Flags whose value is a comma-joined key=value list (helm --set family). */
const SET_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '--set',
  '--set-string',
  '--set-file',
  '--set-json',
  '--set-literal',
]);

/**
 * Redact credential-bearing values from an argv list for display.
 * Covers secret flags (space and `=` forms), helm --set family values,
 * bare `KEY=value` assignments with secret keys, and URL userinfo.
 */
export function redactSensitiveArgs(args: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined) continue;
    const eq = arg.indexOf('=');
    const flagName = eq > 0 && arg.startsWith('-') ? arg.slice(0, eq) : arg;
    if (SECRET_VALUE_FLAGS.has(flagName)) {
      if (eq > 0 && arg.startsWith('-')) {
        out.push(`${flagName}=${REDACTED}`);
      } else {
        out.push(arg);
        if (i + 1 < args.length) {
          out.push(REDACTED);
          i++;
        }
      }
      continue;
    }
    if (SET_VALUE_FLAGS.has(flagName)) {
      if (eq > 0 && arg.startsWith('-')) {
        out.push(`${flagName}=${scrubKeyValueEntry(arg.slice(eq + 1))}`);
      } else {
        out.push(arg);
        const next = args[i + 1];
        if (next !== undefined) {
          out.push(scrubKeyValueEntry(next));
          i++;
        }
      }
      continue;
    }
    if (!arg.startsWith('-') && eq > 0 && /^[A-Za-z_][A-Za-z0-9_.-]*$/.test(arg.slice(0, eq))) {
      out.push(scrubKeyValueEntry(arg));
      continue;
    }
    out.push(scrubUrlCredentials(arg));
  }
  return out;
}

/**
 * Scrub captured stdout/stderr text before it is persisted or served.
 * Line-oriented patterns for the shapes tools actually print:
 * `--token <v>` / `--token=<v>`, `K3S_TOKEN=<v>` and other secret-key
 * assignments, `Join Token : <v>` summaries, helm `--set password=<v>`
 * (including comma-joined), and URL userinfo anywhere in the text.
 */
export function redactText(text: string): string {
  let out = scrubUrlCredentials(text);
  // --flag value / --flag=value for secret flags.
  out = out.replace(
    /(--(?:token|password|passwd|kube-token|kube-password|client-key))([=\s]+)(\S+)/g,
    `$1$2${REDACTED}`
  );
  // --set / --set-string / --set-file with comma-joined pairs.
  out = out.replace(
    /(--set(?:-string|-file|-json|-literal)?)([=\s]+)(\S+)/g,
    (_m, flag: string, sep: string, value: string) =>
      `${flag}${sep}${scrubKeyValueEntry(value)}`
  );
  // KEY=value assignments with secret keys (env dumps, join one-liners).
  out = out.replace(
    /\b([A-Za-z_][A-Za-z0-9_]*(?:PASSWORD|PASSWD|SECRET|TOKEN|API_KEY|PRIVATE_KEY|CREDENTIAL)[A-Za-z0-9_]*)=("[^"]*"|'[^']*'|\S+)/g,
    `$1=${REDACTED}`
  );
  // "Join Token : <v>" / "password: <v>" summary lines.
  out = out.replace(
    /^([^\S\n]*(?:join\s+token|token|password|passwd|secret)[^\S\n]*[:=][^\S\n]*)(\S.*)$/gim,
    `$1${REDACTED}`
  );
  return out;
}

/**
 * Value-based scrubbing for rendered manifests (S2-H1): replace every
 * occurrence of each known secret value inside a larger string (YAML
 * text), where key-based object walks are blind. Values shorter than
 * 4 chars are skipped (they would redact half the document); longest
 * first so a value that contains another is removed whole. Also
 * redacts the base64 encoding of each value, which is how secrets
 * appear inside rendered Secret manifests.
 */
export function redactSecretValues(text: string, values: Iterable<string>): string {
  const secrets = [...new Set(values)]
    .filter((v) => typeof v === 'string' && v.length >= 4)
    .sort((a, b) => b.length - a.length);
  let out = text;
  for (const secret of secrets) {
    out = out.split(secret).join(REDACTED);
    const b64 = Buffer.from(secret, 'utf-8').toString('base64');
    if (b64.length >= 8 && b64 !== secret) {
      out = out.split(b64).join(REDACTED);
    }
  }
  return out;
}

/**
 * Collect the secret values from a config map: every entry whose key
 * names a credential. Used to scrub templated manifests, where the
 * substituted THIS_* values are exactly these entries.
 */
export function secretValuesFromConfig(raw: Record<string, string>): string[] {
  return Object.entries(raw)
    .filter(([key, value]) => value && isSecretKey(key))
    .map(([, value]) => value);
}

/**
 * Redact a rendered manifest for return to any caller (default:
 * everyone, including secrets:read holders — the manifest preview is
 * not a secret-delivery channel). Value-based first (known config
 * secrets), then pattern-based for literals baked into the YAML.
 */
export function redactManifestText(text: string, raw: Record<string, string>): string {
  return redactText(redactSecretValues(text, secretValuesFromConfig(raw)));
}
