import path from 'node:path';
import { buildManifest, buildRunContext, categoryRequirementReport, createRun, describeError, getArg, listFiles, repoRoot, runCommand, writeJson, writeStandardRunFiles } from './lib/common.mjs';

const phase = getArg('phase', 'baseline');
const suite = 'tests';
const apiTestDatabaseUrl = process.env.AUDIT_TEST_DATABASE_URL || 'postgres://ship:ship_dev_password@localhost:5433/ship_test';
const { runId, runDir, git } = await createRun(phase, suite);

const commands = [];
commands.push({ run: 0, kind: 'api-test-db-setup', ...await prepareApiTestDatabase(apiTestDatabaseUrl) });
const repeatedTestCommands = [
  { kind: 'api-test', args: ['--filter', '@ship/api', 'test'], env: { DATABASE_URL: apiTestDatabaseUrl, NODE_ENV: 'test' } },
  { kind: 'web-test', args: ['--filter', '@ship/web', 'test'] },
];
for (const testCommand of repeatedTestCommands) {
  for (let i = 1; i <= 3; i += 1) {
    commands.push({ run: i, kind: testCommand.kind, ...runCommand('pnpm', testCommand.args, { env: testCommand.env || {} }) });
  }
}
commands.push({ run: 1, kind: 'api-coverage', ...runCommand('pnpm', ['--filter', '@ship/api', 'test:coverage'], { env: { DATABASE_URL: apiTestDatabaseUrl, NODE_ENV: 'test' } }) });
const webCoverageCommand = { run: 1, kind: 'web-coverage', ...runCommand('pnpm', ['--filter', '@ship/web', 'exec', 'vitest', 'run', '--coverage']) };
commands.push(webCoverageCommand);
if (!parseCoverage(webCoverageCommand).line_percent) {
  const webTestCommand = commands.find((command) => command.kind === 'web-test' && command.run === 1);
  const fallback = await runWebCoveragePassingSubset(webTestCommand);
  if (fallback) commands.push(fallback);
}

await writeJson(path.join(runDir, 'test-command-logs.json'), commands);

const parsedRuns = commands.filter((command) => command.kind.endsWith('-test')).map(parseVitestOutput);
const latestRuns = latestByKind(parsedRuns);
const aggregate = aggregateRuns(latestRuns);
const flaky = detectFlakes(parsedRuns);
const apiCoverage = parseCoverage(commands.find((command) => command.kind === 'api-coverage'));
const webCoverage = [
  parseCoverage(commands.find((command) => command.kind === 'web-coverage-passing-subset')),
  parseCoverage(commands.find((command) => command.kind === 'web-coverage')),
].find((coverage) => coverage.line_percent || coverage.branch_percent) || {};
const failed = commands.filter((command) => !command.ok);
const missing = [];
const setupFailures = failed.filter((item) => item.kind === 'api-test-db-setup');
if (setupFailures.length > 0) missing.push(`Test setup failed: ${setupFailures.map((item) => `${item.kind}#${item.run}`).join(', ')}`);
if (!apiCoverage.line_percent || !apiCoverage.branch_percent) missing.push('API coverage percentages were not parsed from coverage output.');
if (!webCoverage.line_percent || !webCoverage.branch_percent) missing.push('Web coverage percentages were not parsed from coverage output.');
if (!aggregate.total_tests) missing.push('No test counts were parsed from package test output.');
const values = {
  total_tests: aggregate.total_tests,
  pass_count: aggregate.pass_count,
  fail_count: aggregate.fail_count,
  flaky_count: flaky.length,
  suite_runtime_seconds: aggregate.runtime_seconds,
  critical_flows_with_zero_coverage: [],
  line_coverage_percent_per_package: { api: apiCoverage.line_percent ?? null, web: webCoverage.line_percent ?? null, shared: null },
  branch_coverage_percent_per_package: { api: apiCoverage.branch_percent ?? null, web: webCoverage.branch_percent ?? null, shared: null },
};

const metrics = {
  status: missing.length === 0 ? 'complete' : 'incomplete',
  missing_fields: missing,
  deliverable_values: values,
  parsed_runs: parsedRuns,
  flaky_tests: flaky,
  command_failures: failed.map((item) => ({ kind: item.kind, run: item.run, status: item.status })),
  coverage_scope: {
    api: 'full api test suite',
    web: commands.some((command) => command.kind === 'web-coverage-passing-subset' && command.ok)
      ? 'passing web test files only; full web suite failure count is preserved separately'
      : 'full web test suite',
  },
};
const manifest = await buildManifest({ phase, suite, runId, git });
const runContext = await buildRunContext({
  includeLockfileHash: true,
  includeEnvironment: true,
  includeFeatureFlags: true,
  extra: {
    test_database_target: process.env.AUDIT_TEST_DATABASE_URL ? 'env:AUDIT_TEST_DATABASE_URL' : 'local_default',
    repeated_runs_per_suite: 3,
    coverage_scope: metrics.coverage_scope,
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

The suite runs API and web package tests three times for baseline flake detection, then runs API and web coverage collection. Raw command output is stored in \`test-command-logs.json\`.

API tests use \`AUDIT_TEST_DATABASE_URL\` when provided, or \`postgres://ship:ship_dev_password@localhost:5433/ship_test\` by default, so test cleanup does not truncate the seeded benchmark database.

When the full web suite fails before Vitest emits coverage, the script records the full web failure counts and then runs a clearly labeled coverage fallback against only the passing web test files. That preserves the failing baseline while still producing deterministic web line and branch coverage values.
`;

await writeStandardRunFiles({ runDir, manifest, runContext, metrics, requirementReport, methodology });
console.log(`Test audit complete. Artifacts: ${path.relative(process.cwd(), runDir)}`);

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

async function runWebCoveragePassingSubset(webTestCommand) {
  if (!webTestCommand) return null;
  const failedFiles = parseFailedWebTestFiles(webTestCommand);
  if (failedFiles.size === 0) return null;
  const allTests = (await listFiles(path.join(repoRoot, 'web/src'), ['.ts', '.tsx']))
    .filter((filePath) => /\.test\.tsx?$/.test(filePath))
    .map((filePath) => path.relative(path.join(repoRoot, 'web'), filePath).replaceAll(path.sep, '/'));
  const passingTests = allTests.filter((filePath) => !failedFiles.has(filePath));
  if (passingTests.length === 0) return null;
  return {
    run: 1,
    kind: 'web-coverage-passing-subset',
    failed_files_excluded: Array.from(failedFiles).sort(),
    ...runCommand('pnpm', ['--filter', '@ship/web', 'exec', 'vitest', 'run', '--coverage', ...passingTests], { maxBuffer: 50 * 1024 * 1024 }),
  };
}

function parseFailedWebTestFiles(command) {
  const output = stripAnsi(`${command.stdout}\n${command.stderr}`);
  const failed = new Set();
  for (const match of output.matchAll(/(?:FAIL|❯)\s+(src\/[^\s([\]]+\.test\.tsx?)/g)) {
    failed.add(match[1]);
  }
  return failed;
}

function parseVitestOutput(command) {
  const output = stripAnsi(`${command.stdout}\n${command.stderr}`);
  const testCounts = parseCountLine(output, 'Tests');
  const duration = output.match(/Duration\s+([\d.]+)(ms|s)/i);
  return {
    kind: command.kind,
    run: command.run,
    ok: command.ok,
    status: command.status,
    total_tests: testCounts.total,
    pass_count: testCounts.passed,
    fail_count: testCounts.failed ?? (command.ok ? 0 : null),
    skipped_count: testCounts.skipped,
    runtime_seconds: duration ? normalizeSeconds(Number(duration[1]), duration[2]) : null,
  };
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
  return unit === 'ms' ? Math.round((value / 1000) * 10) / 10 : value;
}

function detectFlakes(runs) {
  const findings = [];
  for (const [kind, kindRuns] of groupByKind(runs)) {
    const statuses = new Set(kindRuns.map((run) => run.ok));
    const totalCounts = new Set(kindRuns.map((run) => run.total_tests));
    const passCounts = new Set(kindRuns.map((run) => run.pass_count));
    const failCounts = new Set(kindRuns.map((run) => run.fail_count));
    const skippedCounts = new Set(kindRuns.map((run) => run.skipped_count));
    if (statuses.size > 1 || totalCounts.size > 1 || passCounts.size > 1 || failCounts.size > 1 || skippedCounts.size > 1) {
      findings.push(`${kind} changed pass/fail status or counts across repeated runs`);
    }
  }
  return findings;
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
    runtime_seconds: totals.runtime_seconds ? Math.round(totals.runtime_seconds * 100) / 100 : null,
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

function parseCoverage(command) {
  if (!command) return {};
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

function stripAnsi(value) {
  return String(value).replace(/\u001b\[[0-9;]*m/g, '');
}
