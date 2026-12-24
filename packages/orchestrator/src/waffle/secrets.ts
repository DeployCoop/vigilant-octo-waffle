/**
 * Waffle secrets provisioning: Supabase JWT derivation, pipeline/step
 * secret sync, and project .env loading (Plan III §7.3 split of
 * waffle/runner.ts). Behavior-preserving file motion only — WaffleRunner
 * delegates to these functions with its projectRoot and log sink.
 */
import * as path from 'node:path';
import { createHmac } from 'node:crypto';
import { processManager, assertCommandSuccess } from '../executor.js';
import { getWaffleExecutionEnv, errMessage, type WaffleLogFn } from './shared.js';
import { type WaffleSecretKey } from './schema.js';
import { readRegularFile } from '../config.js';

/**
 * Derives Supabase ANON_KEY / SERVICE_ROLE_KEY as HS256 JWTs signed with SUPABASE_JWT_SECRET.
 * Returns undefined for any other variable or when the signing secret is not set.
 */
export function deriveSupabaseJwt(envVar: string, loadEnvFiles: () => Record<string, string>): string | undefined {
  const role = envVar === 'SUPABASE_ANON_KEY' ? 'anon' : envVar === 'SUPABASE_SERVICE_ROLE_KEY' ? 'service_role' : undefined;
  const secret = process.env.SUPABASE_JWT_SECRET || loadEnvFiles()['SUPABASE_JWT_SECRET'];
  if (!role || !secret) return undefined;
  const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const unsigned = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ role, iss: 'supabase', iat: now, exp: now + 10 * 365 * 24 * 3600 })}`;
  const sig = createHmac('sha256', secret).update(unsigned).digest('base64url');
  return `${unsigned}.${sig}`;
}

/**
 * Interpolates ${VAR} references in a NON-secret step value (a `set:`
 * entry or the step `domain:`) from the operator environment, with the
 * same fail-closed semantics as keys: literals: an unset/empty
 * variable, a change_me placeholder, or the reserved example.com
 * placeholder domain aborts instead of reaching helm. This exists for
 * operator-specific config that cannot be baked into a blueprint —
 * currently AUTHELIA_DOMAIN in blueprint-authelia (session-cookie
 * domain, portal host, access-control rules, OIDC redirect). Secrets
 * must still travel via keys: only; a ${...} in set:/domain: is for
 * plain config, and the interpolated value lands in the helm argv and
 * run log (redacted only if the set key looks sensitive).
 *
 * Unlike provisionSecrets, this runs in dry-run too: a dry-run that
 * silently simulated example.com would prove nothing about the real
 * domain (same rationale as the runner's exact-semver version check,
 * which also fails in dry-run). Process env wins over .env files,
 * matching provisionSecrets.
 */
export function interpolateEnvRefs(value: string, projectRoot: string, context: string): string {
  if (!value.includes('${')) return value;
  const missing = new Set<string>();
  const result = value.replace(/\$\{([a-zA-Z0-9_]+)\}/g, (_m, envVar: string) => {
    const fromEnv = process.env[envVar] ?? loadProjectEnvFiles(projectRoot)[envVar];
    if (fromEnv !== undefined && fromEnv !== '') return fromEnv;
    missing.add(envVar);
    return '';
  });
  if (missing.size > 0) {
    throw new Error(
      `${context} requires unset environment variable(s): ${[...missing].sort().join(', ')}. ` +
        `Export them before running the pipeline (interpolation is fail-closed; there is no default).`
    );
  }
  if (/change_?me/i.test(result)) {
    throw new Error(`${context} still contains a "change_me" placeholder after interpolation; refusing to apply.`);
  }
  if (/(^|[./@])example\.com(?=$|[./:?#])/.test(result)) {
    throw new Error(
      `${context} resolves to the reserved placeholder domain example.com; ` +
        `set the real domain in the operator environment instead.`
    );
  }
  return result;
}

/**
 * Provision Kubernetes Secrets defined in pipeline.keys or step.keys
 */
export async function provisionSecrets(
  secrets: WaffleSecretKey[],
  defaultNamespace: string,
  log: WaffleLogFn,
  projectRoot: string,
  dryRun?: boolean
): Promise<void> {
  for (const sec of secrets) {
    const ns = sec.namespace || defaultNamespace;
    log(`[KEYS] Ensuring Kubernetes Secret "${sec.name}" in namespace "${ns}"...`);
    if (dryRun) {
      log(`[KEYS] [DRY-RUN] Secret "${sec.name}" creation simulated.`);
      continue;
    }

    const secretData: Record<string, string> = {};
    if (sec.literals) {
      const missing = new Set<string>();
      const malformed = new Set<string>();
      for (const [k, v] of Object.entries(sec.literals)) {
        // Interpolate every ${VAR} occurrence (whole-value or embedded in a URL).
        // Never fall back to a built-in default: published placeholder secrets
        // (e.g. *_change_me) must not reach a cluster.
        secretData[k] = String(v).replace(/\$\{([a-zA-Z0-9_]+)\}/g, (_m, envVar: string) => {
          const fromEnv = process.env[envVar] ?? loadProjectEnvFiles(projectRoot)[envVar];
          if (fromEnv !== undefined && fromEnv !== '') {
            if (envVar === 'SUPABASE_ANON_KEY' || envVar === 'SUPABASE_SERVICE_ROLE_KEY') {
              if (fromEnv.split('.').length === 3) return fromEnv;
              // Set but not JWT-shaped (e.g. a modern sb_publishable_ key):
              // remember the distinction so the error below does not
              // claim a set variable is "unset".
              malformed.add(envVar);
            } else {
              return fromEnv;
            }
          }
          const derived = deriveSupabaseJwt(envVar, () => loadProjectEnvFiles(projectRoot));
          if (derived) return derived;
          if (!malformed.has(envVar)) missing.add(envVar);
          return '';
        });
      }
      if (missing.size > 0 || malformed.size > 0) {
        const parts: string[] = [];
        if (missing.size > 0) {
          parts.push(`unset environment variable(s): ${[...missing].sort().join(', ')}`);
        }
        if (malformed.size > 0) {
          parts.push(
            `variable(s) set but not JWT-shaped (expected 3 dot-separated parts) and no SUPABASE_JWT_SECRET available to derive a JWT from: ${[...malformed].sort().join(', ')}`
          );
        }
        throw new Error(
          `Secret "${sec.name}" requires ${parts.join('; ')}. ` +
            `Export them (see charts/production-prep.md) before running the pipeline.`
        );
      }
      for (const [k, val] of Object.entries(secretData)) {
        if (/change_?me/i.test(val)) {
          throw new Error(`Secret "${sec.name}" key "${k}" still contains a "change_me" placeholder; refusing to apply.`);
        }
      }
    }
    if (sec.fromEnv) {
      for (const envVar of sec.fromEnv) {
        const val = process.env[envVar] || loadProjectEnvFiles(projectRoot)[envVar] || '';
        secretData[envVar] = val;
      }
    }

    if (Object.keys(secretData).length > 0) {
      try {
        // Q8: kubectl runs through the task executor (validator +
        // task log) instead of execFileAsync, which bypassed both.
        // The manifests travel via the runCommand `input` option
        // (stdin), as they did via ExecArgvOptions.input before.
        const nsManifest = await processManager.runCommandAndWait(
          'kubectl',
          ['create', 'namespace', ns, '--dry-run=client', '-o', 'yaml'],
          { cwd: projectRoot, cwdRoot: projectRoot, env: getWaffleExecutionEnv() }
        );
        assertCommandSuccess(nsManifest, `kubectl create namespace ${ns} --dry-run=client`);
        const nsApply = await processManager.runCommandAndWait('kubectl', ['apply', '-f', '-'], {
          cwd: projectRoot, cwdRoot: projectRoot,
          env: getWaffleExecutionEnv(),
          input: nsManifest.stdout,
        });
        assertCommandSuccess(nsApply, 'kubectl apply -f - (namespace)');
        const manifestObj = {
          apiVersion: 'v1',
          kind: 'Secret',
          metadata: {
            name: sec.name,
            namespace: ns,
            labels: {
              'app.kubernetes.io/managed-by': 'waffle',
            },
            annotations: {
              // Keep Helm from deleting this secret if a previous release rendered one with the same name.
              'helm.sh/resource-policy': 'keep',
            },
          },
          type: 'Opaque',
          stringData: secretData,
        };
        const manifestJson = JSON.stringify(manifestObj);
        const secretApply = await processManager.runCommandAndWait('kubectl', ['apply', '-f', '-'], {
          cwd: projectRoot, cwdRoot: projectRoot,
          env: getWaffleExecutionEnv(),
          input: manifestJson,
        });
        assertCommandSuccess(secretApply, `kubectl apply -f - (secret ${sec.name})`);
        log(`[KEYS] Secret "${sec.name}" synchronized in namespace "${ns}".`);
      } catch (err) {
        // D4 fail-closed: deploying with a missing/stale secret is
        // worse than failing the run; surface the failure.
        log(`[KEYS] ERROR: Secret "${sec.name}" sync failed: ${errMessage(err)}`);
        throw new Error(`Secret "${sec.name}" sync failed: ${errMessage(err)}`, { cause: err });
      }
    }
  }
}

/**
 * Reads KEY=VALUE pairs from <projectRoot>/.env.production then .env (earlier file wins).
 * The Studio (Next.js) server does not load these itself, unlike the waffle CLI, so secrets
 * such as BILLAMA_MASTER_API_KEY would otherwise look unset when a run starts from the UI.
 * Process env always takes precedence (callers check it first).
 */
export function loadProjectEnvFiles(projectRoot: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of ['.env.production', '.env']) {
    const file = path.join(projectRoot, name);
    const content = readRegularFile(file);
    if (content === undefined) continue;
    for (const raw of content.split('\n')) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
      const key = m?.[1];
      const rawValue = m?.[2];
      if (key === undefined || rawValue === undefined || key in out) continue;
      let v = rawValue.trim();
      if ((v.startsWith("'") && v.endsWith("'")) || (v.startsWith('"') && v.endsWith('"'))) v = v.slice(1, -1);
      out[key] = v;
    }
  }
  return out;
}
