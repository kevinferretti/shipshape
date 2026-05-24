import fsp from 'node:fs/promises';
import path from 'node:path';
import { pathExists, repoRoot, runCommand } from './lib/common.mjs';

const options = parseArgs(process.argv.slice(2));
const artifactBucket = requiredOption(options, 'artifact-bucket', process.env.AUDIT_ARTIFACT_BUCKET);
const artifactPrefix = requiredOption(options, 'artifact-prefix', process.env.AUDIT_ARTIFACT_PREFIX);
const viewerBucket = requiredOption(options, 'viewer-bucket', process.env.AUDIT_VIEWER_BUCKET);
const distributionId = options['distribution-id'] ?? process.env.AUDIT_VIEWER_CLOUDFRONT_DISTRIBUTION_ID ?? '';
const workDir = path.resolve(repoRoot, options['work-dir'] ?? '.audit/publish');
const artifactDir = path.join(workDir, 'artifacts');
const indexDir = path.join(workDir, 'index/local');
const viewerDistDir = path.join(repoRoot, 'audit/packages/viewer/dist');

await fsp.rm(workDir, { recursive: true, force: true });
await fsp.mkdir(artifactDir, { recursive: true });
await fsp.mkdir(indexDir, { recursive: true });

runOrThrow('aws', [
  's3',
  'sync',
  `s3://${viewerBucket}/data/`,
  indexDir,
  '--no-progress',
], { maxBuffer: 50 * 1024 * 1024 });

runOrThrow('aws', [
  's3',
  'sync',
  `s3://${artifactBucket}/${artifactPrefix}/`,
  artifactDir,
  '--exclude',
  'source/*',
  '--exclude',
  'bootstrap.log',
  '--exclude',
  'host-status.json',
  '--no-progress',
], { maxBuffer: 50 * 1024 * 1024 });

const runDirs = await listRunDirs(artifactDir);
if (runDirs.length === 0) {
  throw new Error(`No audit run directories with manifest.json were found under ${artifactDir}`);
}

for (const runDir of runDirs) {
  runOrThrow('pnpm', [
    'audit:ingest',
    '--',
    '--run-dir',
    runDir,
    '--write-normalized',
    '--dry-run',
    '--local-index-dir',
    indexDir,
    '--s3-bucket',
    artifactBucket,
    '--s3-prefix',
    artifactPrefix,
  ], { maxBuffer: 50 * 1024 * 1024 });
}

if (!(await pathExists(path.join(indexDir, 'index.json')))) {
  throw new Error(`Viewer index was not written: ${path.join(indexDir, 'index.json')}`);
}

const publishedIndex = JSON.parse(await fsp.readFile(path.join(indexDir, 'index.json'), 'utf8'));
const indexedRuns = Array.isArray(publishedIndex.runs) ? publishedIndex.runs.length : 0;

runOrThrow('pnpm', ['--filter', '@ship/audit-viewer', 'build'], {
  env: {
    VITE_AUDIT_STATIC_DATA_URL: '/data',
    ...(process.env.AUDIT_VIEWER_API_URL ? { VITE_AUDIT_API_URL: process.env.AUDIT_VIEWER_API_URL } : {}),
  },
  maxBuffer: 50 * 1024 * 1024,
});

await fsp.rm(path.join(viewerDistDir, 'data'), { recursive: true, force: true });
await fsp.mkdir(path.join(viewerDistDir, 'data'), { recursive: true });
await fsp.copyFile(path.join(indexDir, 'index.json'), path.join(viewerDistDir, 'data/index.json'));
await fsp.cp(path.join(indexDir, 'runs'), path.join(viewerDistDir, 'data/runs'), { recursive: true });

runOrThrow('aws', [
  's3',
  'sync',
  viewerDistDir,
  `s3://${viewerBucket}/`,
  '--delete',
  '--cache-control',
  'no-store',
  '--no-progress',
], { maxBuffer: 50 * 1024 * 1024 });

let invalidationId = null;
if (distributionId) {
  const invalidation = runOrThrow('aws', [
    'cloudfront',
    'create-invalidation',
    '--distribution-id',
    distributionId,
    '--paths',
    '/*',
    '--query',
    'Invalidation.Id',
    '--output',
    'text',
  ]);
  invalidationId = invalidation.stdout.trim();
}

console.log(JSON.stringify({
  artifact_bucket: artifactBucket,
  artifact_prefix: artifactPrefix,
  viewer_bucket: viewerBucket,
  distribution_id: distributionId || null,
  invalidation_id: invalidationId,
  published_runs: runDirs.length,
  indexed_runs: indexedRuns,
}, null, 2));

async function listRunDirs(root) {
  const entries = await fsp.readdir(root, { withFileTypes: true });
  const dirs = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const fullPath = path.join(root, entry.name);
    if (await pathExists(path.join(fullPath, 'manifest.json'))) dirs.push(fullPath);
  }
  return dirs.sort();
}

function runOrThrow(command, args, options = {}) {
  const result = runCommand(command, args, options);
  if (!result.ok) {
    throw new Error([
      `Command failed: ${result.command}`,
      result.stdout.trim(),
      result.stderr.trim(),
      result.error,
    ].filter(Boolean).join('\n'));
  }
  return result;
}

function parseArgs(args) {
  const parsed = {};
  for (let index = 0; index < args.length; index += 1) {
    const item = args[index];
    if (!item.startsWith('--')) continue;
    parsed[item.slice(2)] = args[index + 1];
    index += 1;
  }
  return parsed;
}

function requiredOption(options, name, fallback) {
  const value = options[name] ?? fallback;
  if (!value) throw new Error(`Missing required option --${name}`);
  return value;
}
