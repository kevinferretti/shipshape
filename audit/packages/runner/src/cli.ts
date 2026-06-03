import { spawnSync } from 'node:child_process';
import fsp from 'node:fs/promises';
import path from 'node:path';

const suiteScripts: Record<string, string> = {
  static: 'audit/scripts/run-static-audit.mjs',
  bundle: 'audit/scripts/run-bundle-audit.mjs',
  seed: 'audit/scripts/ensure-audit-seed.mjs',
  api: 'audit/scripts/api-benchmark.mjs',
  database: 'audit/scripts/db-query-audit.mjs',
  tests: 'audit/scripts/run-tests-audit.mjs',
  'prd-performance': 'audit/scripts/prd-performance-gate.mjs',
  runtime: 'audit/scripts/runtime-edge-cases.mjs',
  accessibility: 'audit/scripts/accessibility-scan.mjs',
  security: 'audit/scripts/security-probe.mjs',
};

const coreSuites = ['static', 'bundle', 'seed', 'api', 'database', 'tests', 'prd-performance', 'runtime', 'accessibility'];
const defaultSuites = [...coreSuites, 'security'];

const suiteAliases: Record<string, string[]> = {
  all: defaultSuites,
  '1-8': defaultSuites,
  'categories-1-8': defaultSuites,
  core: coreSuites,
  '1-7': coreSuites,
  'categories-1-7': coreSuites,
};

interface RunnerOptions {
  repoRoot: string;
  phase: string;
  suites: string[];
  contractVersion?: string;
  targetRef?: string;
  ingest: boolean;
  ingestDryRun: boolean;
  requireDb: boolean;
  requireS3: boolean;
  allowIncomplete: boolean;
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  await assertContractVersion(options);
  await assertTargetRef(options);

  const results = [];
  for (const suite of options.suites) {
    const script = suiteScripts[suite];
    if (!script) throw new Error(`Unknown audit suite: ${suite}`);
    const scriptArgs = [script, '--phase', options.phase];
    if (suite === 'prd-performance' && options.allowIncomplete) scriptArgs.push('--allow-incomplete');
    const suiteResult = runNode(scriptArgs, options.repoRoot);
    if (suiteResult.status !== 0) {
      throw new Error(`${script} failed with exit code ${suiteResult.status}. Deterministic suite output was not accepted.`);
    }

    let ingested = false;
    if (options.ingest && suite !== 'seed') {
      const ingestArgs = [
        '--filter',
        '@ship/audit-ingest',
        'ingest',
        '--',
        '--repo-root',
        options.repoRoot,
        '--phase',
        options.phase,
        '--suite',
        suite,
        '--write-normalized',
      ];
      if (options.ingestDryRun) ingestArgs.push('--dry-run');
      if (options.requireDb) ingestArgs.push('--require-db');
      if (options.requireS3) ingestArgs.push('--require-s3');
      const ingestResult = runPnpm(ingestArgs, options.repoRoot);
      if (ingestResult.status !== 0) {
        throw new Error(`Ingestion failed for suite ${suite} with exit code ${ingestResult.status}.`);
      }
      ingested = true;
    }
    const requirementStatus = suite === 'seed' ? null : await readRequirementStatus(options, suite);
    results.push({ suite, script, ingested, requirementStatus });
  }

  await writeRunSummary(options, results);
  console.log(JSON.stringify({ phase: options.phase, suites: results }, null, 2));

  const incompleteSuites = results.filter((result) =>
    result.requirementStatus && result.requirementStatus.status !== 'complete'
  );
  if (!options.allowIncomplete && incompleteSuites.length > 0) {
    throw new Error(`Audit suite requirement reports are incomplete: ${incompleteSuites.map((result) => {
      const missing = result.requirementStatus?.missingFields.length
        ? ` (${result.requirementStatus.missingFields.join('; ')})`
        : '';
      return `${result.suite}:${result.requirementStatus?.status}${missing}`;
    }).join(', ')}`);
  }
}

function runPnpm(args: string[], cwd: string): { status: number | null } {
  const command = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';
  const result = spawnSync(command, args, {
    cwd,
    stdio: 'inherit',
    shell: false,
    env: process.env,
  });
  return { status: result.status };
}

function runNode(args: string[], cwd: string): { status: number | null } {
  const command = process.execPath;
  const result = spawnSync(command, args, {
    cwd,
    stdio: 'inherit',
    shell: false,
    env: process.env,
  });
  return { status: result.status };
}

async function assertContractVersion(options: RunnerOptions): Promise<void> {
  if (!options.contractVersion) return;
  const contractPath = path.join(options.repoRoot, 'audit/audit-contract.yml');
  const contract = await fsp.readFile(contractPath, 'utf8');
  const match = contract.match(/^version:\s*([^\s]+)/m);
  const actual = match?.[1];
  if (actual !== options.contractVersion) {
    throw new Error(`Requested audit contract version ${options.contractVersion}, but ${contractPath} declares ${actual ?? 'unknown'}.`);
  }
}

async function assertTargetRef(options: RunnerOptions): Promise<void> {
  if (!options.targetRef) return;
  const result = spawnSync(process.platform === 'win32' ? 'git.exe' : 'git', ['rev-parse', '--verify', 'HEAD'], {
    cwd: options.repoRoot,
    encoding: 'utf8',
  });
  if (result.status !== 0) {
    throw new Error('Could not resolve current git HEAD before audit run.');
  }
  const current = result.stdout.trim();
  if (options.targetRef.length >= 8 && current !== options.targetRef && !current.startsWith(options.targetRef)) {
    console.warn(`AUDIT_TARGET_REF=${options.targetRef} does not match current HEAD ${current}. GitLab should checkout the target ref before running this command.`);
  }
}

async function writeRunSummary(options: RunnerOptions, results: Array<{ suite: string; script: string; ingested: boolean }>): Promise<void> {
  const outputPath = path.join(options.repoRoot, 'audit/artifacts', options.phase, 'platform-run-summary.json');
  await fsp.mkdir(path.dirname(outputPath), { recursive: true });
  await fsp.writeFile(outputPath, `${JSON.stringify({
    generated_at: new Date().toISOString(),
    phase: options.phase,
    target_ref: options.targetRef ?? null,
    suites: results,
  }, null, 2)}\n`);
}

async function readRequirementStatus(options: RunnerOptions, suite: string): Promise<{ status: string; missingFields: string[] }> {
  const pointerPath = path.join(options.repoRoot, 'audit/artifacts', options.phase, `latest-${suite}.json`);
  const pointer = JSON.parse(await fsp.readFile(pointerPath, 'utf8')) as { path?: string };
  if (!pointer.path) {
    throw new Error(`Latest suite pointer did not include a path: ${pointerPath}`);
  }
  const reportPath = path.join(options.repoRoot, pointer.path, 'requirement-report.json');
  const report = JSON.parse(await fsp.readFile(reportPath, 'utf8')) as {
    status?: string;
    categories?: Array<{ status?: string; missing_fields?: string[] }>;
  };
  const categoryStatuses = (report.categories ?? []).map((category) => category.status ?? 'unknown');
  const statuses = [report.status ?? 'unknown', ...categoryStatuses];
  const missingFields = (report.categories ?? []).flatMap((category) => category.missing_fields ?? []);
  return {
    status: statuses.every((status) => status === 'complete') ? 'complete' : statuses.join('/'),
    missingFields,
  };
}

function parseArgs(args: string[]): RunnerOptions {
  const repoRoot = path.resolve(valueFor(args, 'repo-root') ?? process.env.INIT_CWD ?? process.cwd());
  const suitesValue = valueFor(args, 'suites') ?? process.env.AUDIT_SUITES ?? 'all';
  return {
    repoRoot,
    phase: valueFor(args, 'phase') ?? process.env.AUDIT_PHASE ?? 'baseline',
    suites: parseSuiteSelection(suitesValue),
    contractVersion: valueFor(args, 'contract-version') ?? process.env.AUDIT_CONTRACT_VERSION,
    targetRef: valueFor(args, 'target-ref') ?? process.env.AUDIT_TARGET_REF,
    ingest: !hasFlag(args, 'no-ingest'),
    ingestDryRun: hasFlag(args, 'ingest-dry-run') || process.env.AUDIT_INGEST_DRY_RUN === '1',
    requireDb: hasFlag(args, 'require-db'),
    requireS3: hasFlag(args, 'require-s3'),
    allowIncomplete: hasFlag(args, 'allow-incomplete') || parseBooleanEnv(process.env.AUDIT_ALLOW_INCOMPLETE),
  };
}

function parseSuiteSelection(suitesValue: string): string[] {
  const suites = suitesValue
    .split(',')
    .flatMap((suite) => {
      const normalized = suite.trim().toLowerCase();
      if (!normalized) return [];
      return suiteAliases[normalized] ?? [normalized];
    });
  return [...new Set(suites)];
}

function valueFor(args: string[], name: string): string | undefined {
  const index = args.indexOf(`--${name}`);
  if (index === -1) return undefined;
  return args[index + 1];
}

function hasFlag(args: string[], name: string): boolean {
  return args.includes(`--${name}`);
}

function parseBooleanEnv(value: string | undefined): boolean {
  if (!value) return false;
  return ['1', 'true', 'yes'].includes(value.toLowerCase());
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
