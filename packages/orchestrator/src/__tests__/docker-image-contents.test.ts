/**
 * Batch E/E1: the Docker image must ship the app catalog data trees, and
 * compose must mount the override dirs.
 *
 * The orchestrator reads argo/<app>/argocd.yaml to create the Application,
 * flux/<app>/flux.yaml (or synthesizes one from the argo manifest), charts/
 * for local charts, and init/ for cluster initialization manifests — all at
 * runtime, from the project root. From a checkout that works; inside the
 * Docker image those trees were absent, so the deploy paths threw or
 * silently returned [].
 *
 * This pins the deployment contract structurally — parsed Dockerfile
 * stages/COPYs, parsed compose mounts, parsed .dockerignore — not by
 * grepping for the edit: a removed COPY, a builder-only COPY that never
 * reaches the runner, a dropped compose mount, or a .dockerignore line
 * that silently excludes a tree from the build context all fail here.
 * No Docker is needed: the assertions are over the checked-in files.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import YAML from 'yaml';
import { findProjectRoot } from '../config.js';
import { must } from './helpers.js';

// The runtime data trees the orchestrator reads from the project root.
const CATALOG_TREES = ['argo', 'charts', 'init', 'flux'] as const;

// Override dirs are host-local state, bind-mounted by compose at runtime.
const OVERRIDE_DIRS = ['.argo_overrides', '.flux_overrides', '.init_overrides', '.chart_overrides'] as const;

interface CopyInstruction {
  stage: string;
  from?: string;
  sources: string[];
  dest: string;
}

/**
 * Minimal structural parse of a multi-stage Dockerfile: stage names in
 * order, plus every COPY with its --from (if any), sources, and dest.
 * Line continuations are joined; comments and blank lines are skipped.
 */
function parseDockerfile(content: string): { stages: string[]; copies: CopyInstruction[] } {
  const logicalLines = content
    .replace(/\\\r?\n/g, ' ')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'));
  const stages: string[] = [];
  const copies: CopyInstruction[] = [];
  let currentStage = '';
  for (const line of logicalLines) {
    const from = line.match(/^FROM\s+\S+(?:\s+AS\s+(\S+))?/i);
    if (from) {
      currentStage = (from[1] ?? '').toLowerCase();
      if (currentStage) stages.push(currentStage);
      continue;
    }
    const copy = line.match(/^COPY\s+(.+)$/i);
    if (!copy) continue;
    const tokens = (copy[1] ?? '').trim().split(/\s+/);
    let fromStage: string | undefined;
    const operands: string[] = [];
    for (const token of tokens) {
      const fromFlag = token.match(/^--from=(\S+)$/i);
      if (fromFlag) {
        fromStage = fromFlag[1]?.toLowerCase();
      } else if (!token.startsWith('--')) {
        operands.push(token);
      }
    }
    assert.ok(operands.length >= 2, `COPY with no dest in stage '${currentStage}': ${line}`);
    copies.push({
      stage: currentStage,
      from: fromStage,
      sources: operands.slice(0, -1),
      dest: must(operands[operands.length - 1]),
    });
  }
  return { stages, copies };
}

function countYamlFiles(dir: string): number {
  let count = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) count += countYamlFiles(full);
    else if (entry.isFile() && (entry.name.endsWith('.yaml') || entry.name.endsWith('.yml'))) count += 1;
  }
  return count;
}

describe('Docker image ships the app catalog data trees (Batch E/E1)', () => {
  const projectRoot = findProjectRoot();
  const dockerfile = fs.readFileSync(path.join(projectRoot, 'Dockerfile'), 'utf-8');
  const { stages, copies } = parseDockerfile(dockerfile);

  it('has builder and runner stages', () => {
    assert.ok(stages.includes('builder'), `expected a builder stage, got: ${stages.join(', ')}`);
    assert.ok(stages.includes('runner'), `expected a runner stage, got: ${stages.join(', ')}`);
  });

  for (const tree of CATALOG_TREES) {
    it(`builder COPYs ${tree}/ into /app/${tree}/`, () => {
      const hit = copies.find(
        (c) =>
          c.stage === 'builder' &&
          c.from === undefined &&
          c.sources.includes(`${tree}/`) &&
          (c.dest === `./${tree}/` || c.dest === './')
      );
      assert.ok(hit, `no builder-stage COPY of ${tree}/ found in the Dockerfile`);
    });

    it(`${tree}/ exists in the repo and holds manifests (the COPY is not empty)`, () => {
      const dir = path.join(projectRoot, tree);
      assert.ok(fs.existsSync(dir) && fs.statSync(dir).isDirectory(), `${tree}/ is missing from the repo`);
      assert.ok(countYamlFiles(dir) > 0, `${tree}/ holds no YAML manifests`);
    });
  }

  it('runner inherits the trees via COPY --from=builder /app', () => {
    const hit = copies.find(
      (c) => c.stage === 'runner' && c.from === 'builder' && c.sources.includes('/app')
    );
    assert.ok(hit, 'runner stage does not COPY /app from the builder — the catalog trees would never reach the running image');
  });

  it('compose bind-mounts every override dir (read-write: the app writes overrides)', () => {
    const compose = YAML.parse(
      fs.readFileSync(path.join(projectRoot, 'docker-compose.yaml'), 'utf-8')
    ) as { services?: Record<string, { volumes?: unknown[] }> };
    const volumes = compose.services?.['control-plane']?.volumes ?? [];
    const mounts = new Map<string, string>();
    for (const entry of volumes) {
      if (typeof entry === 'string') {
        const [source, target] = entry.split(':');
        if (source !== undefined && target !== undefined) mounts.set(source, target);
        continue;
      }
      // Long-syntax mounts (Batch E/E2: .env / .env.enabler are fail-fast
      // binds, not auto-created dirs) carry source/target as fields.
      const obj = entry as { source?: string; target?: string };
      if (typeof obj.source === 'string' && typeof obj.target === 'string') {
        mounts.set(obj.source, obj.target);
      }
    }
    for (const dir of OVERRIDE_DIRS) {
      assert.equal(
        mounts.get(`./${dir}`),
        `/app/${dir}`,
        `compose is missing the ./${dir} -> /app/${dir} mount`
      );
      // Override dirs stay SHORT syntax (read-write, auto-created): long
      // syntax with create_host_path: false would make a missing dir a
      // hard error at `up` time and break fresh checkouts (E1).
      const raw = volumes.find((v) => typeof v === 'string' && v.startsWith(`./${dir}:`));
      assert.ok(raw, `expected ./${dir} as a short-syntax bind mount, got long syntax`);
    }
  });

  it('.dockerignore keeps secrets and override dirs out of the image but not the catalog trees', () => {
    const lines = fs
      .readFileSync(path.join(projectRoot, '.dockerignore'), 'utf-8')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith('#'));
    for (const excluded of ['.secrets', '.vow', ...OVERRIDE_DIRS]) {
      assert.ok(lines.includes(excluded), `.dockerignore must exclude ${excluded}`);
    }
    for (const tree of CATALOG_TREES) {
      assert.ok(
        !lines.includes(tree) && !lines.includes(`${tree}/`) && !lines.some((line) => line === `**/${tree}`),
        `.dockerignore excludes ${tree} — the Dockerfile COPY of it would ship nothing`
      );
    }
  });
});
