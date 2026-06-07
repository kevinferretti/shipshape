#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const requestedScopes = new Set(
  process.argv
    .flatMap((arg, index, args) => {
      if (arg === '--scope') {
        return args[index + 1] ? [args[index + 1]] : [];
      }

      if (arg.startsWith('--scope=')) {
        return [arg.slice('--scope='.length)];
      }

      return [];
    })
    .filter(Boolean)
);

const apiSrcDir = path.join(repoRoot, 'api', 'src');
const publicV1RoutesDir = path.join(apiSrcDir, 'routes', 'v1');
const legacyRoutesDir = path.join(apiSrcDir, 'routes');
const sdkPackageDir = path.join(repoRoot, 'sdk');
const publicSdkImportSpecifiers = getPublicPackageImportSpecifiers(
  '@ship/sdk',
  path.join(sdkPackageDir, 'package.json')
);

const sourceExtensions = new Set(['.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs']);
const ignoredDirectoryNames = new Set(['node_modules', 'dist', 'build', 'coverage', '.turbo', '.vite']);
const integrationPackageDirs = getWorkspacePackageDirs('integrations/*');

const violations = [];

if (isScopeEnabled('api')) {
  lintPublicV1RouteBoundary();
}

if (isScopeEnabled('sdk')) {
  lintPackageDoesNotImportApiInternals('sdk/src');
}

if (isScopeEnabled('integrations')) {
  for (const packageDir of integrationPackageDirs) {
    const sourcePath = path.join(packageDir, 'src');
    lintPackageDoesNotImportApiInternals(sourcePath);
    lintIntegrationShipPackageImports(sourcePath);
  }
}

if (violations.length > 0) {
  console.error('Workspace boundary lint failed:');
  for (const violation of violations) {
    console.error(`- ${violation}`);
  }
  process.exit(1);
}

console.log('Workspace boundary lint passed.');

function isScopeEnabled(scope) {
  return requestedScopes.size === 0 || requestedScopes.has(scope);
}

function lintPublicV1RouteBoundary() {
  // Public /api/v1 route modules may depend on public platform layers
  // (api-errors, auth, openapi, scopes, pagination, events, public-api) and
  // intentionally shared domain services. They must not import legacy route
  // handlers from api/src/routes/*.ts because those are internal API surfaces.
  for (const filePath of listSourceFiles(publicV1RoutesDir, { includeTests: false })) {
    const imports = findImports(filePath);

    for (const imported of imports) {
      if (!imported.specifier.startsWith('.')) {
        continue;
      }

      const resolvedPath = resolveRelativeImport(filePath, imported.specifier);
      if (!resolvedPath) {
        continue;
      }

      if (isWithin(resolvedPath, legacyRoutesDir) && !isWithin(resolvedPath, publicV1RoutesDir)) {
        violations.push(
          `${relativeToRepo(filePath)} imports legacy internal route module ${imported.specifier}`
        );
      }
    }
  }
}

function lintPackageDoesNotImportApiInternals(sourcePath) {
  // Public SDK and integration packages must consume the public API contract.
  // Importing @ship/api or api/src couples publishable clients to internal
  // server modules and bypasses the PRD's public/internal boundary.
  const sourceDir = path.join(repoRoot, sourcePath);
  if (!existsSync(sourceDir)) {
    return;
  }

  for (const filePath of listSourceFiles(sourceDir, { includeTests: true })) {
    const imports = findImports(filePath);

    for (const imported of imports) {
      const specifier = imported.specifier;
      const resolvedPath = specifier.startsWith('.')
        ? resolveRelativeImport(filePath, specifier)
        : undefined;

      if (
        specifier === '@ship/api'
        || specifier.startsWith('@ship/api/')
        || specifier.includes('/api/src/')
        || specifier.includes('../api/src')
        || (resolvedPath !== undefined && isWithin(resolvedPath, apiSrcDir))
      ) {
        violations.push(`${relativeToRepo(filePath)} imports API internals via ${specifier}`);
      }
    }
  }
}

function lintIntegrationShipPackageImports(sourcePath) {
  // Integration packages are the reference external consumers. Their only
  // allowed @ship/* dependency is @ship/sdk. Allowed @ship/sdk subpaths are
  // derived from sdk/package.json exports so integrations cannot couple to SDK
  // internals such as @ship/sdk/dist/* or relative imports into sdk/*.
  const sourceDir = path.join(repoRoot, sourcePath);
  if (!existsSync(sourceDir)) {
    return;
  }

  for (const filePath of listSourceFiles(sourceDir, { includeTests: true })) {
    const imports = findImports(filePath);

    for (const imported of imports) {
      const specifier = imported.specifier;

      if (isSdkPackageImport(specifier) && !publicSdkImportSpecifiers.has(specifier)) {
        violations.push(
          `${relativeToRepo(filePath)} imports non-public SDK path ${specifier}; integrations must use exported @ship/sdk entry points`
        );
        continue;
      }

      if (specifier.startsWith('@ship/') && !isSdkPackageImport(specifier)) {
        violations.push(
          `${relativeToRepo(filePath)} imports non-public workspace package ${specifier}; integrations must use @ship/sdk`
        );
        continue;
      }

      if (specifier.startsWith('.')) {
        const resolvedPath = resolveRelativeImport(filePath, specifier);
        if (resolvedPath !== undefined && isWithin(resolvedPath, sdkPackageDir)) {
          violations.push(
            `${relativeToRepo(filePath)} imports SDK internals via ${specifier}; integrations must use exported @ship/sdk entry points`
          );
        }
      }
    }
  }
}

function isSdkPackageImport(specifier) {
  return specifier === '@ship/sdk' || specifier.startsWith('@ship/sdk/');
}

function getPublicPackageImportSpecifiers(packageName, packageJsonPath) {
  const packageJson = JSON.parse(readFileSync(packageJsonPath, 'utf8'));
  const exportMap = packageJson.exports;

  if (!exportMap || typeof exportMap !== 'object') {
    return new Set([packageName]);
  }

  return new Set(
    Object.keys(exportMap).map((exportPath) => {
      if (exportPath === '.') {
        return packageName;
      }

      return `${packageName}/${exportPath.replace(/^\.\//, '')}`;
    })
  );
}

function getWorkspacePackageDirs(workspacePattern) {
  const workspacePatterns = readWorkspacePackagePatterns();

  if (!workspacePatterns.includes(workspacePattern)) {
    return [];
  }

  return expandSingleStarWorkspacePattern(workspacePattern).filter((packageDir) =>
    existsSync(path.join(repoRoot, packageDir, 'package.json'))
  );
}

function readWorkspacePackagePatterns() {
  const workspaceYaml = readFileSync(path.join(repoRoot, 'pnpm-workspace.yaml'), 'utf8');
  const patterns = [];
  let readingPackages = false;
  let packageListIndentation;

  for (const rawLine of workspaceYaml.split(/\r?\n/)) {
    const line = rawLine.replace(/\s+#.*$/, '');

    if (/^packages:\s*$/.test(line)) {
      readingPackages = true;
      packageListIndentation = undefined;
      continue;
    }

    if (!readingPackages) {
      continue;
    }

    if (/^\S/.test(line) && !/^packages:\s*$/.test(line)) {
      break;
    }

    const match = /^(\s*)-\s+['"]?([^'"]+)['"]?\s*$/.exec(line);
    if (!match) {
      continue;
    }

    packageListIndentation ??= match[1].length;

    if (match[1].length === packageListIndentation) {
      patterns.push(match[2]);
    }
  }

  return patterns;
}

function expandSingleStarWorkspacePattern(workspacePattern) {
  const starIndex = workspacePattern.indexOf('*');

  if (starIndex === -1) {
    return existsSync(path.join(repoRoot, workspacePattern)) ? [workspacePattern] : [];
  }

  if (workspacePattern.indexOf('*', starIndex + 1) !== -1) {
    throw new Error(`Unsupported workspace pattern with multiple wildcards: ${workspacePattern}`);
  }

  const prefix = workspacePattern.slice(0, starIndex);
  const suffix = workspacePattern.slice(starIndex + 1);
  const parentDir = path.join(repoRoot, prefix);

  if (!existsSync(parentDir)) {
    return [];
  }

  return readdirSync(parentDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => `${prefix}${entry.name}${suffix}`)
    .filter((packageDir) => existsSync(path.join(repoRoot, packageDir)))
    .sort();
}

function listSourceFiles(directory, options) {
  if (!existsSync(directory)) {
    return [];
  }

  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    if (ignoredDirectoryNames.has(entry.name)) {
      return [];
    }

    const entryPath = path.join(directory, entry.name);

    if (entry.isDirectory()) {
      return listSourceFiles(entryPath, options);
    }

    if (!entry.isFile()) {
      return [];
    }

    const extension = path.extname(entry.name);
    const isTestFile = /\.(test|spec)\.[cm]?[tj]sx?$/.test(entry.name);

    if (!sourceExtensions.has(extension) || (!options.includeTests && isTestFile)) {
      return [];
    }

    return [entryPath];
  });
}

function findImports(filePath) {
  const source = readFileSync(filePath, 'utf8');
  const importPattern =
    /(?:\bimport\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?|\bexport\s+(?:type\s+)?[\s\S]*?\s+from\s+|\bimport\s*\(\s*)['"]([^'"]+)['"]/g;

  return [...source.matchAll(importPattern)]
    .map((match) => match[1])
    .filter((specifier) => specifier !== undefined)
    .map((specifier) => ({ specifier }));
}

function resolveRelativeImport(fromFilePath, specifier) {
  const basePath = path.resolve(path.dirname(fromFilePath), specifier);
  const candidates = getImportCandidates(basePath);
  const existingCandidate = candidates.find((candidate) =>
    existsSync(candidate) && statSync(candidate).isFile()
  );

  return normalizePath(existingCandidate ?? basePath);
}

function getImportCandidates(basePath) {
  const extension = path.extname(basePath);

  if (extension === '.js' || extension === '.jsx' || extension === '.mjs' || extension === '.cjs') {
    const withoutExtension = basePath.slice(0, -extension.length);
    return [
      `${withoutExtension}.ts`,
      `${withoutExtension}.tsx`,
      basePath,
    ];
  }

  if (extension) {
    return [basePath];
  }

  return [
    `${basePath}.ts`,
    `${basePath}.tsx`,
    `${basePath}.js`,
    `${basePath}.jsx`,
    path.join(basePath, 'index.ts'),
    path.join(basePath, 'index.tsx'),
    path.join(basePath, 'index.js'),
    path.join(basePath, 'index.jsx'),
  ];
}

function isWithin(childPath, parentPath) {
  const relativePath = path.relative(normalizePath(parentPath), normalizePath(childPath));
  return relativePath === '' || (!relativePath.startsWith('..') && !path.isAbsolute(relativePath));
}

function normalizePath(filePath) {
  return path.normalize(filePath);
}

function relativeToRepo(filePath) {
  return path.relative(repoRoot, filePath).split(path.sep).join('/');
}
