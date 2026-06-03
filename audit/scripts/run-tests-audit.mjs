import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  buildManifest,
  buildRunContext,
  categoryRequirementReport,
  createRun,
  describeError,
  getArg,
  hasFlag,
  hashFile,
  hashManyFiles,
  hashString,
  pathExists,
  readJson,
  readText,
  repoRoot,
  runCommand,
  stableJson,
  writeJson,
  writeStandardRunFiles,
} from './lib/common.mjs';

const phase = getArg('phase', 'baseline');
const suite = 'tests';
const repeatCount = normalizePositiveInteger(getArg('repeat', process.env.AUDIT_TEST_REPEAT_COUNT || '3'), 3);
const includeE2E = !hasFlag('skip-e2e') && process.env.AUDIT_TEST_INCLUDE_E2E !== 'false';
const requireE2E = process.env.AUDIT_TEST_REQUIRE_E2E !== 'false';
const e2eRepeatCount = includeE2E
  ? normalizePositiveInteger(process.env.AUDIT_TEST_E2E_REPEAT_COUNT || String(repeatCount), repeatCount)
  : 0;
const maxRepeatCount = Math.max(repeatCount, e2eRepeatCount);
const e2eWorkerCount = normalizePositiveInteger(process.env.AUDIT_PLAYWRIGHT_WORKERS || '2', 2);
const requestedE2EShardCount = includeE2E ? normalizePositiveInteger(process.env.AUDIT_PLAYWRIGHT_SHARDS || '1', 1) : 0;
const e2eShardCount = includeE2E ? Math.max(1, Math.min(requestedE2EShardCount, e2eWorkerCount)) : 0;
const e2eWorkersPerShard = includeE2E ? Math.max(1, Math.floor(e2eWorkerCount / Math.max(1, e2eShardCount))) : null;
const e2eScopeName = process.env.AUDIT_TEST_E2E_SCOPE || (process.env.AUDIT_TEST_E2E_FILES ? 'explicit-files' : 'full');
const defaultCommandTimeoutMs = normalizeNonNegativeInteger(process.env.AUDIT_TEST_COMMAND_TIMEOUT_MS || '0', 0);
const setupCommandTimeoutMs = normalizeNonNegativeInteger(
  process.env.AUDIT_TEST_SETUP_TIMEOUT_MS || String(defaultCommandTimeoutMs),
  defaultCommandTimeoutMs,
);
const vitestCommandTimeoutMs = normalizeNonNegativeInteger(
  process.env.AUDIT_TEST_VITEST_TIMEOUT_MS || String(defaultCommandTimeoutMs),
  defaultCommandTimeoutMs,
);
const e2eCommandTimeoutMs = normalizeNonNegativeInteger(
  process.env.AUDIT_TEST_E2E_TIMEOUT_MS || String(defaultCommandTimeoutMs),
  defaultCommandTimeoutMs,
);
const coverageCommandTimeoutMs = normalizeNonNegativeInteger(
  process.env.AUDIT_TEST_COVERAGE_TIMEOUT_MS || String(defaultCommandTimeoutMs),
  defaultCommandTimeoutMs,
);
const commandTimeoutsEnabled = [
  setupCommandTimeoutMs,
  vitestCommandTimeoutMs,
  e2eCommandTimeoutMs,
  coverageCommandTimeoutMs,
].some((value) => value > 0);
const apiTestDatabaseUrl = process.env.AUDIT_TEST_DATABASE_URL || 'postgres://ship:ship_dev_password@localhost:5433/ship_test';
const testFlowMapPath = path.join(repoRoot, 'audit/test-flow-map.json');
const e2eScope = includeE2E
  ? await buildE2EScope({ scopeName: e2eScopeName, flowMapPath: testFlowMapPath })
  : { name: 'disabled', label: 'not run', files: [], missing_files: [], errors: [] };
const { runId, runDir, git } = await createRun(phase, suite);
const apiCoverageDir = path.join(runDir, 'api-coverage');
const webCoverageDir = path.join(runDir, 'web-coverage');
const apiCoverageSummaryPath = path.join(apiCoverageDir, 'coverage-summary.json');
const webCoverageSummaryPath = path.join(webCoverageDir, 'coverage-summary.json');

const testCommandMatrix = buildTestCommandMatrix({
  repeatCount,
  e2eRepeatCount,
  includeE2E,
  requireE2E,
  e2eWorkerCount,
  e2eShardCount,
  e2eWorkersPerShard,
  e2eScope,
  commandTimeouts: {
    setup_ms: setupCommandTimeoutMs || null,
    vitest_ms: vitestCommandTimeoutMs || null,
    e2e_ms: e2eCommandTimeoutMs || null,
    coverage_ms: coverageCommandTimeoutMs || null,
  },
});
const expectedTestRunCounts = {
  'api-test': repeatCount,
  'web-test': repeatCount,
  'e2e-test': e2eRepeatCount,
};
const commands = [];
let timeoutAbort = null;

const sharedBuildCommand = {
  run: 0,
  kind: 'shared-build',
  ...runMeasuredCommand('pnpm', ['--filter', '@ship/shared', 'build'], {
    maxBuffer: 50 * 1024 * 1024,
    ...timeoutOption(setupCommandTimeoutMs),
  }),
};
commands.push(sharedBuildCommand);
if (sharedBuildCommand.timed_out) timeoutAbort = buildTimeoutAbort(sharedBuildCommand);
if (!timeoutAbort) {
  commands.push({ run: 0, kind: 'api-test-db-setup', ...await prepareApiTestDatabase(apiTestDatabaseUrl) });
}

for (let run = 1; run <= maxRepeatCount && !timeoutAbort; run += 1) {
  if (run <= repeatCount) {
    const apiTestCommand = runStructuredVitest({
      run,
      kind: 'api-test',
      packageFilter: '@ship/api',
      env: { DATABASE_URL: apiTestDatabaseUrl, NODE_ENV: 'test' },
    });
    commands.push(apiTestCommand);
    if (apiTestCommand.timed_out) {
      timeoutAbort = buildTimeoutAbort(apiTestCommand);
      break;
    }

    const webTestCommand = runStructuredVitest({
      run,
      kind: 'web-test',
      packageFilter: '@ship/web',
      env: { NODE_ENV: 'test' },
    });
    commands.push(webTestCommand);
    if (webTestCommand.timed_out) {
      timeoutAbort = buildTimeoutAbort(webTestCommand);
      break;
    }
  }

  if (includeE2E && run <= e2eRepeatCount) {
    const e2eTestCommand = await runStructuredPlaywright({ run });
    commands.push(e2eTestCommand);
    if (e2eTestCommand.timed_out) {
      timeoutAbort = buildTimeoutAbort(e2eTestCommand);
      break;
    }
  }
}

if (!timeoutAbort) {
  const apiCoverageCommand = {
    run: 1,
    kind: 'api-coverage',
    coverage_scope: 'full api Vitest suite',
    coverage_summary_file: relativeRepo(apiCoverageSummaryPath),
    ...runMeasuredCommand('pnpm', [
      '--filter',
      '@ship/api',
      'exec',
      'vitest',
      'run',
      '--coverage',
      '--coverage.reporter=text',
      '--coverage.reporter=json-summary',
      `--coverage.reportsDirectory=${apiCoverageDir}`,
    ], {
      env: { DATABASE_URL: apiTestDatabaseUrl, NODE_ENV: 'test' },
      maxBuffer: 50 * 1024 * 1024,
      ...timeoutOption(coverageCommandTimeoutMs),
    }),
  };
  commands.push(apiCoverageCommand);
  if (apiCoverageCommand.timed_out) timeoutAbort = buildTimeoutAbort(apiCoverageCommand);
}

if (!timeoutAbort) {
  const webCoverageCommand = {
    run: 1,
    kind: 'web-coverage',
    coverage_scope: 'full web Vitest suite',
    coverage_summary_file: relativeRepo(webCoverageSummaryPath),
    ...runMeasuredCommand('pnpm', [
      '--filter',
      '@ship/web',
      'exec',
      'vitest',
      'run',
      '--coverage',
      '--coverage.reporter=text',
      '--coverage.reporter=json-summary',
      `--coverage.reportsDirectory=${webCoverageDir}`,
    ], {
      env: { NODE_ENV: 'test' },
      maxBuffer: 50 * 1024 * 1024,
      ...timeoutOption(coverageCommandTimeoutMs),
    }),
  };
  commands.push(webCoverageCommand);
  if (webCoverageCommand.timed_out) timeoutAbort = buildTimeoutAbort(webCoverageCommand);
}

await writeJson(path.join(runDir, 'test-command-logs.json'), commands);

const parsedRuns = [];
for (const command of commands.filter((item) => ['api-test', 'web-test', 'e2e-test'].includes(item.kind))) {
  parsedRuns.push(await parseStructuredRun(command));
}

const latestRuns = latestByKind(parsedRuns);
const aggregate = aggregateRuns(latestRuns);
const flaky = detectFlakes(parsedRuns, expectedTestRunCounts, { ignoreUnattemptedRuns: Boolean(timeoutAbort) });
const statusMatrix = buildTestStatusMatrix(parsedRuns);
const apiCoverage = await parseCoverage(commands.find((command) => command.kind === 'api-coverage'));
const webCoverage = await parseCoverage(commands.find((command) => command.kind === 'web-coverage'));
const criticalFlowCoverage = await evaluateCriticalFlowCoverage(testFlowMapPath, parsedRuns);
const criticalFlowsWithZeroCoverage = criticalFlowCoverage.flows
  .filter((flow) => !flow.covered)
  .map((flow) => flow.id);
const failed = commands.filter((command) => !command.ok);

const missing = [];
const setupFailures = failed.filter((item) => ['shared-build', 'api-test-db-setup'].includes(item.kind));
if (setupFailures.length > 0) missing.push(`Test setup failed: ${setupFailures.map((item) => `${item.kind}#${item.run}`).join(', ')}`);
for (const kind of includeE2E ? ['api-test', 'web-test', 'e2e-test'] : ['api-test', 'web-test']) {
  const latest = latestRuns.find((run) => run.kind === kind);
  if (!latest?.total_tests) missing.push(`${kind} test counts were not parsed from structured runner output.`);
}
if (!includeE2E && requireE2E) missing.push('Playwright E2E was skipped; Category 5 full-suite metrics are incomplete.');
if (includeE2E && e2eScope.errors.length > 0) missing.push(...e2eScope.errors);
if (timeoutAbort) {
  missing.push(`Stopped remaining test audit commands after ${timeoutAbort.kind}#${timeoutAbort.run} timed out after ${timeoutAbort.timeout_ms}ms.`);
}
if (!apiCoverage.line_percent || !apiCoverage.branch_percent) missing.push('API coverage percentages were not parsed from full-suite coverage output.');
if (!webCoverage.line_percent || !webCoverage.branch_percent) missing.push('Web coverage percentages were not parsed from full-suite coverage output.');
if (criticalFlowCoverage.errors.length > 0) missing.push(...criticalFlowCoverage.errors);
if (!aggregate.total_tests) missing.push('No test counts were parsed from package test output.');

const values = {
  total_tests: aggregate.total_tests,
  pass_count: aggregate.pass_count,
  fail_count: aggregate.fail_count,
  flaky_count: flaky.length,
  suite_runtime_seconds: aggregate.runtime_seconds,
  critical_flows_with_zero_coverage: criticalFlowsWithZeroCoverage,
  line_coverage_percent_per_package: { api: apiCoverage.line_percent ?? null, web: webCoverage.line_percent ?? null, shared: null },
  branch_coverage_percent_per_package: { api: apiCoverage.branch_percent ?? null, web: webCoverage.branch_percent ?? null, shared: null },
};

const coverageScope = {
  api: 'full api Vitest suite',
  web: 'full web Vitest suite',
  e2e: includeE2E ? e2eScope.label : 'not run',
};
const metrics = {
  status: missing.length === 0 ? 'complete' : 'incomplete',
  missing_fields: missing,
  deliverable_values: values,
  parsed_runs: parsedRuns.map((run) => ({
    kind: run.kind,
    framework: run.framework,
    run: run.run,
    ok: run.ok,
    status: run.status,
    total_tests: run.total_tests,
    pass_count: run.pass_count,
    fail_count: run.fail_count,
    skipped_count: run.skipped_count,
    runtime_seconds: run.runtime_seconds,
    json_output_file: run.json_output_file,
    json_output_files: run.json_output_files,
  })),
  flaky_tests: flaky,
  test_status_matrix: statusMatrix,
  critical_flow_coverage: criticalFlowCoverage.flows,
  command_failures: failed.map((item) => ({
    kind: item.kind,
    run: item.run,
    status: item.status,
    timed_out: item.timed_out,
    timeout_ms: item.timeout_ms,
  })),
  timeout_abort: timeoutAbort,
  coverage_scope: coverageScope,
  test_command_matrix: testCommandMatrix,
};
const manifest = await buildManifest({ phase, suite, runId, git });
const runContext = await buildRunContext({
  includeLockfileHash: true,
  includeEnvironment: true,
  includeFeatureFlags: true,
  extra: {
    test_database_target: process.env.AUDIT_TEST_DATABASE_URL ? 'env:AUDIT_TEST_DATABASE_URL' : 'local_default',
    repeated_runs_per_suite: {
      api_test: repeatCount,
      web_test: repeatCount,
      e2e_test: e2eRepeatCount,
    },
    e2e_required_for_completeness: requireE2E,
    flake_detection_runs_per_suite: expectedTestRunCounts,
    coverage_scope: coverageScope,
    test_command_matrix_hash: hashString(stableJson(testCommandMatrix)),
    test_config_hash: await hashManyFiles([
      path.join(repoRoot, 'package.json'),
      path.join(repoRoot, 'api/package.json'),
      path.join(repoRoot, 'api/vitest.config.ts'),
      path.join(repoRoot, 'web/package.json'),
      path.join(repoRoot, 'web/vitest.config.ts'),
    ]),
    e2e_config_hash: await hashManyFiles([
      path.join(repoRoot, 'playwright.config.ts'),
      path.join(repoRoot, 'audit/playwright.audit.config.ts'),
      path.join(repoRoot, 'e2e/global-setup.ts'),
      path.join(repoRoot, 'e2e/fixtures/isolated-env.ts'),
      path.join(repoRoot, 'e2e/progress-reporter.ts'),
    ]),
    critical_flow_map_hash: await hashFile(testFlowMapPath),
    e2e_scope: e2eScope,
    playwright_shards: includeE2E ? e2eShardCount : null,
    playwright_workers: includeE2E ? e2eWorkerCount : null,
    playwright_workers_per_shard: includeE2E ? e2eWorkersPerShard : null,
    playwright_retries: includeE2E ? 0 : null,
    e2e_included: includeE2E,
    command_timeouts_ms: testCommandMatrix.command_timeouts_ms,
    timeout_abort: timeoutAbort,
  },
});
const requirementReport = {
  suite,
  status: missing.length === 0 ? 'complete' : 'incomplete',
  categories: [
    categoryRequirementReport('test_coverage_quality', missing.length === 0 ? 'complete' : 'incomplete', values, missing),
  ],
};
const methodology = `# Test Audit Methodology

Command: \`node audit/scripts/run-tests-audit.mjs --phase ${phase}\`

The suite runs API Vitest and web Vitest ${repeatCount} time(s)${includeE2E ? `, and Playwright E2E ${e2eRepeatCount} time(s),` : ''} for baseline failure${repeatCount > 1 || e2eRepeatCount > 1 ? ' and flake' : ''} detection. Test commands emit structured JSON artifacts so pass/fail counts, runtimes, and flaky tests are derived per test instead of from aggregate console text.

API tests use \`AUDIT_TEST_DATABASE_URL\` when provided, or \`postgres://ship:ship_dev_password@localhost:5433/ship_test\` by default, so test cleanup does not truncate the seeded benchmark database.

${includeE2E ? `Playwright uses \`audit/playwright.audit.config.ts\`, which preserves the application E2E fixture setup but disables retries and pins the total worker budget to \`${e2eWorkerCount}\`. The E2E audit scope is \`${e2eScope.name}\`: ${e2eScope.label}. The run is split into ${e2eShardCount} shard(s), with ${e2eWorkersPerShard} worker(s) per shard, so CI can parallelize test scheduling without increasing total browser concurrency. Retries are disabled because retry-passed tests would hide flakiness in audit metrics.` : `Playwright E2E was not run in this profile. E2E completeness is ${requireE2E ? 'required, so this artifact is incomplete.' : 'not required for this bounded CI profile.'}`}

Command timeouts are ${commandTimeoutsEnabled ? `enabled; the effective per-command limits are recorded in \`run-context.json\`. When any timed command expires, the audit stops remaining test and coverage commands and records the abort in \`metrics.json\`.` : 'not configured for this run.'}

Critical-flow coverage is evaluated from \`audit/test-flow-map.json\`. A flow is reported as zero coverage only when none of its mapped test files exist with executable test definitions. Per-run pass/fail status for the mapped tests is preserved separately in \`metrics.json\`.

Coverage percentages come only from full API and web Vitest coverage commands. The audit no longer substitutes passing-subset coverage when the full suite fails; that would produce non-comparable coverage values.
`;

await writeStandardRunFiles({ runDir, manifest, runContext, metrics, requirementReport, methodology });
console.log(`Test audit complete. Artifacts: ${path.relative(process.cwd(), runDir)}`);

function runStructuredVitest({ run, kind, packageFilter, env = {} }) {
  const outputPath = path.join(runDir, `${kind}-run-${run}.json`);
  return {
    run,
    kind,
    framework: 'vitest',
    json_output_file: relativeRepo(outputPath),
    ...runMeasuredCommand('pnpm', [
      '--filter',
      packageFilter,
      'exec',
      'vitest',
      'run',
      '--reporter=json',
      `--outputFile=${outputPath}`,
    ], {
      env,
      maxBuffer: 50 * 1024 * 1024,
      ...timeoutOption(vitestCommandTimeoutMs),
    }),
  };
}

async function runStructuredPlaywright({ run }) {
  const shardCount = Math.max(1, e2eShardCount);
  if (shardCount === 1) {
    const outputPath = path.join(runDir, `e2e-test-run-${run}.json`);
    const htmlOutputPath = path.join(runDir, `playwright-report-run-${run}`);
    const args = buildPlaywrightArgs({ shardIndex: null, shardCount });
    return {
      run,
      kind: 'e2e-test',
      framework: 'playwright',
      e2e_scope: e2eScope,
      playwright_shards: shardCount,
      playwright_workers_per_shard: e2eWorkersPerShard,
      json_output_file: relativeRepo(outputPath),
      html_output_dir: relativeRepo(htmlOutputPath),
      ...runMeasuredCommand('pnpm', args, {
        env: {
          AUDIT_PLAYWRIGHT_JSON_OUTPUT: outputPath,
          AUDIT_PLAYWRIGHT_HTML_OUTPUT: htmlOutputPath,
          AUDIT_PLAYWRIGHT_WORKERS: String(e2eWorkersPerShard),
          AUDIT_PLAYWRIGHT_RUN: String(run),
        },
        maxBuffer: 50 * 1024 * 1024,
        ...timeoutOption(e2eCommandTimeoutMs),
      }),
    };
  }

  const startedAt = Date.now();
  const prebuildResults = runPlaywrightShardPrebuild();
  const failedPrebuild = prebuildResults.find((result) => !result.ok);
  if (failedPrebuild) {
    const durationSeconds = roundSeconds((Date.now() - startedAt) / 1000);
    return {
      run,
      kind: 'e2e-test',
      framework: 'playwright',
      e2e_scope: e2eScope,
      playwright_shards: shardCount,
      playwright_workers_per_shard: e2eWorkersPerShard,
      prebuild_results: prebuildResults,
      command: `Playwright shard prebuild failed: ${failedPrebuild.command}`,
      cwd: repoRoot,
      status: failedPrebuild.status,
      signal: failedPrebuild.signal,
      timeout_ms: failedPrebuild.timeout_ms,
      timed_out: failedPrebuild.timed_out,
      stdout: prebuildResults.map((result) => `[${result.step}]\n${result.stdout}`).join('\n'),
      stderr: prebuildResults.map((result) => `[${result.step}]\n${result.stderr}`).join('\n'),
      ok: false,
      error: failedPrebuild.error,
      duration_seconds: durationSeconds,
    };
  }

  const shardCommands = Array.from({ length: shardCount }, (_, index) => {
    const shardIndex = index + 1;
    const outputPath = path.join(runDir, `e2e-test-run-${run}-shard-${shardIndex}-of-${shardCount}.json`);
    const htmlOutputPath = path.join(runDir, `playwright-report-run-${run}-shard-${shardIndex}-of-${shardCount}`);
    const progressDir = path.join('test-results', `run-${run}-shard-${shardIndex}-of-${shardCount}`);
    return {
      shard: `${shardIndex}/${shardCount}`,
      json_output_file: relativeRepo(outputPath),
      html_output_dir: relativeRepo(htmlOutputPath),
      command: 'pnpm',
      args: buildPlaywrightArgs({ shardIndex, shardCount }),
      options: {
        env: {
          AUDIT_PLAYWRIGHT_JSON_OUTPUT: outputPath,
          AUDIT_PLAYWRIGHT_HTML_OUTPUT: htmlOutputPath,
          AUDIT_PLAYWRIGHT_WORKERS: String(e2eWorkersPerShard),
          AUDIT_PLAYWRIGHT_SKIP_GLOBAL_SETUP: 'true',
          AUDIT_PLAYWRIGHT_RUN: String(run),
          AUDIT_PLAYWRIGHT_SHARD_INDEX: String(shardIndex),
          AUDIT_PLAYWRIGHT_SHARD_TOTAL: String(shardCount),
          AUDIT_PLAYWRIGHT_PROGRESS_DIR: progressDir,
        },
        maxBuffer: 50 * 1024 * 1024,
        ...timeoutOption(e2eCommandTimeoutMs),
      },
    };
  });

  console.log(`[audit:tests] starting Playwright run ${run} across ${shardCount} shard(s) with ${e2eWorkersPerShard} worker(s) per shard`);
  const shardResults = await Promise.all(shardCommands.map((shardCommand) =>
    runCommandAsync(shardCommand.command, shardCommand.args, {
      ...shardCommand.options,
      label: `playwright shard ${shardCommand.shard}`,
    }).then((result) => ({ ...shardCommand, ...result }))
  ));
  const durationSeconds = roundSeconds((Date.now() - startedAt) / 1000);
  const failedShards = shardResults.filter((result) => !result.ok);
  const timedOut = shardResults.some((result) => result.timed_out);
  const status = failedShards.length === 0
    ? 'passed'
    : timedOut
      ? `timed out in ${failedShards.length} shard(s)`
      : `failed in ${failedShards.length} shard(s)`;
  console.log(`[audit:tests] Playwright ${status} (${durationSeconds}s)`);

  return {
    run,
    kind: 'e2e-test',
    framework: 'playwright',
    e2e_scope: e2eScope,
    playwright_shards: shardCount,
    playwright_workers_per_shard: e2eWorkersPerShard,
    prebuild_results: prebuildResults.map((result) => ({
      step: result.step,
      command: result.command,
      status: result.status,
      signal: result.signal,
      timed_out: result.timed_out,
      timeout_ms: result.timeout_ms,
      duration_seconds: result.duration_seconds,
    })),
    json_output_files: shardResults.map((result) => result.json_output_file),
    html_output_dirs: shardResults.map((result) => result.html_output_dir),
    shard_results: shardResults.map((result) => ({
      shard: result.shard,
      command: result.command_line,
      status: result.status,
      signal: result.signal,
      timed_out: result.timed_out,
      timeout_ms: result.timeout_ms,
      duration_seconds: result.duration_seconds,
      json_output_file: result.json_output_file,
      html_output_dir: result.html_output_dir,
    })),
    command: `parallel Playwright shards: ${shardResults.map((result) => result.command_line).join(' && ')}`,
    cwd: repoRoot,
    status: failedShards.length === 0 ? 0 : failedShards[0].status,
    signal: failedShards[0]?.signal ?? null,
    timeout_ms: e2eCommandTimeoutMs || null,
    timed_out: timedOut,
    stdout: shardResults.map((result) => `[shard ${result.shard}]\n${result.stdout}`).join('\n'),
    stderr: shardResults.map((result) => `[shard ${result.shard}]\n${result.stderr}`).join('\n'),
    ok: failedShards.length === 0,
    error: failedShards.map((result) => result.error).filter(Boolean).join('\n') || null,
    duration_seconds: durationSeconds,
  };
}

function runPlaywrightShardPrebuild() {
  const setupTimeoutMs = setupCommandTimeoutMs || e2eCommandTimeoutMs;
  const buildApi = {
    step: 'build:api',
    ...runMeasuredCommand('pnpm', ['build:api'], {
      maxBuffer: 50 * 1024 * 1024,
      ...timeoutOption(setupTimeoutMs),
    }),
  };
  if (!buildApi.ok) return [buildApi];

  const buildWeb = {
    step: 'build:web',
    ...runMeasuredCommand('pnpm', ['build:web'], {
      env: { VITE_APP_ENV: 'test_e2e' },
      maxBuffer: 50 * 1024 * 1024,
      ...timeoutOption(setupTimeoutMs),
    }),
  };
  return [buildApi, buildWeb];
}

function buildPlaywrightArgs({ shardIndex, shardCount }) {
  return [
    'exec',
    'playwright',
    'test',
    '--config',
    'audit/playwright.audit.config.ts',
    ...(shardIndex ? [`--shard=${shardIndex}/${shardCount}`] : []),
    ...e2eScope.files,
  ];
}

async function prepareApiTestDatabase(databaseUrl) {
  try {
    const pg = await import('pg');
    const { Client } = pg.default || pg;
    const parsed = new URL(databaseUrl);
    const databaseName = parsed.pathname.replace(/^\//, '');
    const adminUrl = new URL(databaseUrl);
    adminUrl.pathname = '/postgres';
    const client = new Client({ connectionString: adminUrl.toString() });
    await client.connect();
    try {
      const existing = await client.query('SELECT 1 FROM pg_database WHERE datname = $1', [databaseName]);
      if (existing.rowCount === 0) {
        await client.query(`CREATE DATABASE ${quoteIdentifier(databaseName)}`);
      }
    } finally {
      await client.end();
    }
    return runCommand('pnpm', ['--filter', '@ship/api', 'db:migrate'], {
      env: {
        DATABASE_URL: databaseUrl,
        NODE_ENV: 'test',
      },
    });
  } catch (error) {
    return {
      command: 'prepare API test database',
      cwd: process.cwd(),
      status: 1,
      signal: null,
      stdout: '',
      stderr: describeError(error),
      ok: false,
      error: describeError(error),
    };
  }
}

function quoteIdentifier(value) {
  return `"${String(value).replaceAll('"', '""')}"`;
}

async function parseStructuredRun(command) {
  if (command.framework === 'playwright') return parsePlaywrightRun(command);
  if (command.framework === 'vitest') return parseVitestRun(command);
  return parseTextRun(command);
}

async function parseVitestRun(command) {
  const json = await readCommandJson(command);
  const tests = json ? collectVitestTests(json, command) : [];
  const outputSummary = parseTextRun(command);
  const counts = countStatuses(tests);
  return {
    ...outputSummary,
    framework: 'vitest',
    total_tests: numberOrNull(json?.numTotalTests) ?? counts.total ?? outputSummary.total_tests,
    pass_count: numberOrNull(json?.numPassedTests) ?? counts.pass_count ?? outputSummary.pass_count,
    fail_count: numberOrNull(json?.numFailedTests) ?? counts.fail_count ?? outputSummary.fail_count,
    skipped_count: parseVitestSkippedCount(json) ?? counts.skipped_count ?? outputSummary.skipped_count,
    runtime_seconds: parseVitestJsonRuntime(json) ?? outputSummary.runtime_seconds,
    tests,
  };
}

async function parsePlaywrightRun(command) {
  const jsonFiles = command.json_output_files || (command.json_output_file ? [command.json_output_file] : []);
  const jsons = await readCommandJsonFiles(jsonFiles);
  const tests = jsons.flatMap((json) => collectPlaywrightTests(json, command));
  const counts = countStatuses(tests);
  return {
    kind: command.kind,
    framework: 'playwright',
    run: command.run,
    ok: command.ok,
    status: command.status,
    json_output_file: command.json_output_file,
    json_output_files: command.json_output_files,
    total_tests: counts.total,
    pass_count: counts.pass_count,
    fail_count: counts.fail_count,
    skipped_count: counts.skipped_count,
    runtime_seconds: command.duration_seconds ?? aggregatePlaywrightJsonRuntime(jsons),
    tests,
  };
}

function parseTextRun(command) {
  const output = stripAnsi(`${command.stdout}\n${command.stderr}`);
  const testCounts = parseCountLine(output, 'Tests');
  const duration = output.match(/Duration\s+([\d.]+)(ms|s)/i);
  return {
    kind: command.kind,
    framework: command.framework,
    run: command.run,
    ok: command.ok,
    status: command.status,
    json_output_file: command.json_output_file,
    total_tests: testCounts.total,
    pass_count: testCounts.passed,
    fail_count: testCounts.failed ?? (command.ok ? 0 : null),
    skipped_count: testCounts.skipped,
    runtime_seconds: duration ? normalizeSeconds(Number(duration[1]), duration[2]) : command.duration_seconds ?? null,
    tests: [],
  };
}

async function readCommandJson(command) {
  if (!command.json_output_file) return null;
  return readCommandJsonFile(command.json_output_file);
}

async function readCommandJsonFiles(relativePaths) {
  const jsons = [];
  for (const relativePath of relativePaths || []) {
    const json = await readCommandJsonFile(relativePath);
    if (json) jsons.push(json);
  }
  return jsons;
}

async function readCommandJsonFile(relativePath) {
  const filePath = path.join(repoRoot, relativePath);
  if (!(await pathExists(filePath))) return null;
  try {
    return await readJson(filePath);
  } catch {
    return null;
  }
}

function collectVitestTests(json, command) {
  const tests = [];
  for (const testFile of json.testResults || []) {
    const file = normalizeRepoRelativePath(testFile.name || testFile.file || testFile.filepath);
    for (const assertion of testFile.assertionResults || []) {
      const title = assertion.fullName || [...(assertion.ancestorTitles || []), assertion.title].filter(Boolean).join(' ');
      const status = normalizeVitestStatus(assertion.status);
      tests.push({
        id: `${command.kind}:${file}:${title}`,
        kind: command.kind,
        framework: 'vitest',
        run: command.run,
        file,
        title,
        status,
        duration_ms: numberOrNull(assertion.duration),
      });
    }
  }
  return tests;
}

function collectPlaywrightTests(json, command) {
  const tests = [];
  for (const suite of json.suites || []) {
    collectPlaywrightSuiteTests(suite, command, [], tests);
  }
  return tests;
}

function collectPlaywrightSuiteTests(suite, command, titlePath, tests) {
  const nextTitlePath = suite.title ? [...titlePath, suite.title] : titlePath;
  for (const child of suite.suites || []) {
    collectPlaywrightSuiteTests(child, command, nextTitlePath, tests);
  }
  for (const spec of suite.specs || []) {
    const file = normalizeRepoRelativePath(spec.file || suite.file);
    for (const test of spec.tests || []) {
      const titleParts = [...nextTitlePath, spec.title, test.projectName].filter(Boolean);
      const title = titleParts.join(' ');
      const status = normalizePlaywrightStatus(test);
      const finalResult = Array.isArray(test.results) ? test.results.at(-1) : null;
      tests.push({
        id: `${command.kind}:${file}:${title}`,
        kind: command.kind,
        framework: 'playwright',
        run: command.run,
        file,
        title,
        status,
        duration_ms: numberOrNull(finalResult?.duration),
        retry_count: Array.isArray(test.results) ? Math.max(0, test.results.length - 1) : 0,
      });
    }
  }
}

function normalizeVitestStatus(status) {
  if (status === 'passed') return 'passed';
  if (['pending', 'skipped', 'todo', 'disabled'].includes(status)) return 'skipped';
  return 'failed';
}

function normalizePlaywrightStatus(test) {
  if (test.status === 'skipped' || test.outcome === 'skipped') return 'skipped';
  const finalResult = Array.isArray(test.results) ? test.results.at(-1) : null;
  if (finalResult?.status === 'passed') return 'passed';
  if (finalResult?.status === 'skipped') return 'skipped';
  if (test.status === 'expected') return test.expectedStatus === 'skipped' ? 'skipped' : 'passed';
  if (test.status === 'flaky') return 'passed';
  return 'failed';
}

function parseCountLine(output, label) {
  const line = output.split(/\r?\n/).find((item) => item.trim().startsWith(label));
  const counts = { passed: null, failed: null, skipped: null, total: null };
  if (!line) return counts;
  for (const match of line.matchAll(/(\d+)\s+(passed|failed|skipped)/gi)) {
    counts[match[2].toLowerCase()] = Number(match[1]);
  }
  const values = [counts.passed, counts.failed, counts.skipped].filter((value) => typeof value === 'number');
  counts.total = values.length > 0 ? values.reduce((sum, value) => sum + value, 0) : null;
  if (counts.total !== null) {
    counts.passed ??= 0;
    counts.failed ??= 0;
    counts.skipped ??= 0;
  }
  return counts;
}

function normalizeSeconds(value, unit) {
  return unit === 'ms' ? roundSeconds(value / 1000) : value;
}

function parseVitestJsonRuntime(json) {
  if (!json) return null;
  if (typeof json.startTime === 'number' && typeof json.endTime === 'number') {
    return roundSeconds((json.endTime - json.startTime) / 1000);
  }
  if (typeof json.duration === 'number') return roundSeconds(json.duration / 1000);
  return null;
}

function aggregatePlaywrightJsonRuntime(jsons) {
  const durations = jsons
    .map((json) => numberOrNull(json?.stats?.duration))
    .filter((value) => value !== null);
  if (durations.length === 0) return null;
  return roundSeconds(Math.max(...durations) / 1000);
}

function parseVitestSkippedCount(json) {
  if (!json) return null;
  const pending = numberOrNull(json.numPendingTests);
  const todo = numberOrNull(json.numTodoTests);
  if (pending === null && todo === null) return null;
  return (pending || 0) + (todo || 0);
}

function detectFlakes(runs, expectedRunCounts, { ignoreUnattemptedRuns = false } = {}) {
  const findings = [];
  for (const [kind, kindRuns] of groupByKind(runs)) {
    const expectedRunCount = typeof expectedRunCounts === 'number'
      ? expectedRunCounts
      : Number(expectedRunCounts?.[kind] ?? 0);
    const expectedRuns = ignoreUnattemptedRuns
      ? Array.from(new Set(kindRuns.map((run) => run.run))).sort((a, b) => a - b)
      : Array.from({ length: expectedRunCount }, (_, index) => index + 1);
    const tests = new Map();
    for (const run of kindRuns) {
      for (const test of run.tests || []) {
        const record = tests.get(test.id) || {
          id: test.id,
          kind,
          file: test.file,
          title: test.title,
          status_by_run: {},
        };
        record.status_by_run[run.run] = test.status;
        tests.set(test.id, record);
      }
    }
    for (const record of tests.values()) {
      const statuses = expectedRuns.map((run) => record.status_by_run[run] || 'not_reported');
      const meaningfulStatuses = new Set(statuses.filter((status) => status !== 'not_reported'));
      if (meaningfulStatuses.size > 1 || (meaningfulStatuses.has('passed') && statuses.includes('not_reported'))) {
        findings.push(record);
      }
    }
  }
  return findings;
}

function buildTestStatusMatrix(runs) {
  const matrix = [];
  for (const [kind, kindRuns] of groupByKind(runs)) {
    const tests = new Map();
    for (const run of kindRuns) {
      for (const test of run.tests || []) {
        const record = tests.get(test.id) || {
          id: test.id,
          kind,
          file: test.file,
          title: test.title,
          status_by_run: {},
        };
        record.status_by_run[run.run] = test.status;
        tests.set(test.id, record);
      }
    }
    matrix.push(...tests.values());
  }
  return matrix.sort((a, b) => a.id.localeCompare(b.id));
}

function latestByKind(runs) {
  const latest = [];
  for (const [, kindRuns] of groupByKind(runs)) {
    latest.push(kindRuns.sort((a, b) => a.run - b.run).at(-1));
  }
  return latest.filter(Boolean);
}

function aggregateRuns(runs) {
  const totals = {
    total_tests: 0,
    pass_count: 0,
    fail_count: 0,
    skipped_count: 0,
    runtime_seconds: 0,
  };
  for (const run of runs) {
    totals.total_tests += run.total_tests ?? 0;
    totals.pass_count += run.pass_count ?? 0;
    totals.fail_count += run.fail_count ?? 0;
    totals.skipped_count += run.skipped_count ?? 0;
    totals.runtime_seconds += run.runtime_seconds ?? 0;
  }
  return {
    ...totals,
    total_tests: totals.total_tests || null,
    pass_count: totals.total_tests ? totals.pass_count : null,
    fail_count: totals.total_tests ? totals.fail_count : null,
    skipped_count: totals.total_tests ? totals.skipped_count : null,
    runtime_seconds: totals.runtime_seconds ? roundSeconds(totals.runtime_seconds) : null,
  };
}

function groupByKind(runs) {
  const groups = new Map();
  for (const run of runs) {
    const values = groups.get(run.kind) || [];
    values.push(run);
    groups.set(run.kind, values);
  }
  return groups.entries();
}

function countStatuses(tests) {
  if (!tests.length) return { total: null, pass_count: null, fail_count: null, skipped_count: null };
  return {
    total: tests.length,
    pass_count: tests.filter((test) => test.status === 'passed').length,
    fail_count: tests.filter((test) => test.status === 'failed').length,
    skipped_count: tests.filter((test) => test.status === 'skipped').length,
  };
}

async function parseCoverage(command) {
  if (!command) return {};
  const summary = await readCoverageSummary(command.coverage_summary_file);
  if (summary) return summary;

  const output = stripAnsi(`${command.stdout}\n${command.stderr}`);
  const allLine = output.split(/\r?\n/).find((line) => /^\s*All files\s+\|/.test(line));
  if (!allLine) return {};
  const columns = allLine.split('|').map((item) => item.trim());
  return {
    statement_percent: Number(columns[1]) || null,
    branch_percent: Number(columns[2]) || null,
    function_percent: Number(columns[3]) || null,
    line_percent: Number(columns[4]) || null,
  };
}

async function readCoverageSummary(relativeSummaryPath) {
  if (!relativeSummaryPath) return null;
  const filePath = path.join(repoRoot, relativeSummaryPath);
  if (!(await pathExists(filePath))) return null;
  try {
    const json = await readJson(filePath);
    const total = json?.total;
    if (!total) return null;
    return {
      statement_percent: numberOrNull(total.statements?.pct),
      branch_percent: numberOrNull(total.branches?.pct),
      function_percent: numberOrNull(total.functions?.pct),
      line_percent: numberOrNull(total.lines?.pct),
    };
  } catch {
    return null;
  }
}

async function evaluateCriticalFlowCoverage(flowMapPath, runs) {
  if (!(await pathExists(flowMapPath))) {
    return { flows: [], errors: ['Critical flow map audit/test-flow-map.json is missing.'] };
  }
  const flowMap = await readJson(flowMapPath);
  if (!Array.isArray(flowMap.critical_flows)) {
    return { flows: [], errors: ['Critical flow map does not contain a critical_flows array.'] };
  }
  const testsByFile = testsByRelativeFile(runs);
  const flows = [];
  const errors = [];
  for (const flow of flowMap.critical_flows) {
    const mappedTests = [];
    const missingFiles = [];
    for (const testRef of flow.tests || []) {
      const file = normalizeRepoRelativePath(testRef.file);
      const absolutePath = path.join(repoRoot, file);
      const exists = await pathExists(absolutePath);
      const staticTestDefinitions = exists ? await countTestDefinitions(absolutePath) : 0;
      const observed = testsByFile.get(file) || [];
      if (!exists) missingFiles.push(file);
      mappedTests.push({
        suite: testRef.suite,
        file,
        risk: testRef.risk,
        exists,
        static_test_definitions: staticTestDefinitions,
        observed_tests: observed.length,
        observed_passed: observed.filter((test) => test.status === 'passed').length,
        observed_failed: observed.filter((test) => test.status === 'failed').length,
        observed_skipped: observed.filter((test) => test.status === 'skipped').length,
      });
    }
    const executableDefinitions = mappedTests.reduce((sum, test) => sum + test.static_test_definitions, 0);
    const covered = executableDefinitions > 0;
    if (!Array.isArray(flow.tests) || flow.tests.length === 0) {
      errors.push(`Critical flow ${flow.id} has no mapped tests.`);
    }
    flows.push({
      id: flow.id,
      label: flow.label,
      covered,
      executable_test_definitions: executableDefinitions,
      mapped_tests: mappedTests,
      missing_files: missingFiles,
    });
  }
  return { flows, errors };
}

async function buildE2EScope({ scopeName, flowMapPath }) {
  if (scopeName === 'full') {
    return {
      name: 'full',
      label: 'full Playwright suite, chromium project, retries disabled',
      files: [],
      missing_files: [],
      errors: [],
    };
  }

  if (scopeName === 'critical-flow') {
    if (!(await pathExists(flowMapPath))) {
      return {
        name: scopeName,
        label: 'critical-flow Playwright files from audit/test-flow-map.json',
        files: [],
        missing_files: [],
        errors: ['Critical-flow E2E scope requested, but audit/test-flow-map.json is missing.'],
      };
    }
    const flowMap = await readJson(flowMapPath);
    if (!Array.isArray(flowMap.critical_flows)) {
      return {
        name: scopeName,
        label: 'critical-flow Playwright files from audit/test-flow-map.json',
        files: [],
        missing_files: [],
        errors: ['Critical-flow E2E scope requested, but audit/test-flow-map.json does not contain a critical_flows array.'],
      };
    }
    const files = uniqueSorted(flowMap.critical_flows
      .flatMap((flow) => flow.tests || [])
      .filter((testRef) => testRef.suite === 'e2e')
      .map((testRef) => normalizeRepoRelativePath(testRef.file)));
    return buildExplicitE2EScope(scopeName, files, 'critical-flow Playwright files from audit/test-flow-map.json');
  }

  if (scopeName === 'explicit-files') {
    const files = uniqueSorted(parseList(process.env.AUDIT_TEST_E2E_FILES).map(normalizeRepoRelativePath));
    return buildExplicitE2EScope(scopeName, files, 'explicit Playwright files from AUDIT_TEST_E2E_FILES');
  }

  return {
    name: scopeName,
    label: `unknown E2E scope ${scopeName}`,
    files: [],
    missing_files: [],
    errors: [`Unknown AUDIT_TEST_E2E_SCOPE value "${scopeName}". Expected full, critical-flow, or explicit-files.`],
  };
}

async function buildExplicitE2EScope(name, files, labelPrefix) {
  const missingFiles = [];
  for (const file of files) {
    if (!(await pathExists(path.join(repoRoot, file)))) missingFiles.push(file);
  }
  const errors = [];
  if (files.length === 0) errors.push(`${name} E2E scope selected no Playwright files.`);
  if (missingFiles.length > 0) errors.push(`${name} E2E scope references missing files: ${missingFiles.join(', ')}`);
  return {
    name,
    label: `${labelPrefix} (${files.length} file${files.length === 1 ? '' : 's'}), chromium project, retries disabled`,
    files,
    missing_files: missingFiles,
    errors,
  };
}

function testsByRelativeFile(runs) {
  const byFile = new Map();
  for (const run of runs) {
    for (const test of run.tests || []) {
      const file = normalizeRepoRelativePath(test.file);
      const values = byFile.get(file) || [];
      values.push(test);
      byFile.set(file, values);
    }
  }
  return byFile;
}

async function countTestDefinitions(filePath) {
  const text = await readText(filePath);
  const matches = text.match(/\b(?:test|it)(?:\.(?:only|concurrent|sequential))?\s*\(/g);
  return matches ? matches.length : 0;
}

function runMeasuredCommand(command, args = [], options = {}) {
  const startedAt = Date.now();
  const label = options.label || [command, ...args].join(' ');
  console.log(`[audit:tests] starting ${label}`);
  const result = runCommand(command, args, options);
  const duration_seconds = roundSeconds((Date.now() - startedAt) / 1000);
  const status = result.timed_out
    ? `timed out after ${result.timeout_ms}ms`
    : result.ok
      ? 'passed'
      : `failed with status ${result.status ?? result.signal ?? 'unknown'}`;
  console.log(`[audit:tests] ${status}: ${label} (${duration_seconds}s)`);
  return {
    ...result,
    duration_seconds,
  };
}

function runCommandAsync(command, args = [], options = {}) {
  const startedAt = Date.now();
  const cwd = options.cwd || repoRoot;
  const env = { ...process.env, ...(options.env || {}) };
  const maxBuffer = options.maxBuffer || 25 * 1024 * 1024;
  const timeoutMs = options.timeoutMs || 0;
  const commandLine = [command, ...args].join(' ');
  const executable = process.platform === 'win32' && !path.extname(command) ? `${command}.cmd` : command;

  console.log(`[audit:tests] starting ${options.label || commandLine}`);

  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let spawnError = null;
    let timedOut = false;
    let settled = false;
    let timeoutTimer = null;
    let killTimer = null;

    const finish = (status, signal) => {
      if (settled) return;
      settled = true;
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (killTimer) clearTimeout(killTimer);
      const duration_seconds = roundSeconds((Date.now() - startedAt) / 1000);
      const ok = status === 0 && !timedOut && !spawnError;
      console.log(`[audit:tests] ${ok ? 'passed' : timedOut ? 'timed out' : 'failed'}: ${options.label || commandLine} (${duration_seconds}s)`);
      resolve({
        command: commandLine,
        command_line: commandLine,
        cwd,
        status,
        signal,
        timeout_ms: timeoutMs || null,
        timed_out: timedOut,
        stdout,
        stderr,
        ok,
        error: spawnError ? describeError(spawnError) : null,
        duration_seconds,
      });
    };

    const child = spawn(executable, args, {
      cwd,
      env,
      shell: false,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    timeoutTimer = timeoutMs > 0
      ? setTimeout(() => {
        timedOut = true;
        terminateChild(child);
        killTimer = setTimeout(() => terminateChild(child, 'SIGKILL'), 10000);
      }, timeoutMs)
      : null;

    child.stdout?.on('data', (chunk) => {
      stdout = appendBounded(stdout, chunk, maxBuffer);
    });
    child.stderr?.on('data', (chunk) => {
      stderr = appendBounded(stderr, chunk, maxBuffer);
    });
    child.on('error', (error) => {
      spawnError = error;
      finish(null, null);
    });
    child.on('close', (status, signal) => {
      finish(status, signal);
    });
  });
}

function terminateChild(child, signal = 'SIGTERM') {
  if (!child.pid) return;
  try {
    if (process.platform === 'win32') child.kill(signal);
    else process.kill(-child.pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      // Process already exited.
    }
  }
}

function appendBounded(current, chunk, maxLength) {
  if (current.length >= maxLength) return current;
  const next = `${current}${chunk.toString()}`;
  if (next.length <= maxLength) return next;
  return `${next.slice(0, maxLength)}\n[output truncated]\n`;
}

function buildTimeoutAbort(command) {
  return {
    reason: 'command_timeout',
    kind: command.kind,
    run: command.run,
    command: command.command,
    timeout_ms: command.timeout_ms,
    duration_seconds: command.duration_seconds,
  };
}

function buildTestCommandMatrix({
  repeatCount,
  e2eRepeatCount,
  includeE2E,
  requireE2E,
  e2eWorkerCount,
  e2eShardCount,
  e2eWorkersPerShard,
  e2eScope,
  commandTimeouts,
}) {
  const e2eBaseCommand = e2eScope.files.length > 0
    ? `pnpm exec playwright test --config audit/playwright.audit.config.ts ${e2eScope.files.join(' ')}`
    : 'pnpm exec playwright test --config audit/playwright.audit.config.ts';
  return {
    command_timeouts_ms: commandTimeouts,
    completeness: {
      e2e_required: requireE2E,
      e2e_included: includeE2E,
    },
    shared_build: {
      framework: 'tsc',
      command: 'pnpm --filter @ship/shared build',
      purpose: 'Build workspace package entrypoints before full-suite tests and coverage import @ship/shared.',
    },
    api_test: {
      framework: 'vitest',
      repeated_runs: repeatCount,
      command: 'pnpm --filter @ship/api exec vitest run --reporter=json --outputFile=<runDir>/api-test-run-N.json',
      env: ['DATABASE_URL', 'NODE_ENV'],
    },
    web_test: {
      framework: 'vitest',
      repeated_runs: repeatCount,
      command: 'pnpm --filter @ship/web exec vitest run --reporter=json --outputFile=<runDir>/web-test-run-N.json',
      env: ['NODE_ENV'],
    },
    e2e_test: {
      framework: 'playwright',
      repeated_runs: includeE2E ? e2eRepeatCount : 0,
      command: e2eShardCount > 1
        ? `${e2eBaseCommand} --shard=<1..${e2eShardCount}>/${e2eShardCount}`
        : e2eBaseCommand,
      scope: e2eScope,
      env: [
        'AUDIT_PLAYWRIGHT_JSON_OUTPUT',
        'AUDIT_PLAYWRIGHT_HTML_OUTPUT',
        'AUDIT_PLAYWRIGHT_WORKERS',
        'AUDIT_PLAYWRIGHT_SHARDS',
        'AUDIT_PLAYWRIGHT_RUN',
        'AUDIT_PLAYWRIGHT_SHARD_INDEX',
        'AUDIT_PLAYWRIGHT_SHARD_TOTAL',
        'AUDIT_PLAYWRIGHT_PROGRESS_DIR',
      ],
      shards: includeE2E ? e2eShardCount : null,
      total_worker_budget: includeE2E ? e2eWorkerCount : null,
      workers_per_shard: includeE2E ? e2eWorkersPerShard : null,
      retries: includeE2E ? 0 : null,
    },
    api_coverage: {
      framework: 'vitest',
      command: 'pnpm --filter @ship/api exec vitest run --coverage --coverage.reporter=text --coverage.reporter=json-summary --coverage.reportsDirectory=<runDir>/api-coverage',
      scope: 'full suite only',
      summary: 'coverage-summary.json',
    },
    web_coverage: {
      framework: 'vitest',
      command: 'pnpm --filter @ship/web exec vitest run --coverage --coverage.reporter=text --coverage.reporter=json-summary --coverage.reportsDirectory=<runDir>/web-coverage',
      scope: 'full suite only',
      summary: 'coverage-summary.json',
    },
  };
}

function normalizeRepoRelativePath(value) {
  if (!value) return 'unknown';
  const normalized = String(value).replaceAll('\\', '/');
  const repo = repoRoot.replaceAll('\\', '/');
  if (normalized.startsWith(`${repo}/`)) return normalized.slice(repo.length + 1);
  const marker = '/ship/';
  const markerIndex = normalized.indexOf(marker);
  if (markerIndex !== -1) return normalized.slice(markerIndex + marker.length);
  return normalized.replace(/^\.\//, '');
}

function relativeRepo(filePath) {
  return path.relative(repoRoot, filePath).replaceAll(path.sep, '/');
}

function numberOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function parseList(value) {
  return String(value || '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

function uniqueSorted(values) {
  return Array.from(new Set(values)).sort();
}

function normalizePositiveInteger(value, fallback) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function normalizeNonNegativeInteger(value, fallback) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : fallback;
}

function timeoutOption(milliseconds) {
  return milliseconds > 0 ? { timeoutMs: milliseconds } : {};
}

function roundSeconds(value) {
  return Math.round(value * 100) / 100;
}

function stripAnsi(value) {
  return String(value).replace(/\u001b\[[0-9;]*m/g, '');
}
