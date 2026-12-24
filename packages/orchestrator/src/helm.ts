import * as fs from 'node:fs';
import * as path from 'node:path';
import YAML from 'yaml';
import { processManager, assertCommandSuccess, type TaskRun } from './executor.js';
import { loadProjectConfig, getChartsDirectory } from './config.js';
import type { AppCategory } from './registry.js';

import { execFileAsync, ExecArgvError, assertK8sLabel, assertK8sObjectName } from './exec-argv.js';

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// One row of `helm list -o json` output.
interface HelmReleaseEntry {
  name?: string;
  namespace?: string;
  revision?: string | number;
  updated?: string;
  status?: string;
  chart?: string;
  app_version?: string;
}

export interface HelmReleaseInfo {
  name: string;
  namespace: string;
  revision: string;
  updated: string;
  status: string;
  chart: string;
  appVersion: string;
}

export interface LocalChartDefinition {
  id: string;
  name: string;
  version: string;
  appVersion?: string;
  description: string;
  category: AppCategory;
  icon?: string;
  home?: string;
  sources?: string[];
  keywords?: string[];
  dependencies?: Array<{ name: string; version: string; repository?: string }>;
  maintainers?: Array<{ name: string; email?: string }>;
  chartPath: string;
  relPath: string;
  hasValues: boolean;
  hasTemplates: boolean;
  templateCount: number;
  valid: boolean;
  error?: string;
  enablerVar: string;
  isLocalChart: true;
}

export interface LocalChartDetail extends LocalChartDefinition {
  rawChartYaml: string;
  rawValuesYaml: string;
  templates: Array<{ name: string; path: string; content?: string }>;
  readme?: string;
}

/**
 * Lists all active Helm releases across all namespaces in the current cluster.
 *
 * Q8: argv form through the task executor (validator + task log) instead
 * of a raw shell string — and a failed `helm list` now THROWS instead of
 * silently returning `[]`: with no cluster there are no releases to
 * list, and callers must see the error, not an empty page (studio
 * wiring: no-cluster default is error/unavailable, never fabricated data).
 */
export async function listHelmReleases(): Promise<HelmReleaseInfo[]> {
  const result = await processManager.runCommandAndWait('helm', ['list', '-A', '-o', 'json'], {
    cwd: process.cwd(),
  });
  assertCommandSuccess(result, 'helm list -A -o json');
  const parsed: HelmReleaseEntry[] = JSON.parse(result.stdout);
  if (!Array.isArray(parsed)) return [];

  return parsed.map((item) => ({
    name: item.name || '',
    namespace: item.namespace || '',
    revision: String(item.revision || '1'),
    updated: item.updated || '',
    status: item.status || 'unknown',
    chart: item.chart || '',
    appVersion: item.app_version || '',
  }));
}

/**
 * Retrieves the user-supplied values for a deployed Helm release
 */
export async function getHelmReleaseValues(name: string, namespace: string): Promise<string> {
  try {
    const { stdout } = await execFileAsync('helm', ['get', 'values', name, '-n', namespace, '-a']);
    return stdout;
  } catch (err) {
    return `# Failed to retrieve values: ${errorMessage(err)}`;
  }
}

/**
 * Scans a directory and parses a single chart if Chart.yaml is present
 */
function parseChartDirectory(chartDir: string, projectRoot: string): LocalChartDefinition | null {
  const chartYamlPath = fs.existsSync(path.join(chartDir, 'Chart.yaml'))
    ? path.join(chartDir, 'Chart.yaml')
    : fs.existsSync(path.join(chartDir, 'Chart.yml'))
    ? path.join(chartDir, 'Chart.yml')
    : null;

  if (!chartYamlPath) return null;

  try {
    const rawContent = fs.readFileSync(chartYamlPath, 'utf-8');
    const parsed = (YAML.parse(rawContent) || {}) as Record<string, unknown>;

    const folderName = path.basename(chartDir);
    const chartName = String(parsed.name || folderName);
    const rawId = chartName.toLowerCase().replace(/[^a-z0-9-]/g, '-');
    let start = 0;
    while (start < rawId.length && rawId.charCodeAt(start) === 45 /* '-' */) start++;
    let end = rawId.length;
    while (end > start && rawId.charCodeAt(end - 1) === 45 /* '-' */) end--;
    const id = rawId.slice(start, end) || folderName;

    const valuesPath = fs.existsSync(path.join(chartDir, 'values.yaml'))
      ? path.join(chartDir, 'values.yaml')
      : fs.existsSync(path.join(chartDir, 'values.yml'))
      ? path.join(chartDir, 'values.yml')
      : null;

    const templatesDir = path.join(chartDir, 'templates');
    let templateCount = 0;
    if (fs.existsSync(templatesDir) && fs.statSync(templatesDir).isDirectory()) {
      templateCount = fs
        .readdirSync(templatesDir)
        .filter((f) => f.endsWith('.yaml') || f.endsWith('.yml') || f.endsWith('.tpl') || f === 'NOTES.txt')
        .length;
    }

    const relPath = path.relative(projectRoot, chartDir);
    const enablerVar = `THIS_${id.toUpperCase().replace(/-/g, '_')}_ENABLED`;

    return {
      id,
      name: chartName,
      version: String(parsed.version || '0.1.0'),
      appVersion: parsed.appVersion ? String(parsed.appVersion) : undefined,
      description: typeof parsed.description === 'string' && parsed.description ? parsed.description : `Local Helm chart (${chartName})`,
      category: 'Custom & Local Charts',
      icon: typeof parsed.icon === 'string' && parsed.icon ? parsed.icon : 'Ship',
      home: typeof parsed.home === 'string' ? parsed.home : undefined,
      sources: Array.isArray(parsed.sources) ? parsed.sources : undefined,
      keywords: Array.isArray(parsed.keywords) ? parsed.keywords : [],
      dependencies: Array.isArray(parsed.dependencies) ? parsed.dependencies : [],
      maintainers: Array.isArray(parsed.maintainers) ? parsed.maintainers : [],
      chartPath: chartDir,
      relPath: relPath || '.',
      hasValues: Boolean(valuesPath),
      hasTemplates: templateCount > 0,
      templateCount,
      valid: Boolean(parsed.name && parsed.version),
      enablerVar,
      isLocalChart: true,
    };
  } catch (err) {
    const folderName = path.basename(chartDir);
    return {
      id: folderName,
      name: folderName,
      version: '0.0.0',
      description: `Invalid Chart.yaml: ${errorMessage(err)}`,
      category: 'Custom & Local Charts',
      icon: 'AlertCircle',
      chartPath: chartDir,
      relPath: path.relative(projectRoot, chartDir),
      hasValues: false,
      hasTemplates: false,
      templateCount: 0,
      valid: false,
      error: errorMessage(err),
      enablerVar: `THIS_${folderName.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_ENABLED`,
      isLocalChart: true,
    };
  }
}

/**
 * Lists all local charts in the configured charts directory (or custom path)
 */
export function listLocalCharts(projectRoot: string, customDir?: string): LocalChartDefinition[] {
  const dirsToScan: string[] = [];

  if (customDir && customDir.trim()) {
    const trimmed = customDir.trim();
    dirsToScan.push(path.isAbsolute(trimmed) ? trimmed : path.resolve(projectRoot, trimmed));
  } else {
    const configured = getChartsDirectory(projectRoot);
    if (configured) dirsToScan.push(configured);
    const defaultCharts = path.resolve(projectRoot, 'charts');
    if (!dirsToScan.includes(defaultCharts)) dirsToScan.push(defaultCharts);
    const exampleCharts = path.resolve(projectRoot, 'example.charts');
    if (!dirsToScan.includes(exampleCharts)) dirsToScan.push(exampleCharts);
  }

  const chartMap = new Map<string, LocalChartDefinition>();

  for (const dir of dirsToScan) {
    if (!fs.existsSync(dir)) continue;
    const stat = fs.statSync(dir);
    if (!stat.isDirectory()) continue;

    // Check if dir itself is a chart
    const singleChart = parseChartDirectory(dir, projectRoot);
    if (singleChart && singleChart.valid) {
      if (!chartMap.has(singleChart.id)) chartMap.set(singleChart.id, singleChart);
      continue;
    }

    // Scan subdirectories
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory() && !entry.name.startsWith('.')) {
        const subPath = path.join(dir, entry.name);
        const chart = parseChartDirectory(subPath, projectRoot);
        if (chart && !chartMap.has(chart.id)) {
          chartMap.set(chart.id, chart);
        }
      }
    }
  }

  return Array.from(chartMap.values()).sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Retrieves full details for a local chart, including values.yaml and templates
 */
export function getLocalChartDetail(
  projectRoot: string,
  chartId: string,
  customDir?: string
): LocalChartDetail | null {
  const charts = listLocalCharts(projectRoot, customDir);
  const chart = charts.find((c) => c.id === chartId || c.name === chartId || path.basename(c.chartPath) === chartId);
  if (!chart) return null;

  const chartDir = chart.chartPath;
  const chartYamlPath = fs.existsSync(path.join(chartDir, 'Chart.yaml'))
    ? path.join(chartDir, 'Chart.yaml')
    : path.join(chartDir, 'Chart.yml');
  const rawChartYaml = fs.existsSync(chartYamlPath) ? fs.readFileSync(chartYamlPath, 'utf-8') : '';

  const valuesPath = fs.existsSync(path.join(chartDir, 'values.yaml'))
    ? path.join(chartDir, 'values.yaml')
    : path.join(chartDir, 'values.yml');
  const rawValuesYaml = valuesPath && fs.existsSync(valuesPath) ? fs.readFileSync(valuesPath, 'utf-8') : '';

  const readmePath = path.join(chartDir, 'README.md');
  const readme = fs.existsSync(readmePath) ? fs.readFileSync(readmePath, 'utf-8') : undefined;

  const templatesDir = path.join(chartDir, 'templates');
  const templates: Array<{ name: string; path: string; content?: string }> = [];

  if (fs.existsSync(templatesDir) && fs.statSync(templatesDir).isDirectory()) {
    const files = fs.readdirSync(templatesDir);
    for (const f of files) {
      const fullPath = path.join(templatesDir, f);
      if (fs.statSync(fullPath).isFile()) {
        try {
          const content = fs.readFileSync(fullPath, 'utf-8');
          templates.push({ name: f, path: path.relative(projectRoot, fullPath), content });
        } catch {
          templates.push({ name: f, path: path.relative(projectRoot, fullPath) });
        }
      }
    }
  }

  return {
    ...chart,
    rawChartYaml,
    rawValuesYaml,
    templates,
    readme,
  };
}

/**
 * Installs or upgrades a local chart using the Helm CLI via processManager
 */
export function installLocalChart(
  projectRoot: string,
  chartId: string,
  options: {
    namespace?: string;
    releaseName?: string;
    valuesYaml?: string;
    wait?: boolean;
    timeout?: string;
    set?: Record<string, string>;
    domain?: string;
    ingressHostKey?: string;
    customDir?: string;
  } = {}
): TaskRun {
  const chartDetail = getLocalChartDetail(projectRoot, chartId, options.customDir);
  if (!chartDetail) {
    throw new Error(`Local chart '${chartId}' not found`);
  }

  const config = loadProjectConfig(projectRoot);
  // Positional release/namespace args: a dash-led value would be re-read
  // as a helm flag (`helm uninstall --help` exits 0 → task `completed`).
  const releaseName = assertK8sObjectName(options.releaseName || chartDetail.id, 'release name');
  const namespace = assertK8sLabel(
    options.namespace || config.cluster.namespace || 'default',
    'namespace'
  );
  const timeout = options.timeout || config.raw['THIS_HELM_TIMEOUT'] || '15m0s';

  const args: string[] = [
    'upgrade',
    '--install',
    releaseName,
    chartDetail.chartPath,
    '--namespace',
    namespace,
    '--create-namespace',
    '--timeout',
    timeout,
  ];

  if (options.wait !== false) {
    // Helm 4: bare --wait selects the kstatus "watcher" strategy, which
    // is stricter than Helm 3's polling (it can wait on resources whose
    // status kstatus cannot assess until --timeout, 15m by default
    // here and 5m at the runner/ingress call sites). Pin the legacy
    // strategy so this major bump preserves the proven readiness
    // semantics; revisit watcher after a live-cluster trial against
    // the catalog. The same pin is applied at every other orchestrator
    // helm-upgrade call site (app-deployer, ingress, storage,
    // waffle/runner, bringup).
    args.push('--wait=legacy');
  }

  if (options.valuesYaml && options.valuesYaml.trim()) {
    const cacheDir = path.join(projectRoot, '.vow-cache', 'helm');
    if (!fs.existsSync(cacheDir)) {
      fs.mkdirSync(cacheDir, { recursive: true });
    }
    const valuesFile = path.join(cacheDir, `${releaseName}-values.yaml`);
    fs.writeFileSync(valuesFile, options.valuesYaml, 'utf-8');
    args.push('-f', valuesFile);
  }

  // Domain injection for ingress routing
  const targetDomain = options.domain || config.cluster.appDomains?.[chartId] || config.cluster.appDomains?.[releaseName];
  if (targetDomain) {
    const hostKey = options.ingressHostKey || 'ingress.host';
    if (!options.set || (!options.set[hostKey] && !options.set['ingress.host'] && !options.set['ingress.hosts[0].host'])) {
      args.push('--set', `${hostKey}=${targetDomain}`);
    }
  }

  if (options.set) {
    for (const [k, v] of Object.entries(options.set)) {
      args.push('--set', `${k}=${v}`);
    }
  }

  return processManager.runCommand('helm', args, {
    cwd: projectRoot, cwdRoot: projectRoot,
    env: config.raw,
  });
}

/**
 * Uninstalls a deployed Helm release
 */
export function uninstallLocalChart(
  projectRoot: string,
  releaseName: string,
  namespace: string = 'default'
): TaskRun {
  const config = loadProjectConfig(projectRoot);
  return processManager.runCommand(
    'helm',
    [
      'uninstall',
      assertK8sObjectName(releaseName, 'release name'),
      '--namespace',
      assertK8sLabel(namespace, 'namespace'),
    ],
    {
      cwd: projectRoot, cwdRoot: projectRoot,
      env: config.raw,
    }
  );
}

/**
 * Runs `helm lint` against a local chart
 */
export async function lintLocalChart(
  projectRoot: string,
  chartId: string,
  customDir?: string
): Promise<{ valid: boolean; output: string }> {
  const chartDetail = getLocalChartDetail(projectRoot, chartId, customDir);
  if (!chartDetail) {
    return { valid: false, output: `Local chart '${chartId}' not found` };
  }

  try {
    const { stdout, stderr } = await execFileAsync('helm', ['lint', chartDetail.chartPath]);
    return {
      valid: true,
      output: (stdout + '\n' + stderr).trim(),
    };
  } catch (err) {
    // execFileAsync failures are ExecArgvError (stdout/stderr attached).
    // The expression shape (including its || grouping) is preserved.
    const execErr = err instanceof ExecArgvError ? err : null;
    return {
      valid: false,
      output: (execErr?.stdout || '' + '\n' + (execErr?.stderr || errorMessage(err))).trim(),
    };
  }
}

/**
 * Renders Kubernetes manifests from a local chart using `helm template`
 */
export async function templateLocalChart(
  projectRoot: string,
  chartId: string,
  options: {
    namespace?: string;
    releaseName?: string;
    valuesYaml?: string;
    customDir?: string;
    domain?: string;
    ingressHostKey?: string;
    set?: Record<string, string>;
  } = {}
): Promise<string> {
  const chartDetail = getLocalChartDetail(projectRoot, chartId, options.customDir);
  if (!chartDetail) {
    throw new Error(`Local chart '${chartId}' not found`);
  }

  const config = loadProjectConfig(projectRoot);
  const releaseName = options.releaseName || chartDetail.id;
  const namespace = options.namespace || 'default';

  const valuesArgs: string[] = [];
  if (options.valuesYaml && options.valuesYaml.trim()) {
    const cacheDir = path.join(projectRoot, '.vow-cache', 'helm');
    if (!fs.existsSync(cacheDir)) {
      fs.mkdirSync(cacheDir, { recursive: true });
    }
    const valuesFile = path.join(cacheDir, `temp-${chartId}-values.yaml`);
    fs.writeFileSync(valuesFile, options.valuesYaml, 'utf-8');
    valuesArgs.push('-f', valuesFile);
  }

  const setArgs: string[] = [];
  const pushSet = (kv: string) => setArgs.push('--set', kv);
  const targetDomain = options.domain || config.cluster.appDomains?.[chartId] || config.cluster.appDomains?.[releaseName];
  if (targetDomain) {
    const hostKey = options.ingressHostKey || 'ingress.host';
    if (!options.set || (!options.set[hostKey] && !options.set['ingress.host'] && !options.set['ingress.hosts[0].host'])) {
      pushSet(`${hostKey}=${targetDomain}`);
    }
  }

  if (options.set) {
    for (const [k, v] of Object.entries(options.set)) {
      pushSet(`${k}=${v}`);
    }
  }

  try {
    const { stdout } = await execFileAsync('helm', [
      'template', releaseName, chartDetail.chartPath, '--namespace', namespace, ...valuesArgs, ...setArgs,
    ]);
    return stdout;
  } catch (err) {
    const stderr = err instanceof ExecArgvError ? err.stderr : '';
    throw new Error(`Helm template failed: ${errorMessage(err)}\n${stderr}`, { cause: err });
  }
}
