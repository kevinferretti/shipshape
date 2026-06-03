#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import { gzipSync } from 'node:zlib';

const repoRoot = new URL('..', import.meta.url).pathname;
const pnpmBin = process.env.SHIP_PNPM_BIN ?? 'pnpm';
const defaultLimitBytes = 250 * 1024;
const limitBytes = parsePositiveInteger(process.env.SHIP_SDK_FOOTPRINT_LIMIT_BYTES, defaultLimitBytes);
const artifactPath = join(repoRoot, process.env.SHIP_SDK_FOOTPRINT_ARTIFACT ?? 'artifacts/sdk-footprint.json');
const tempRoot = await mkdtemp(join(normalizedTmpdir(), 'ship-sdk-footprint-'));
const packDir = join(tempRoot, 'pack');
const projectDir = join(tempRoot, 'consumer');

try {
  await run(pnpmBin, ['--filter', '@ship/sdk', 'build'], { cwd: repoRoot });
  await mkdir(packDir, { recursive: true });
  await mkdir(projectDir, { recursive: true });

  await run(pnpmBin, ['pack', '--pack-destination', packDir], { cwd: join(repoRoot, 'sdk') });
  const tarball = (await readdir(packDir)).find((entry) => entry.endsWith('.tgz'));
  if (!tarball) {
    throw new Error('SDK pack did not produce a .tgz file');
  }

  const tarballPath = join(packDir, tarball);
  await writeFile(join(projectDir, 'package.json'), JSON.stringify({
    name: 'ship-sdk-footprint-consumer',
    version: '0.0.0',
    private: true,
    type: 'module',
  }, null, 2));
  await writeFile(join(projectDir, 'pnpm-workspace.yaml'), 'packages: []\n');

  await run(pnpmBin, ['add', tarballPath, '--prod', '--ignore-scripts'], { cwd: projectDir });

  const sdkPackageJson = JSON.parse(await readFile(join(repoRoot, 'sdk/package.json'), 'utf8'));
  const tarballStat = await stat(tarballPath);
  const tarballBytes = tarballStat.size;
  const tarballSha256 = await sha256(tarballPath);
  const installedNodeModulesDir = join(projectDir, 'node_modules');
  const nodeModulesFootprint = await measureDirectory(installedNodeModulesDir);
  const installedSdkFootprint = await measureDirectory(join(installedNodeModulesDir, '@ship/sdk'));
  const productionDependencyTree = await readProductionDependencyTree(projectDir);
  const productionDependencies = collectProductionDependencies(productionDependencyTree, sdkPackageJson.name);

  const result = {
    package: {
      name: sdkPackageJson.name,
      version: sdkPackageJson.version,
    },
    measuredAt: new Date().toISOString(),
    assumptions: [
      'The SDK is built before packing.',
      'The tarball is installed into a fresh temporary project with pnpm add --prod --ignore-scripts.',
      'The enforced budget uses the gzip size of the clean production node_modules install footprint.',
      'The SDK currently has no runtime production dependencies; future production dependencies are included by the same clean install measurement.',
    ],
    threshold: {
      productionInstallGzipBytes: limitBytes,
      productionInstallGzipKb: toKb(limitBytes),
      source: process.env.SHIP_SDK_FOOTPRINT_LIMIT_BYTES ? 'SHIP_SDK_FOOTPRINT_LIMIT_BYTES' : 'default PRD budget',
    },
    packedSdk: {
      tarball,
      bytes: tarballBytes,
      kb: toKb(tarballBytes),
      sha256: tarballSha256,
    },
    installedSdkPackage: installedSdkFootprint,
    productionInstallFootprint: nodeModulesFootprint,
    productionDependencies: {
      count: productionDependencies.length,
      packages: productionDependencies,
    },
    cleanInstallContext: {
      packageManager: pnpmBin,
      projectPackageJson: {
        name: 'ship-sdk-footprint-consumer',
        private: true,
        type: 'module',
      },
      command: `pnpm add ${tarball} --prod --ignore-scripts`,
    },
    status: nodeModulesFootprint.gzipBytes <= limitBytes ? 'pass' : 'fail',
  };

  await mkdir(dirname(artifactPath), { recursive: true });
  await writeFile(artifactPath, `${JSON.stringify(result, null, 2)}\n`);

  const relativeArtifactPath = relative(process.cwd(), artifactPath).replaceAll(sep, '/');
  console.log([
    `SDK footprint ${result.status}: ${sdkPackageJson.name}@${sdkPackageJson.version}`,
    `packed=${result.packedSdk.kb} KB`,
    `installed_production_gzip=${result.productionInstallFootprint.gzipKb} KB`,
    `threshold=${result.threshold.productionInstallGzipKb} KB`,
    `artifact=${relativeArtifactPath}`,
  ].join(' '));

  if (result.status !== 'pass') {
    throw new Error(`SDK production install footprint ${nodeModulesFootprint.gzipBytes} bytes exceeds threshold ${limitBytes} bytes`);
  }
} finally {
  await rm(tempRoot, { recursive: true, force: true });
}

async function readProductionDependencyTree(cwd) {
  const result = await run(pnpmBin, ['list', '--prod', '--depth', 'Infinity', '--json'], { cwd });
  try {
    return JSON.parse(result.stdout || '[]');
  } catch (error) {
    throw new Error(`Failed to parse pnpm production dependency tree: ${error.message}`);
  }
}

function collectProductionDependencies(tree, rootPackageName) {
  const packages = new Map();

  function visit(node) {
    for (const dependency of Object.values(node.dependencies ?? {})) {
      if (dependency.name && dependency.name !== rootPackageName) {
        packages.set(`${dependency.name}@${dependency.version ?? 'unknown'}`, {
          name: dependency.name,
          version: dependency.version ?? null,
          path: dependency.path ? relative(repoRoot, dependency.path).replaceAll(sep, '/') : null,
        });
      }
      visit(dependency);
    }
  }

  for (const root of Array.isArray(tree) ? tree : [tree]) {
    visit(root);
  }

  return [...packages.values()].sort((a, b) => `${a.name}@${a.version}`.localeCompare(`${b.name}@${b.version}`));
}

async function measureDirectory(root) {
  const files = await collectFiles(root);
  let rawBytes = 0;
  const gzipParts = [];

  for (const filePath of files) {
    const file = await readFile(filePath);
    rawBytes += file.byteLength;
    gzipParts.push(Buffer.from(`\n-- ${relative(root, filePath).replaceAll(sep, '/')} --\n`));
    gzipParts.push(file);
  }

  const gzipBytes = gzipSync(Buffer.concat(gzipParts), { level: 9 }).byteLength;
  return {
    path: relative(repoRoot, root).replaceAll(sep, '/'),
    fileCount: files.length,
    rawBytes,
    rawKb: toKb(rawBytes),
    gzipBytes,
    gzipKb: toKb(gzipBytes),
  };
}

async function collectFiles(root) {
  const files = [];

  async function walk(dir) {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const filePath = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(filePath);
      } else if (entry.isFile()) {
        files.push(filePath);
      }
    }
  }

  await walk(root);
  files.sort();
  return files;
}

async function sha256(filePath) {
  const hash = createHash('sha256');
  hash.update(await readFile(filePath));
  return hash.digest('hex');
}

async function run(command, args, options = {}) {
  const result = await new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: { ...process.env, TMPDIR: normalizedTmpdir() },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('close', (code) => {
      resolve({ code, stdout, stderr });
    });
    child.on('error', (error) => {
      resolve({ code: 1, stdout, stderr: error.message });
    });
  });

  if (result.code !== 0) {
    throw new Error([
      `${command} ${args.join(' ')} failed with exit code ${result.code}`,
      result.stdout.trim(),
      result.stderr.trim(),
    ].filter(Boolean).join('\n'));
  }

  return result;
}

function parsePositiveInteger(value, fallback) {
  if (value === undefined || value === '') return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`Expected a positive integer byte limit, received: ${value}`);
  }
  return parsed;
}

function toKb(bytes) {
  return Number((bytes / 1024).toFixed(2));
}

function normalizedTmpdir() {
  return tmpdir().replace(/^"|"$/g, '');
}
