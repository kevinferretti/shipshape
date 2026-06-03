import path from 'node:path';
import {
  artifactsRoot,
  buildManifest,
  buildRunContext,
  categoryRequirementReport,
  createRun,
  getArg,
  hasFlag,
  pathExists,
  readJson,
  repoRoot,
  runCommand,
  writeJson,
  writeStandardRunFiles,
} from './lib/common.mjs';

const phase = getArg('phase', 'baseline');
const budgetsPath = path.resolve(getArg('budgets', path.join(repoRoot, 'audit/prd-performance-budgets.json')));
const allowStale = hasFlag('allow-stale') || process.env.AUDIT_PRD_PERFORMANCE_ALLOW_STALE === 'true';
const allowIncomplete = hasFlag('allow-incomplete') || process.env.AUDIT_ALLOW_INCOMPLETE === '1' || process.env.AUDIT_ALLOW_INCOMPLETE === 'true';
const requiredSuites = ['api', 'bundle', 'database', 'tests'];
const suite = 'prd-performance';
const { runId, runDir, git } = await createRun(phase, suite);
const budgets = await readJson(budgetsPath);
const regressionMultiplier = 1 + Number(budgets.regression_budget_percent ?? 10) / 100;
const loadedRuns = {};
const checks = [];

for (const requiredSuite of requiredSuites) {
  loadedRuns[requiredSuite] = await loadLatestRun(phase, requiredSuite);
}

checkRequiredRuns();
checkCurrentHead();
checkApiLatency();
checkBundleSize();
checkDatabaseQueries();
checkTests();

const failedChecks = checks.filter((check) => check.status !== 'pass');
const metrics = {
  status: failedChecks.length === 0 ? 'complete' : 'incomplete',
  missing_fields: failedChecks.map((check) => `${check.id}: ${check.message}`),
  deliverable_values: {
    api_p95_ms: loadedRuns.api?.metrics?.deliverable_values?.p95_ms ?? null,
    bundle: pick(loadedRuns.bundle?.metrics?.deliverable_values, [
      'total_production_bundle_size_kb',
      'initial_page_load_bundle_gzip_kb',
      'initial_page_load_bundle_size_kb',
      'chunk_count',
    ]),
    database_total_queries_per_flow: loadedRuns.database?.metrics?.deliverable_values?.total_queries_per_flow ?? null,
    database_n_plus_one_detected: loadedRuns.database?.metrics?.deliverable_values?.n_plus_one_detected ?? null,
    tests: pick(loadedRuns.tests?.metrics?.deliverable_values, ['total_tests', 'pass_count', 'fail_count', 'flaky_count', 'suite_runtime_seconds']),
  },
  budgets,
  checks,
  source_runs: Object.fromEntries(
    Object.entries(loadedRuns).map(([key, run]) => [
      key,
      run ? {
        path: run.pointer.path,
        run_id: run.pointer.run_id,
        git_sha: run.manifest.git_sha,
        product_git_sha: run.manifest.product_git_sha ?? null,
        status: run.metrics.status,
      } : null,
    ])
  ),
};

const manifest = await buildManifest({ phase, suite, runId, git });
const runContext = await buildRunContext({
  includeLockfileHash: true,
  includeMigrationHash: true,
  includeEnvironment: true,
  extra: {
    allow_stale: allowStale,
    allow_incomplete: allowIncomplete,
    budgets_path: path.relative(repoRoot, budgetsPath).replaceAll(path.sep, '/'),
    required_suites: requiredSuites,
    source_run_paths: Object.fromEntries(
      Object.entries(loadedRuns).map(([key, run]) => [key, run?.pointer.path ?? null])
    ),
  },
});
const requirementReport = {
  suite,
  status: metrics.status,
  categories: [
    categoryRequirementReport('api_response_time', checkGroupStatus('api'), metrics.deliverable_values.api_p95_ms, failedMessages('api')),
    categoryRequirementReport('bundle_size', checkGroupStatus('bundle'), metrics.deliverable_values.bundle, failedMessages('bundle')),
    categoryRequirementReport('database_query_efficiency', checkGroupStatus('database'), metrics.deliverable_values.database_total_queries_per_flow, failedMessages('database')),
    categoryRequirementReport('test_coverage_quality', checkGroupStatus('tests'), metrics.deliverable_values.tests, failedMessages('tests')),
  ],
};
const methodology = `# PRD Performance Gate Methodology

Command: \`node audit/scripts/prd-performance-gate.mjs --phase ${phase}\`

This gate consumes the latest \`api\`, \`bundle\`, \`database\`, and \`tests\` audit artifacts for the same phase. It requires complete artifacts for current HEAD unless \`--allow-stale\` is passed for historical review. When \`--allow-incomplete\` or \`AUDIT_ALLOW_INCOMPLETE=1\` is set by the audit platform, incomplete checks are still recorded but do not fail orchestration.

The API suite enforces the PRD hard latency target of P95 < ${budgets.api.max_p95_ms} ms and the +${budgets.regression_budget_percent}% regression budget for each measured endpoint. The bundle and database suites enforce the +${budgets.regression_budget_percent}% budget against the recorded Part 1/category baseline values in \`${path.relative(repoRoot, budgetsPath)}\`. The tests suite enforces zero failures and zero detected flakes.

This script does not replace the underlying measurement commands. CI must run \`pnpm audit:api\`, \`pnpm audit:bundle\`, \`pnpm audit:db\`, and \`pnpm audit:tests\` before this gate so failures cannot be hidden by stale evidence.
`;

await writeStandardRunFiles({ runDir, manifest, runContext, metrics, requirementReport, methodology });
await writeJson(path.join(artifactsRoot, phase, 'latest-prd-performance.json'), {
  run_id: runId,
  suite,
  phase,
  path: path.relative(repoRoot, runDir).replaceAll(path.sep, '/'),
  created_at: new Date().toISOString(),
});

console.log(`PRD performance gate ${metrics.status}. Artifacts: ${path.relative(process.cwd(), runDir)}`);
if (failedChecks.length > 0) {
  for (const check of failedChecks) console.error(`[${check.id}] ${check.message}`);
  if (!allowIncomplete) {
    process.exitCode = 1;
  }
}

async function loadLatestRun(runPhase, runSuite) {
  const pointerPath = path.join(artifactsRoot, runPhase, `latest-${runSuite}.json`);
  if (!(await pathExists(pointerPath))) return null;
  const pointer = await readJson(pointerPath);
  const runPath = path.join(repoRoot, pointer.path);
  return {
    pointer,
    manifest: await readJson(path.join(runPath, 'manifest.json')),
    metrics: await readJson(path.join(runPath, 'metrics.json')),
    requirements: await readJson(path.join(runPath, 'requirement-report.json')),
  };
}

function checkRequiredRuns() {
  for (const requiredSuite of requiredSuites) {
    const run = loadedRuns[requiredSuite];
    if (!run) {
      addCheck(requiredSuite, 'artifact-present', 'fail', `Missing latest ${requiredSuite} artifact for phase "${phase}".`);
      continue;
    }
    addCheck(requiredSuite, 'artifact-complete', run.metrics.status === 'complete' ? 'pass' : 'fail', `${requiredSuite} artifact status is ${run.metrics.status}.`);
  }
}

function checkCurrentHead() {
  const head = runCommand('git', ['rev-parse', 'HEAD']);
  const currentSha = head.ok ? head.stdout.trim() : git.sha;
  for (const [runSuite, run] of Object.entries(loadedRuns)) {
    if (!run || allowStale) continue;
    const measuredSha = run.manifest.product_git_sha ?? run.manifest.git_sha;
    addCheck(
      runSuite,
      'current-head',
      measuredSha === currentSha ? 'pass' : 'fail',
      `${runSuite} artifact measured ${measuredSha || '<unknown>'}, expected current HEAD ${currentSha || '<unknown>'}.`
    );
  }
}

function checkApiLatency() {
  const values = loadedRuns.api?.metrics?.deliverable_values?.p95_ms;
  if (!values || typeof values !== 'object') return addCheck('api', 'p95-present', 'fail', 'API p95_ms values are missing.');
  for (const [endpoint, baseline] of Object.entries(budgets.api.baseline_p95_ms || {})) {
    if (!Object.hasOwn(values, endpoint)) {
      addCheck('api', `p95:${endpoint}:present`, 'fail', `${endpoint} P95 measurement is missing from p95_ms.`);
      continue;
    }
    const p95 = values[endpoint];
    const regressionLimit = Number.isFinite(baseline) ? round(baseline * regressionMultiplier) : Infinity;
    const limit = Math.min(Number(budgets.api.max_p95_ms), regressionLimit);
    const measured = Number(p95);
    addCheck('api', `p95:${endpoint}`, Number.isFinite(measured) && measured <= limit ? 'pass' : 'fail', `${endpoint} P95 ${p95} ms must be <= ${limit} ms.`);
  }
}

function checkBundleSize() {
  const values = loadedRuns.bundle?.metrics?.deliverable_values;
  if (!values) return addCheck('bundle', 'values-present', 'fail', 'Bundle deliverable values are missing.');
  checkBudgetedNumber('bundle', 'initial_page_load_bundle_gzip_kb', values.initial_page_load_bundle_gzip_kb, budgets.bundle.baseline_initial_page_load_bundle_gzip_kb);
  checkBudgetedNumber('bundle', 'total_production_bundle_size_kb', values.total_production_bundle_size_kb, budgets.bundle.baseline_total_production_bundle_size_kb);
}

function checkDatabaseQueries() {
  const values = loadedRuns.database?.metrics?.deliverable_values;
  if (!values?.total_queries_per_flow) return addCheck('database', 'query-counts-present', 'fail', 'Database query-count values are missing.');
  for (const [flow, baseline] of Object.entries(budgets.database.baseline_total_queries_per_flow || {})) {
    if (!Object.hasOwn(values.total_queries_per_flow, flow)) {
      addCheck('database', `query-count:${flow}:present`, 'fail', `${flow} query-count measurement is missing from total_queries_per_flow.`);
      continue;
    }
    const count = values.total_queries_per_flow[flow];
    const limit = Number.isFinite(baseline) ? Math.ceil(baseline * regressionMultiplier) : Infinity;
    const measured = Number(count);
    addCheck('database', `query-count:${flow}`, Number.isFinite(measured) && measured <= limit ? 'pass' : 'fail', `${flow} used ${count} queries, budget is ${limit}.`);
  }
  if (!values.n_plus_one_detected || typeof values.n_plus_one_detected !== 'object') {
    addCheck('database', 'n-plus-one-present', 'fail', 'Database N+1 detection values are missing.');
    return;
  }
  for (const flow of Object.keys(budgets.database.baseline_total_queries_per_flow || {})) {
    if (!Object.hasOwn(values.n_plus_one_detected, flow)) {
      addCheck('database', `n-plus-one:${flow}:present`, 'fail', `${flow} N+1 detection result is missing from n_plus_one_detected.`);
      continue;
    }
    const detected = values.n_plus_one_detected[flow];
    addCheck('database', `n-plus-one:${flow}`, detected === false ? 'pass' : 'fail', `${flow} N+1 detection must be false.`);
  }
}

function checkTests() {
  const values = loadedRuns.tests?.metrics?.deliverable_values;
  if (!values) return addCheck('tests', 'values-present', 'fail', 'Test deliverable values are missing.');
  const failCount = Number(values.fail_count);
  const flakyCount = Number(values.flaky_count);
  addCheck('tests', 'fail-count', Number.isFinite(failCount) && failCount <= Number(budgets.tests.max_fail_count), `Test fail_count ${values.fail_count} must be <= ${budgets.tests.max_fail_count}.`);
  addCheck('tests', 'flaky-count', Number.isFinite(flakyCount) && flakyCount <= Number(budgets.tests.max_flaky_count), `Test flaky_count ${values.flaky_count} must be <= ${budgets.tests.max_flaky_count}.`);
}

function checkBudgetedNumber(group, key, value, baseline) {
  const limit = round(Number(baseline) * regressionMultiplier);
  const measured = Number(value);
  addCheck(group, key, Number.isFinite(measured) && measured <= limit, `${key} ${value} must be <= ${limit}.`);
}

function addCheck(group, name, statusOrPassed, message) {
  checks.push({
    id: `${group}:${name}`,
    group,
    status: statusOrPassed === true || statusOrPassed === 'pass' ? 'pass' : 'fail',
    message,
  });
}

function checkGroupStatus(group) {
  return checks.some((check) => check.group === group && check.status !== 'pass') ? 'incomplete' : 'complete';
}

function failedMessages(group) {
  return checks.filter((check) => check.group === group && check.status !== 'pass').map((check) => check.message);
}

function pick(value, keys) {
  if (!value) return null;
  return Object.fromEntries(keys.map((key) => [key, value[key] ?? null]));
}

function round(value) {
  return Math.round(value * 10) / 10;
}
