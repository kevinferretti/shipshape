import { spawnSync } from 'node:child_process';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');

const defaultBaselineRef = 'a23f45e864f6a54ea2d8638ccf2309bc6855923d^';
const defaultFinalRef = 'HEAD';
const defaultHarnessRef = 'HEAD';

const options = parseArgs(process.argv.slice(2));
const baselineSha = gitOutput(['rev-parse', '--verify', `${options.baselineRef}^{commit}`]);
const finalSha = gitOutput(['rev-parse', '--verify', `${options.finalRef}^{commit}`]);
const harnessCommitSha = gitOutput(['rev-parse', '--verify', `${options.harnessRef}^{commit}`]);
const harnessSha = options.harnessSource === 'working-tree' ? `${harnessCommitSha}+working-tree` : harnessCommitSha;
const harnessPaths = await readHarnessPaths(options.harnessSource, harnessCommitSha);

await assertDirectoryAvailable(options.baselinePath);
await assertDirectoryAvailable(options.afterPath);
assertBranchAvailable(options.baselineBranch);
assertBranchAvailable(options.afterBranch);

const summary = buildSummary({
  options,
  baselineSha,
  finalSha,
  harnessSha,
  harnessPaths,
  dryRun: options.dryRun,
});

if (options.dryRun) {
  console.log(JSON.stringify(summary, null, 2));
  process.exit(0);
}

await fsp.mkdir(options.outDir, { recursive: true });

git(['worktree', 'add', '-b', options.baselineBranch, options.baselinePath, baselineSha]);
git(['worktree', 'add', '-b', options.afterBranch, options.afterPath, finalSha]);

await applyHarnessOverlayWithLockfileMerge(options.baselinePath, options.harnessSource, harnessCommitSha, harnessPaths);
await writeMeasurementManifest(options.baselinePath, {
  role: 'baseline',
  productRef: options.baselineRef,
  productSha: baselineSha,
  baselineProductSha: baselineSha,
  finalProductSha: finalSha,
  harnessRef: options.harnessRef,
  harnessSha,
  overlayPaths: harnessPaths,
});
git(['add', '--', ...harnessPaths, 'audit/comparison-manifest.json'], { cwd: options.baselinePath });
git(['commit', '-m', 'audit: overlay final measurement harness'], { cwd: options.baselinePath });

const afterNeedsHarnessOverlay = options.harnessSource === 'working-tree' || harnessCommitSha !== finalSha;
if (afterNeedsHarnessOverlay) {
  await applyHarnessOverlayWithLockfileMerge(options.afterPath, options.harnessSource, harnessCommitSha, harnessPaths);
}
await writeMeasurementManifest(options.afterPath, {
  role: 'after',
  productRef: options.finalRef,
  productSha: finalSha,
  baselineProductSha: baselineSha,
  finalProductSha: finalSha,
  harnessRef: options.harnessRef,
  harnessSha,
  overlayPaths: afterNeedsHarnessOverlay ? harnessPaths : [],
});
git(['add', '--', ...(afterNeedsHarnessOverlay ? harnessPaths : []), 'audit/comparison-manifest.json'], { cwd: options.afterPath });
git(['commit', '-m', afterNeedsHarnessOverlay ? 'audit: overlay final measurement harness' : 'audit: record final measurement identity'], { cwd: options.afterPath });

const summaryPath = path.join(options.outDir, 'comparison-worktrees.json');
await fsp.writeFile(summaryPath, `${JSON.stringify(summary, null, 2)}\n`);

console.log(JSON.stringify(summary, null, 2));

function parseArgs(args) {
  const outDir = path.resolve(valueFor(args, 'out') ?? path.join(repoRoot, '.worktrees', 'audit-comparison'));
  const baselineRef = valueFor(args, 'baseline-ref') ?? process.env.AUDIT_BASELINE_REF ?? defaultBaselineRef;
  const finalRef = valueFor(args, 'final-ref') ?? process.env.AUDIT_FINAL_REF ?? defaultFinalRef;
  const harnessRef = valueFor(args, 'harness-ref') ?? process.env.AUDIT_HARNESS_REF ?? defaultHarnessRef;
  const baselineBranch = valueFor(args, 'baseline-branch') ?? `codex/audit-baseline-${shortSha(gitOutput(['rev-parse', '--verify', `${baselineRef}^{commit}`]))}`;
  const afterBranch = valueFor(args, 'after-branch') ?? `codex/audit-after-${shortSha(gitOutput(['rev-parse', '--verify', `${finalRef}^{commit}`]))}`;
  const harnessSource = valueFor(args, 'harness-source') ?? process.env.AUDIT_HARNESS_SOURCE ?? 'ref';
  if (!['ref', 'working-tree'].includes(harnessSource)) {
    throw new Error('--harness-source must be "ref" or "working-tree".');
  }

  return {
    outDir,
    baselinePath: path.resolve(valueFor(args, 'baseline-path') ?? path.join(outDir, 'baseline')),
    afterPath: path.resolve(valueFor(args, 'after-path') ?? path.join(outDir, 'after')),
    baselineRef,
    finalRef,
    harnessRef,
    harnessSource,
    baselineBranch,
    afterBranch,
    dryRun: hasFlag(args, 'dry-run'),
  };
}

async function readHarnessPaths(source, harnessCommitSha) {
  const raw = source === 'working-tree'
    ? await fsp.readFile(path.join(repoRoot, 'audit', 'comparison-harness-paths.txt'), 'utf8')
    : gitOutput(['show', `${harnessCommitSha}:audit/comparison-harness-paths.txt`]);
  const paths = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'));

  if (paths.length === 0) {
    throw new Error('audit/comparison-harness-paths.txt did not contain any harness paths.');
  }

  for (const harnessPath of paths) {
    if (harnessPath.includes('..') || path.isAbsolute(harnessPath)) {
      throw new Error(`Unsafe harness path: ${harnessPath}`);
    }
    if (source === 'working-tree') {
      await fsp.stat(path.join(repoRoot, harnessPath));
    } else {
      gitOutput(['cat-file', '-e', `${harnessCommitSha}:${harnessPath}`]);
    }
  }

  return paths;
}

async function applyHarnessOverlay(worktreePath, source, harnessCommitSha, harnessPaths) {
  if (source === 'ref') {
    git(['checkout', harnessCommitSha, '--', ...harnessPaths], { cwd: worktreePath });
    return;
  }

  for (const harnessPath of harnessPaths) {
    await fsp.cp(path.join(repoRoot, harnessPath), path.join(worktreePath, harnessPath), {
      recursive: true,
      force: true,
      filter: (sourcePath) => !isGeneratedPath(sourcePath),
    });
  }
}

async function applyHarnessOverlayWithLockfileMerge(worktreePath, source, harnessCommitSha, harnessPaths) {
  const lockfilePath = path.join(worktreePath, 'pnpm-lock.yaml');
  const shouldMergeLockfile = harnessPaths.includes('pnpm-lock.yaml');
  const targetLockfileText = shouldMergeLockfile ? await readTextIfExists(lockfilePath) : null;

  await applyHarnessOverlay(worktreePath, source, harnessCommitSha, harnessPaths);

  if (!targetLockfileText) return;
  const harnessLockfileText = await readTextIfExists(lockfilePath);
  if (!harnessLockfileText) return;
  await fsp.writeFile(lockfilePath, mergeLockfileText({
    targetLockfileText,
    harnessLockfileText,
    harnessPaths,
  }));
}

async function readTextIfExists(filePath) {
  try {
    return await fsp.readFile(filePath, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

function mergeLockfileText({ targetLockfileText, harnessLockfileText, harnessPaths }) {
  const targetSections = parseTopLevelSections(targetLockfileText);
  const harnessSections = parseTopLevelSections(harnessLockfileText);
  const targetByName = new Map(targetSections.map((section) => [section.name, section]));
  const renderedSections = [];

  for (const harnessSection of harnessSections) {
    if (harnessSection.name === 'importers') {
      renderedSections.push(renderImportersSection({
        harnessSection,
        targetSection: targetByName.get('importers'),
        harnessPaths,
      }));
      continue;
    }

    if (['packages', 'snapshots'].includes(harnessSection.name)) {
      renderedSections.push(renderUnionMapSection(harnessSection, targetByName.get(harnessSection.name)));
      continue;
    }

    renderedSections.push(trimTrailingBlankLines(harnessSection.text));
  }

  for (const targetSection of targetSections) {
    if (!harnessSections.some((section) => section.name === targetSection.name)) {
      renderedSections.push(trimTrailingBlankLines(targetSection.text));
    }
  }

  return `${renderedSections.filter(Boolean).join('\n\n')}\n`;
}

function renderImportersSection({ harnessSection, targetSection, harnessPaths }) {
  const harnessEntries = parseMapEntries(harnessSection);
  const targetEntries = targetSection ? parseMapEntries(targetSection) : new Map();
  const entryKeys = [...harnessEntries.keys()];
  for (const key of targetEntries.keys()) {
    if (!entryKeys.includes(key)) entryKeys.push(key);
  }

  const renderedEntries = entryKeys.flatMap((key) => {
    const shouldUseHarness = isHarnessImporter(key, harnessPaths);
    const entry = shouldUseHarness
      ? harnessEntries.get(key) ?? targetEntries.get(key)
      : targetEntries.get(key) ?? harnessEntries.get(key);
    return entry ? [trimTrailingBlankLines(entry)] : [];
  });

  return renderMapSection(harnessSection.header, renderedEntries);
}

function renderUnionMapSection(harnessSection, targetSection) {
  const harnessEntries = parseMapEntries(harnessSection);
  const targetEntries = targetSection ? parseMapEntries(targetSection) : new Map();
  const mergedEntries = new Map(targetEntries);
  for (const [key, entry] of harnessEntries) {
    mergedEntries.set(key, entry);
  }
  const keys = [...targetEntries.keys(), ...[...harnessEntries.keys()].filter((key) => !targetEntries.has(key))];
  return renderMapSection(harnessSection.header, keys.map((key) => mergedEntries.get(key)).filter(Boolean));
}

function parseTopLevelSections(text) {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  const sections = [];
  let current = null;

  for (const line of lines) {
    const topLevelMatch = line.match(/^(\S[^:]*):/);
    if (topLevelMatch) {
      if (current) sections.push(current);
      current = {
        name: topLevelMatch[1],
        header: line,
        lines: [line],
      };
      continue;
    }

    if (current) current.lines.push(line);
  }

  if (current) sections.push(current);
  return sections.map((section) => ({
    name: section.name,
    header: section.header,
    text: section.lines.join('\n'),
  }));
}

function parseMapEntries(section) {
  const lines = section.text.split('\n').slice(1);
  const entries = new Map();
  let currentKey = null;
  let currentLines = [];

  for (const line of lines) {
    const key = mapEntryKey(line);
    if (key) {
      if (currentKey) entries.set(currentKey, currentLines.join('\n'));
      currentKey = key;
      currentLines = [line];
      continue;
    }

    if (currentKey) currentLines.push(line);
  }

  if (currentKey) entries.set(currentKey, currentLines.join('\n'));
  return entries;
}

function mapEntryKey(line) {
  const match = line.match(/^  (\S.*):\s*$/);
  return match?.[1] ?? null;
}

function renderMapSection(header, entries) {
  const renderedEntries = entries.map(trimTrailingBlankLines).filter(Boolean);
  if (renderedEntries.length === 0) return header;
  return `${header}\n\n${renderedEntries.join('\n\n')}`;
}

function trimTrailingBlankLines(text) {
  return text.replace(/\n+$/g, '');
}

function isHarnessImporter(importerKey, harnessPaths) {
  const packageJsonPath = importerKey === '.'
    ? 'package.json'
    : `${unquoteYamlKey(importerKey)}/package.json`;
  return harnessPaths.some((harnessPath) =>
    harnessPath === packageJsonPath ||
    packageJsonPath.startsWith(`${harnessPath.replace(/\/$/, '')}/`)
  );
}

function unquoteYamlKey(key) {
  const trimmed = key.trim();
  if (
    (trimmed.startsWith("'") && trimmed.endsWith("'")) ||
    (trimmed.startsWith('"') && trimmed.endsWith('"'))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function isGeneratedPath(sourcePath) {
  const relative = path.relative(repoRoot, sourcePath).replaceAll(path.sep, '/');
  return relative.split('/').some((part) =>
    part === 'node_modules' ||
    part === 'dist' ||
    part === 'coverage' ||
    part === '.turbo' ||
    part.endsWith('.tsbuildinfo')
  );
}

function buildSummary({ options, baselineSha, finalSha, harnessSha, harnessPaths, dryRun }) {
  return {
    generated_at: new Date().toISOString(),
    dry_run: dryRun,
    baseline: {
      path: options.baselinePath,
      branch: options.baselineBranch,
      product_ref: options.baselineRef,
      product_sha: baselineSha,
    },
    after: {
      path: options.afterPath,
      branch: options.afterBranch,
      product_ref: options.finalRef,
      product_sha: finalSha,
    },
    harness: {
      ref: options.harnessRef,
      source: options.harnessSource,
      sha: harnessSha,
      copied_paths: harnessPaths,
    },
    next_commands: [
      `cd ${options.baselinePath}`,
      'pnpm install --frozen-lockfile',
      'pnpm audit:run -- --phase baseline --suites all --ingest-dry-run --allow-incomplete',
      `cd ${options.afterPath}`,
      'pnpm install --frozen-lockfile',
      'pnpm audit:run -- --phase after --suites all --ingest-dry-run --allow-incomplete',
      'pnpm audit:compare',
    ],
  };
}

async function writeMeasurementManifest(worktreePath, input) {
  const manifestPath = path.join(worktreePath, 'audit', 'comparison-manifest.json');
  await fsp.mkdir(path.dirname(manifestPath), { recursive: true });
  await fsp.writeFile(manifestPath, `${JSON.stringify({
    schema_version: 1,
    created_at: new Date().toISOString(),
    role: input.role,
    product_ref: input.productRef,
    product_under_test_sha: input.productSha,
    baseline_product_sha: input.baselineProductSha,
    final_product_sha: input.finalProductSha,
    harness_ref: input.harnessRef,
    harness_sha: input.harnessSha,
    overlay_paths: input.overlayPaths,
    measurement_rule: 'Compare baseline and after artifacts only when audit_harness_git_sha and audit_contract_hash match. Product changes are represented by product_under_test_sha.',
  }, null, 2)}\n`);
}

async function assertDirectoryAvailable(dirPath) {
  try {
    const entries = await fsp.readdir(dirPath);
    if (entries.length > 0) {
      throw new Error(`Refusing to reuse non-empty worktree path: ${dirPath}`);
    }
  } catch (error) {
    if (error?.code === 'ENOENT') return;
    throw error;
  }
}

function assertBranchAvailable(branch) {
  const result = git(['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], { capture: true, allowFailure: true });
  if (result.status === 0) {
    throw new Error(`Refusing to overwrite existing branch: ${branch}`);
  }
}

function gitOutput(args, options = {}) {
  const result = git(args, { ...options, capture: true });
  return result.stdout.trim();
}

function git(args, options = {}) {
  const result = spawnSync(process.platform === 'win32' ? 'git.exe' : 'git', args, {
    cwd: options.cwd ?? repoRoot,
    encoding: 'utf8',
    stdio: options.capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
  });
  if (!options.allowFailure && result.status !== 0) {
    const command = `git ${args.join(' ')}`;
    const stderr = result.stderr ? `\n${result.stderr.trim()}` : '';
    throw new Error(`${command} failed with exit code ${result.status}.${stderr}`);
  }
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  };
}

function valueFor(args, name) {
  const index = args.indexOf(`--${name}`);
  if (index === -1) return undefined;
  return args[index + 1];
}

function hasFlag(args, name) {
  return args.includes(`--${name}`);
}

function shortSha(sha) {
  return sha.slice(0, 8);
}
