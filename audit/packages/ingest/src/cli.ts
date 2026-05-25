import path from 'node:path';
import { normalizeRunDirectory } from './normalize.js';
import { writeLocalIndex } from './local-store.js';
import { uploadArtifacts } from './s3.js';
import { withPgPool, writeNormalizedRun } from './db.js';
import { pathExists, readJsonFile, writeJsonFile } from './fs-utils.js';

interface CliOptions {
  repoRoot: string;
  runDir?: string;
  artifactsDir: string;
  phase: string;
  suite?: string;
  contractPath: string;
  localIndexDir: string;
  s3Bucket?: string;
  s3Prefix: string;
  dbUrl?: string;
  dryRun: boolean;
  writeNormalized: boolean;
  requireDb: boolean;
  requireS3: boolean;
  allowUnsanitized: boolean;
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const runDir = options.runDir ?? await resolveLatestRunDir(options);
  const normalized = await normalizeRunDirectory({
    repoRoot: options.repoRoot,
    runDir,
    contractPath: options.contractPath,
    s3Bucket: options.s3Bucket,
    s3Prefix: options.s3Prefix,
  });

  if (options.writeNormalized) {
    await writeJsonFile(path.join(runDir, 'normalized-run.json'), normalized);
  }

  if (options.requireS3 && !options.s3Bucket) {
    throw new Error('AUDIT_ARTIFACT_BUCKET or --s3-bucket is required when --require-s3 is set.');
  }
  if (options.s3Bucket && !options.dryRun) {
    const artifacts = await uploadArtifacts({
      bucket: options.s3Bucket,
      runDir,
      normalized,
      allowUnsanitized: options.allowUnsanitized,
    });
    normalized.artifacts = artifacts;
  }

  if (options.requireDb && !options.dbUrl) {
    throw new Error('AUDIT_INDEX_DATABASE_URL or --db-url is required when --require-db is set.');
  }
  if (options.dbUrl && !options.dryRun) {
    await withPgPool(options.dbUrl, (pool) => writeNormalizedRun(pool, normalized));
  }

  await writeLocalIndex(options.localIndexDir, normalized);

  console.log(JSON.stringify({
    run_id: normalized.run.run_id,
    status: normalized.run.status,
    suite: normalized.run.suite,
    category: normalized.run.category,
    metrics: normalized.metrics.length,
    requirement_rows: normalized.requirement_rows.length,
    artifacts: normalized.artifacts.length,
    local_index: path.relative(options.repoRoot, options.localIndexDir).replaceAll(path.sep, '/'),
    s3_bucket: options.s3Bucket ?? null,
    indexed_database: Boolean(options.dbUrl && !options.dryRun),
    dry_run: options.dryRun,
  }, null, 2));
}

function parseArgs(args: string[]): CliOptions {
  const repoRoot = path.resolve(valueFor(args, 'repo-root') ?? process.env.INIT_CWD ?? process.cwd());
  return {
    repoRoot,
    runDir: valueFor(args, 'run-dir'),
    artifactsDir: path.resolve(repoRoot, valueFor(args, 'artifacts-dir') ?? 'audit/artifacts'),
    phase: valueFor(args, 'phase') ?? process.env.AUDIT_PHASE ?? 'baseline',
    suite: valueFor(args, 'suite') ?? process.env.AUDIT_SUITE,
    contractPath: path.resolve(repoRoot, valueFor(args, 'contract') ?? process.env.AUDIT_CONTRACT_PATH ?? 'audit/audit-contract.yml'),
    localIndexDir: path.resolve(repoRoot, valueFor(args, 'local-index-dir') ?? process.env.AUDIT_LOCAL_INDEX_DIR ?? 'audit/index/local'),
    s3Bucket: valueFor(args, 's3-bucket') ?? process.env.AUDIT_ARTIFACT_BUCKET,
    s3Prefix: valueFor(args, 's3-prefix') ?? process.env.AUDIT_ARTIFACT_PREFIX ?? 'audit-runs',
    dbUrl: valueFor(args, 'db-url') ?? process.env.AUDIT_INDEX_DATABASE_URL,
    dryRun: hasFlag(args, 'dry-run') || process.env.AUDIT_INGEST_DRY_RUN === '1',
    writeNormalized: hasFlag(args, 'write-normalized'),
    requireDb: hasFlag(args, 'require-db'),
    requireS3: hasFlag(args, 'require-s3'),
    allowUnsanitized: hasFlag(args, 'allow-unsanitized'),
  };
}

async function resolveLatestRunDir(options: CliOptions): Promise<string> {
  if (!options.suite) {
    throw new Error('Provide --run-dir, or provide --phase and --suite so the latest suite pointer can be resolved.');
  }
  const pointerPath = path.join(options.artifactsDir, options.phase, `latest-${options.suite}.json`);
  if (!(await pathExists(pointerPath))) {
    throw new Error(`Latest suite pointer was not found: ${pointerPath}`);
  }
  const pointer = await readJsonFile<{ path?: string }>(pointerPath);
  if (!pointer.path) {
    throw new Error(`Latest suite pointer did not include a path: ${pointerPath}`);
  }
  return path.resolve(options.repoRoot, pointer.path);
}

function valueFor(args: string[], name: string): string | undefined {
  const index = args.indexOf(`--${name}`);
  if (index === -1) return undefined;
  return args[index + 1];
}

function hasFlag(args: string[], name: string): boolean {
  return args.includes(`--${name}`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
