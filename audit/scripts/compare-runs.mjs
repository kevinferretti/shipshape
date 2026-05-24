import path from 'node:path';
import { artifactsRoot, categories, pathExists, readJson, repoRoot, stableJson, writeJson } from './lib/common.mjs';

const baseline = await loadLatest('baseline');
const after = await loadLatest('after');
const comparisons = [];

for (const category of categories) {
  const baselineRun = findRun(category, baseline);
  const afterRun = findRun(category, after);
  if (!baselineRun || !afterRun) {
    comparisons.push({
      category,
      comparable: 'not_comparable',
      differences: ['Missing baseline or after run.'],
    });
    continue;
  }

  const differences = [];
  for (const field of ['audit_contract_hash', 'audit_harness_git_sha']) {
    if (baselineRun.manifest[field] !== afterRun.manifest[field]) {
      differences.push(`${field} differs`);
    }
  }
  for (const field of comparableContextFields(category, baselineRun, afterRun)) {
    const baselineValue = comparableContextValue(baselineRun, field);
    const afterValue = comparableContextValue(afterRun, field);
    if (stableJson(baselineValue ?? null) !== stableJson(afterValue ?? null)) {
      differences.push(`${field} differs`);
    }
  }

  comparisons.push({
    category,
    baseline_run: baselineRun.relativePath,
    after_run: afterRun.relativePath,
    comparable: differences.length === 0 ? 'comparable' : 'not_comparable',
    differences,
  });
}

const outputPath = path.join(artifactsRoot, 'comparability-summary.json');
await writeJson(outputPath, { generated_at: new Date().toISOString(), comparisons });
console.log(`Comparability summary written: ${path.relative(process.cwd(), outputPath)}`);

async function loadLatest(phase) {
  const phaseDir = path.join(artifactsRoot, phase);
  if (!(await pathExists(phaseDir))) return {};
  const fs = await import('node:fs/promises');
  const runs = {};
  for (const file of await fs.readdir(phaseDir)) {
    if (!/^latest-.*\.json$/.test(file)) continue;
    const pointer = await readJson(path.join(phaseDir, file));
    const runDir = path.join(repoRoot, pointer.path);
    const manifestPath = path.join(runDir, 'manifest.json');
    const requirementsPath = path.join(runDir, 'requirement-report.json');
    if (!(await pathExists(manifestPath))) continue;
    runs[pointer.suite] = {
      ...pointer,
      relativePath: pointer.path,
      manifest: await readJson(manifestPath),
      runContext: await readJsonIfExists(path.join(runDir, 'run-context.json')) || {},
      requirements: await readJson(requirementsPath),
    };
  }
  return runs;
}

async function readJsonIfExists(filePath) {
  return await pathExists(filePath) ? readJson(filePath) : null;
}

function findRun(category, runs) {
  const preferred = preferredSuiteForCategory(category);
  return runs[preferred] || Object.values(runs).find((run) =>
    (run.requirements.categories || []).some((item) => item.category === category)
  );
}

function preferredSuiteForCategory(category) {
  return {
    type_safety: 'static',
    bundle_size: 'bundle',
    api_response_time: 'api',
    database_query_efficiency: 'database',
    test_coverage_quality: 'tests',
    runtime_error_edge_case: 'runtime',
    accessibility_compliance: 'accessibility',
    security_audit: 'security',
  }[category];
}

function comparableContextFields(category, baselineRun, afterRun) {
  const suite = baselineRun?.suite || afterRun?.suite || preferredSuiteForCategory(category);
  const bySuite = {
    static: ['source_roots', 'source_scopes', 'typescript_projects', 'excluded_paths'],
    bundle: ['lockfile_hash', 'skip_build', 'build_commands'],
    api: [
      'api_base_url',
      'benchmark_tool',
      'selected_endpoints',
      'selected_endpoint_paths',
      'benchmark_settings',
      'seed_dataset',
      'database_target',
      'migration_hash',
      'authenticated_user',
      'environment',
    ],
    database: [
      'selected_routes',
      'migration_hash',
      'database_target',
      'api_base_url',
      'seed_dataset_checksum',
      'row_count_snapshot',
      'query_logging_settings',
      'database_server_settings',
    ],
    tests: [
      'lockfile_hash',
      'test_database_target',
      'repeated_runs_per_suite',
      'coverage_scope',
      'test_command_matrix_hash',
      'test_config_hash',
      'e2e_config_hash',
      'critical_flow_map_hash',
      'playwright_workers',
      'playwright_retries',
      'e2e_included',
    ],
    runtime: ['web_base_url', 'api_base_url', 'selected_routes'],
    accessibility: [
      'web_base_url',
      'api_base_url',
      'selected_routes',
      'selected_route_templates',
      'resolved_route_parameters',
      'accessibility_sample_hash',
      'accessibility_run_settings',
    ],
    security: ['api_base_url', 'lockfile_hash', 'authenticated_probe_user_present', 'member_probe_user_present'],
  };
  return bySuite[suite] || [];
}

function comparableContextValue(run, field) {
  if (!run) return null;
  if (Object.hasOwn(run.runContext || {}, field)) return run.runContext[field];
  if (Object.hasOwn(run.manifest || {}, field)) return run.manifest[field];

  if (field === 'api_base_url') {
    return run.manifest?.environment?.api_base_url ?? run.manifest?.benchmark_settings?.base_url ?? null;
  }
  if (field === 'web_base_url') return run.manifest?.environment?.web_base_url ?? null;

  return null;
}
