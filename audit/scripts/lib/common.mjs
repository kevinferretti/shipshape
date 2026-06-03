import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const auditRoot = path.resolve(__dirname, '../..');
export const repoRoot = path.resolve(auditRoot, '..');
export const artifactsRoot = path.join(auditRoot, 'artifacts');
export const contractPath = path.join(auditRoot, 'audit-contract.yml');

export const categories = [
  'type_safety',
  'bundle_size',
  'api_response_time',
  'database_query_efficiency',
  'test_coverage_quality',
  'runtime_error_edge_case',
  'accessibility_compliance',
  'security_audit',
];

export async function pathExists(filePath) {
  try {
    await fsp.access(filePath);
    return true;
  } catch {
    return false;
  }
}

export async function ensureDir(dirPath) {
  await fsp.mkdir(dirPath, { recursive: true });
}

export async function readText(filePath) {
  return fsp.readFile(filePath, 'utf8');
}

export async function writeText(filePath, content) {
  await ensureDir(path.dirname(filePath));
  await fsp.writeFile(filePath, content);
}

export async function readJson(filePath) {
  return JSON.parse(await readText(filePath));
}

export async function writeJson(filePath, value) {
  await writeText(filePath, `${stableJson(value)}\n`);
}

export function stableJson(value) {
  return JSON.stringify(sortKeys(value), null, 2);
}

function sortKeys(value) {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, nested]) => [key, sortKeys(nested)])
  );
}

export function hashString(content) {
  return crypto.createHash('sha256').update(content).digest('hex');
}

export async function hashFile(filePath) {
  if (!(await pathExists(filePath))) return null;
  return hashString(await fsp.readFile(filePath));
}

export async function hashManyFiles(paths) {
  const hash = crypto.createHash('sha256');
  for (const filePath of paths.sort()) {
    if (!(await pathExists(filePath))) continue;
    hash.update(path.relative(repoRoot, filePath));
    hash.update(await fsp.readFile(filePath));
  }
  return hash.digest('hex');
}

export function runCommand(command, args = [], options = {}) {
  const useShell = options.shell ?? process.platform === 'win32';
  const timeoutMs = options.timeoutMs || 0;
  const timeoutWrapper = buildTimeoutWrapper(command, args, { timeoutMs, useShell });
  const executable = useShell ? command : resolveExecutable(command);
  const spawnCommand = timeoutWrapper?.command ?? (
    useShell && process.platform === 'win32'
      ? [command, ...args].map(quoteForCmd).join(' ')
      : executable
  );
  const spawnArgs = timeoutWrapper?.args ?? (useShell && process.platform === 'win32' ? [] : args);
  const result = spawnSync(spawnCommand, spawnArgs, {
    cwd: options.cwd || repoRoot,
    env: { ...process.env, ...(options.env || {}) },
    encoding: 'utf8',
    maxBuffer: options.maxBuffer || 25 * 1024 * 1024,
    shell: timeoutWrapper ? false : useShell,
    timeout: timeoutWrapper ? undefined : timeoutMs || undefined,
  });
  const timedOut = result.error?.code === 'ETIMEDOUT' || Boolean(
    timeoutWrapper && [124, 137].includes(result.status)
  );

  return {
    command: [command, ...args].join(' '),
    cwd: options.cwd || repoRoot,
    status: result.status,
    signal: result.signal,
    timeout_ms: timeoutMs || null,
    timed_out: timedOut,
    stdout: result.stdout || '',
    stderr: result.stderr || '',
    ok: result.status === 0,
    error: result.error ? String(result.error.message || result.error) : null,
  };
}

function buildTimeoutWrapper(command, args, { timeoutMs, useShell }) {
  if (!timeoutMs || useShell || process.platform === 'win32') return null;
  return {
    command: 'timeout',
    args: [
      '--kill-after=10s',
      `${Math.ceil(timeoutMs / 1000)}s`,
      resolveExecutable(command),
      ...args,
    ],
  };
}

function quoteForCmd(value) {
  const text = String(value);
  if (/^[A-Za-z0-9_:/\\.@=-]+$/.test(text)) return text;
  return `"${text.replaceAll('"', '\\"')}"`;
}

function resolveExecutable(command) {
  if (process.platform !== 'win32') return command;
  if (path.extname(command)) return command;
  if (['git', 'docker', 'node', 'psql'].includes(command)) return command;
  return `${command}.cmd`;
}

export function commandVersion(command, args = ['--version']) {
  const result = runCommand(command, args, { maxBuffer: 1024 * 1024 });
  if (!result.ok) return { available: false, value: null, error: firstLine(result.stderr || result.error || result.stdout) };
  return { available: true, value: firstLine(result.stdout || result.stderr), error: null };
}

export function getDatabaseSslConfig() {
  const mode = (process.env.PGSSLMODE ?? process.env.DATABASE_SSL ?? '').trim().toLowerCase();
  const disabledValues = new Set(['0', 'false', 'no', 'off', 'disable', 'disabled']);
  const insecureTlsValues = new Set(['1', 'true', 'yes', 'on', 'require', 'prefer']);
  const verifiedTlsValues = new Set(['verify-ca', 'verify-full']);

  if (disabledValues.has(mode)) return false;
  if (insecureTlsValues.has(mode)) return { rejectUnauthorized: false };
  if (verifiedTlsValues.has(mode)) return { rejectUnauthorized: true };

  return process.env.NODE_ENV === 'production' ? { rejectUnauthorized: false } : false;
}

export function firstLine(value) {
  return String(value || '').split(/\r?\n/).find(Boolean) || '';
}

export function getArg(name, fallback = undefined) {
  const index = process.argv.indexOf(`--${name}`);
  if (index === -1) return fallback;
  return process.argv[index + 1] ?? fallback;
}

export function hasFlag(name) {
  return process.argv.includes(`--${name}`);
}

export async function getGitInfo() {
  const sha = runCommand('git', ['rev-parse', 'HEAD']);
  const branch = runCommand('git', ['branch', '--show-current']);
  const status = runCommand('git', ['status', '--short']);
  return {
    sha: sha.ok ? firstLine(sha.stdout) : null,
    branch: branch.ok ? firstLine(branch.stdout) : null,
    dirty: status.ok ? status.stdout.trim().length > 0 : null,
    status_short: status.ok ? status.stdout.trim().split(/\r?\n/).filter(Boolean) : [],
  };
}

export async function getToolVersions() {
  return {
    node: { available: true, value: process.version, error: null },
    pnpm: commandVersion('pnpm', ['-v']),
    typescript: commandVersion('pnpm', ['exec', 'tsc', '-v']),
    docker: commandVersion('docker', ['--version']),
    docker_compose: commandVersion('docker', ['compose', 'version']),
    postgres_client: commandVersion('psql', ['--version']),
  };
}

export async function createRun(phase, suite) {
  const git = await getGitInfo();
  const shortSha = git.sha ? git.sha.slice(0, 8) : 'nogitsha';
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const runId = `${suite}-${timestamp}-${shortSha}`;
  const runDir = path.join(artifactsRoot, phase, runId);
  await ensureDir(runDir);
  await ensureDir(path.join(artifactsRoot, phase));
  await writeJson(path.join(artifactsRoot, phase, `latest-${suite}.json`), {
    run_id: runId,
    suite,
    phase,
    path: path.relative(repoRoot, runDir).replaceAll(path.sep, '/'),
    created_at: new Date().toISOString(),
  });
  return { runId, runDir, git };
}

export async function buildManifest({ phase, suite, runId, git, extra = {} }) {
  const contract = await readText(contractPath);
  const measurementIdentity = await readMeasurementIdentity();

  return {
    run_id: runId,
    phase,
    suite,
    timestamp: new Date().toISOString(),
    git_sha: git.sha,
    branch: git.branch,
    dirty_worktree: git.dirty,
    audit_contract_version: readContractVersion(contract),
    audit_contract_hash: hashString(contract),
    ...(measurementIdentity ? {
      product_git_sha: measurementIdentity.product_under_test_sha ?? git.sha,
      audit_harness_git_sha: measurementIdentity.harness_sha ?? git.sha,
      measurement_role: measurementIdentity.role ?? null,
      measurement_identity: measurementIdentity,
    } : {}),
    tool_versions: await getToolVersions(),
    ...extra,
  };
}

async function readMeasurementIdentity() {
  const measurementPath = path.join(auditRoot, 'comparison-manifest.json');
  if (!(await pathExists(measurementPath))) return null;
  return readJson(measurementPath);
}

export async function buildRunContext({
  selectedRoutes = [],
  selectedEndpoints = [],
  benchmarkSettings = {},
  seedDataset = null,
  includeLockfileHash = false,
  includeMigrationHash = false,
  includeEnvironment = false,
  includeFeatureFlags = false,
  extra = {},
} = {}) {
  const context = {
    run_context_schema_version: 1,
    ...extra,
  };

  if (includeLockfileHash) {
    context.lockfile_hash = await hashFile(path.join(repoRoot, 'pnpm-lock.yaml'));
  }

  if (includeMigrationHash) {
    const migrationFiles = await listFiles(path.join(repoRoot, 'api/src/db/migrations'), ['.sql']);
    context.migration_hash = await hashManyFiles([path.join(repoRoot, 'api/src/db/schema.sql'), ...migrationFiles]);
  }

  if (selectedRoutes.length > 0) context.selected_routes = selectedRoutes;
  if (selectedEndpoints.length > 0) context.selected_endpoints = selectedEndpoints;
  if (Object.keys(benchmarkSettings).length > 0) context.benchmark_settings = benchmarkSettings;
  if (seedDataset) context.seed_dataset = seedDataset;
  if (includeFeatureFlags) context.feature_flags = summarizeFeatureFlags();
  if (includeEnvironment) context.environment = summarizeEnvironment();

  return context;
}

function readContractVersion(contract) {
  const match = contract.match(/^version:\s*([^\s]+)/m);
  return match ? match[1] : null;
}

function summarizeFeatureFlags() {
  return Object.fromEntries(
    Object.entries(process.env)
      .filter(([key]) => key.startsWith('SHIP_') || key.startsWith('VITE_') || key.startsWith('AUDIT_'))
      .map(([key, value]) => [key, value ? '<present>' : '<empty>'])
      .sort(([a], [b]) => a.localeCompare(b))
  );
}

function summarizeEnvironment() {
  const cpus = os.cpus();
  const cpuModels = Array.from(new Set(cpus.map((cpu) => cpu.model))).sort();
  return {
    database_url_present: Boolean(process.env.DATABASE_URL),
    node_env: process.env.NODE_ENV || null,
    api_base_url: process.env.AUDIT_API_BASE_URL || 'http://localhost:3000',
    web_base_url: process.env.AUDIT_WEB_BASE_URL || 'http://localhost:5173',
    node_version: process.version,
    platform: process.platform,
    arch: process.arch,
    ci: Boolean(process.env.CI),
    hardware: {
      hostname_hash: hashString(os.hostname()),
      cpu_count: cpus.length,
      cpu_model_hash: hashString(cpuModels.join('|')),
      total_memory_mb: Math.round(os.totalmem() / 1024 / 1024),
    },
  };
}

export async function writeStandardRunFiles({ runDir, manifest, runContext = null, metrics, requirementReport, methodology, comparabilityReport = null }) {
  await writeJson(path.join(runDir, 'manifest.json'), manifest);
  await writeJson(path.join(runDir, 'run-context.json'), runContext || { run_context_schema_version: 1 });
  await writeJson(path.join(runDir, 'metrics.json'), metrics);
  await writeJson(path.join(runDir, 'requirement-report.json'), requirementReport);
  await writeJson(path.join(runDir, 'comparability-report.json'), comparabilityReport || baselineComparability(manifest));
  await writeText(path.join(runDir, 'methodology.md'), methodology);
  await writeArtifactIndex(runDir);
}

export function baselineComparability(manifest) {
  return {
    suite: manifest.suite,
    phase: manifest.phase,
    comparable: manifest.phase === 'baseline' ? 'baseline-only' : 'not_compared',
    differences: [],
    notes: manifest.phase === 'baseline'
      ? ['Baseline run establishes the comparison anchor.']
      : ['Run was created without an explicit baseline comparison.'],
  };
}

export async function writeArtifactIndex(runDir) {
  const files = await listFiles(runDir);
  const entries = [];
  for (const filePath of files.sort()) {
    const relative = path.relative(runDir, filePath).replaceAll(path.sep, '/');
    if (relative === 'artifact-index.json') continue;
    const stat = await fsp.stat(filePath);
    entries.push({
      path: relative,
      sha256: await hashFile(filePath),
      size_bytes: stat.size,
      retention_class: relative.endsWith('.md') || relative.endsWith('metrics.json') ? 'long' : 'medium',
      suite_owner: path.basename(runDir).split('-')[0],
      redaction_status: 'sanitized',
    });
  }
  await writeJson(path.join(runDir, 'artifact-index.json'), { artifacts: entries });
}

export async function listFiles(root, extensions = null) {
  if (!(await pathExists(root))) return [];
  const output = [];
  const skipDirs = new Set(['.git', 'node_modules', 'dist', 'build', 'coverage', '.turbo', '.next']);

  async function walk(dir) {
    const entries = await fsp.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const filePath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (skipDirs.has(entry.name)) continue;
        if (filePath.includes(`${path.sep}audit${path.sep}artifacts${path.sep}`)) continue;
        await walk(filePath);
      } else if (!extensions || extensions.includes(path.extname(entry.name))) {
        output.push(filePath);
      }
    }
  }

  await walk(root);
  return output;
}

export async function collectSourceFiles() {
  const roots = ['web/src', 'api/src', 'shared/src'].map((item) => path.join(repoRoot, item));
  const files = [];
  for (const root of roots) {
    files.push(...await listFiles(root, ['.ts', '.tsx']));
  }
  return files.filter((filePath) => !filePath.endsWith('.d.ts'));
}

export function sourceScopeForFile(filePath) {
  const rel = path.relative(repoRoot, filePath).replaceAll(path.sep, '/');
  if (
    /(^|\/)__tests__\//.test(rel) ||
    /\.(?:test|spec)\.(?:ts|tsx)$/.test(rel)
  ) {
    return 'test_source';
  }
  if (/^(api|web|shared)\/src\/test\//.test(rel)) {
    return 'test_support_source';
  }
  return 'runtime_source';
}

export function stripCommentsAndStrings(source) {
  let output = '';
  let i = 0;
  let state = 'code';
  let quote = '';

  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];

    if (state === 'code') {
      if (ch === '/' && next === '/') {
        state = 'lineComment';
        output += '  ';
        i += 2;
        continue;
      }
      if (ch === '/' && next === '*') {
        state = 'blockComment';
        output += '  ';
        i += 2;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === '`') {
        state = 'string';
        quote = ch;
        output += ' ';
        i += 1;
        continue;
      }
      output += ch;
      i += 1;
      continue;
    }

    if (state === 'lineComment') {
      if (ch === '\n') {
        output += '\n';
        state = 'code';
      } else {
        output += ' ';
      }
      i += 1;
      continue;
    }

    if (state === 'blockComment') {
      if (ch === '*' && next === '/') {
        output += '  ';
        i += 2;
        state = 'code';
      } else {
        output += ch === '\n' ? '\n' : ' ';
        i += 1;
      }
      continue;
    }

    if (state === 'string') {
      if (ch === '\\') {
        output += '  ';
        i += 2;
        continue;
      }
      if (ch === quote) {
        output += ' ';
        i += 1;
        state = 'code';
      } else {
        output += ch === '\n' ? '\n' : ' ';
        i += 1;
      }
    }
  }

  return output;
}

export function countMatches(text, regex) {
  return Array.from(text.matchAll(regex)).length;
}

export function percentile(values, pct) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.ceil((pct / 100) * sorted.length) - 1;
  return sorted[Math.max(0, Math.min(sorted.length - 1, index))];
}

export async function dirSizeBytes(root) {
  let total = 0;
  if (!(await pathExists(root))) return null;

  async function walk(current) {
    const stat = await fsp.stat(current);
    if (!stat.isDirectory()) {
      total += stat.size;
      return;
    }
    const entries = await fsp.readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name === '.git' || entry.name === 'node_modules') continue;
      await walk(path.join(current, entry.name));
    }
  }

  await walk(root);
  return total;
}

export async function gzipSizeBytes(filePath) {
  return zlib.gzipSync(await fsp.readFile(filePath)).length;
}

export function formatKb(bytes) {
  return Math.round((bytes / 1024) * 10) / 10;
}

export function categoryRequirementReport(category, status, values = {}, missing = []) {
  return {
    category,
    status,
    values,
    missing_fields: missing,
  };
}

export function describeError(error) {
  if (!error) return 'unknown error';
  if (error.errors && Array.isArray(error.errors)) {
    const nested = error.errors.map((item) => describeError(item)).join('; ');
    return `${error.name || 'AggregateError'}: ${nested}`;
  }
  const parts = [];
  if (error.name) parts.push(error.name);
  if (error.code) parts.push(error.code);
  if (error.address || error.port) parts.push(`${error.address || 'unknown'}:${error.port || 'unknown'}`);
  if (error.message) parts.push(error.message);
  if (error.cause) parts.push(`cause=${describeError(error.cause)}`);
  return stripAnsi(parts.length > 0 ? parts.join(' ') : String(error));
}

function stripAnsi(value) {
  return String(value).replace(/\u001b\[[0-9;]*m/g, '');
}
