import fsp from 'node:fs/promises';
import path from 'node:path';
import { buildManifest, buildRunContext, categoryRequirementReport, createRun, formatKb, getArg, gzipSizeBytes, hasFlag, pathExists, readJson, repoRoot, runCommand, writeJson, writeStandardRunFiles } from './lib/common.mjs';
import { writeBundleTreemapArtifacts } from './lib/bundle-treemap.mjs';

const phase = getArg('phase', 'baseline');
const suite = 'bundle';
const skipBuild = hasFlag('skip-build');
const { runId, runDir, git } = await createRun(phase, suite);
const commandLogs = [];
const bundleStatsPath = path.join(runDir, 'bundle-stats.json');
const deliverableDefinitions = {
  total_production_bundle_size_kb: 'Raw KB of production JS and CSS assets emitted under web/dist/assets, excluding source maps and non-code static assets.',
  initial_page_load_bundle_size_kb: 'Raw KB of JS chunks required by the Vite entry chunk and CSS stylesheets linked from web/dist/index.html before dynamic imports load.',
  initial_page_load_bundle_gzip_kb: 'Gzip KB for the initial page load JS chunks plus linked CSS stylesheets, summed per emitted file.',
  initial_page_load_js_size_kb: 'Raw KB of JS chunks required by the Vite entry chunk before dynamic imports load.',
  initial_page_load_js_gzip_kb: 'Gzip KB of JS chunks required by the Vite entry chunk before dynamic imports load, summed per emitted file.',
  largest_chunk_name_and_size: 'Largest emitted JS chunk by raw byte size, with gzip KB recorded as supporting evidence.',
  chunk_count: 'Count of emitted JS chunks only.',
  top_3_largest_dependencies: 'Third-party package contributions by actual Rollup rendered module bytes in emitted JS chunks, not installed node_modules size.',
  unused_dependencies_identified: 'Declared frontend runtime dependencies with no detected production import, reported as static-analysis candidates.',
};

if (!skipBuild) {
  commandLogs.push(runCommand('pnpm', ['--filter', '@ship/shared', 'build']));
  commandLogs.push(runCommand('pnpm', ['--filter', '@ship/web', 'exec', 'tsc']));
  commandLogs.push(runCommand('pnpm', ['--filter', '@ship/web', 'exec', 'vite', 'build'], {
    env: {
      AUDIT_BUNDLE_STATS_PATH: bundleStatsPath,
      VITE_API_URL: '',
    },
  }));
}

await writeJson(path.join(runDir, 'build-command-logs.json'), commandLogs);

const distDir = path.join(repoRoot, 'web/dist');
const missing = [];
let bundleValues = {
  total_production_bundle_size_kb: null,
  initial_page_load_bundle_size_kb: null,
  initial_page_load_bundle_gzip_kb: null,
  initial_page_load_js_size_kb: null,
  initial_page_load_js_gzip_kb: null,
  largest_chunk_name_and_size: null,
  chunk_count: null,
  top_3_largest_dependencies: [],
  unused_dependencies_identified: [],
};
let extra = {};
let treemapArtifacts = null;

if (!(await pathExists(distDir))) {
  missing.push('web/dist is missing. Run audit:bundle without --skip-build after dependencies are installed.');
} else {
  const assetDir = path.join(distDir, 'assets');
  const allFiles = await collectDistFiles(distDir);
  const assetFiles = allFiles.filter((filePath) => /\.(js|css)$/.test(filePath));
  const chunkFiles = assetFiles.filter((filePath) => filePath.endsWith('.js'));
  const chunks = [];
  for (const filePath of chunkFiles) {
    const stat = await fsp.stat(filePath);
    const gzipBytes = await gzipSizeBytes(filePath);
    chunks.push({
      name: path.relative(distDir, filePath).replaceAll(path.sep, '/'),
      size_bytes: stat.size,
      size_kb: formatKb(stat.size),
      gzip_bytes: gzipBytes,
      gzip_kb: formatKb(gzipBytes),
    });
  }
  chunks.sort((a, b) => b.size_bytes - a.size_bytes);
  const totalBytes = await sumFileSizes(assetFiles);
  const dependencyAnalysis = await analyzeDependencies(bundleStatsPath);
  if (!dependencyAnalysis.bundle_stats_available) {
    missing.push('Bundle stats artifact is missing. Run audit:bundle without --skip-build so Vite can emit actual bundled dependency sizes.');
  }
  treemapArtifacts = await writeBundleTreemapArtifacts({
    runDir,
    title: `Ship frontend bundle treemap (${runId})`,
    chunks,
    totalBytes,
  });
  const initialPageLoad = await analyzeInitialPageLoad({
    distDir,
    chunks,
    bundleStatsPath,
  });
  if (!initialPageLoad.available) {
    missing.push(...initialPageLoad.missing);
  }
  bundleValues = {
    total_production_bundle_size_kb: formatKb(totalBytes),
    initial_page_load_bundle_size_kb: initialPageLoad.available ? formatKb(initialPageLoad.total_bytes) : null,
    initial_page_load_bundle_gzip_kb: initialPageLoad.available ? formatKb(initialPageLoad.total_gzip_bytes) : null,
    initial_page_load_js_size_kb: initialPageLoad.available ? formatKb(initialPageLoad.js_bytes) : null,
    initial_page_load_js_gzip_kb: initialPageLoad.available ? formatKb(initialPageLoad.js_gzip_bytes) : null,
    bundle_visualization_treemap: treemapArtifacts.html,
    largest_chunk_name_and_size: chunks[0] ? { name: chunks[0].name, size_kb: chunks[0].size_kb, gzip_kb: chunks[0].gzip_kb } : null,
    chunk_count: chunkFiles.length,
    top_3_largest_dependencies: dependencyAnalysis.top_3_largest_dependencies,
    unused_dependencies_identified: dependencyAnalysis.unused_dependencies_identified,
  };
  extra = {
    asset_dir: path.relative(repoRoot, assetDir).replaceAll(path.sep, '/'),
    chunks,
    dependency_contributions: dependencyAnalysis.dependency_contributions,
    initial_page_load: initialPageLoad.available ? initialPageLoad.details : null,
    treemap_artifacts: treemapArtifacts,
    total_asset_bytes: totalBytes,
  };
}

const buildFailed = commandLogs.some((log) => !log.ok);
if (buildFailed) missing.push('Production frontend build command failed. See build-command-logs.json.');

const manifest = await buildManifest({ phase, suite, runId, git });
const runContext = await buildRunContext({
  includeLockfileHash: true,
  includeEnvironment: true,
  includeFeatureFlags: true,
  extra: {
    skip_build: skipBuild,
    build_commands: commandLogs.map(({ command, status, ok }) => ({ command, status, ok })),
  },
});
const metrics = {
  status: missing.length === 0 ? 'complete' : 'incomplete',
  missing_fields: missing,
  deliverable_definitions: deliverableDefinitions,
  deliverable_values: bundleValues,
  build_commands: commandLogs.map(({ command, status, ok }) => ({ command, status, ok })),
  ...extra,
};
const requirementReport = {
  suite,
  status: missing.length === 0 ? 'complete' : 'incomplete',
  categories: [
    categoryRequirementReport('bundle_size', missing.length === 0 ? 'complete' : 'incomplete', bundleValues, missing),
  ],
};
const methodology = `# Bundle Audit Methodology

Command: \`node audit/scripts/run-bundle-audit.mjs --phase ${phase}\`

The script builds \`shared\`, runs the web TypeScript compiler, runs Vite production build with an empty \`VITE_API_URL\`, then measures emitted JS and CSS assets under \`web/dist\`.

It defines the PRD bundle deliverables as follows:

- Total production bundle size: raw KB of production JS and CSS assets emitted under \`web/dist/assets\`, excluding source maps and non-code static assets.
- Initial page load bundle size: raw KB and gzip KB of JS chunks required by the Vite entry chunk plus CSS stylesheets linked from \`web/dist/index.html\`, before dynamic imports load.
- Initial page load JS size: raw KB and gzip KB of JS chunks required by the Vite entry chunk, before dynamic imports load.
- Largest chunk: largest emitted JS chunk by raw byte size, with gzip KB recorded as supporting evidence.
- Number of chunks: emitted JS chunk count.
- Top 3 largest dependencies: third-party package contributions by actual Rollup rendered module bytes in emitted JS chunks, not installed \`node_modules\` size.
- Unused dependencies identified: declared frontend runtime dependencies with no detected production import, reported as static-analysis candidates.

The script also records deterministic SVG/HTML treemap artifacts sized by emitted JS chunk bytes and a \`bundle-stats.json\` artifact with the Rollup chunk/module map used for dependency attribution.
`;

await writeStandardRunFiles({ runDir, manifest, runContext, metrics, requirementReport, methodology });
console.log(`Bundle audit complete. Artifacts: ${path.relative(process.cwd(), runDir)}`);

async function collectDistFiles(root) {
  if (!(await pathExists(root))) return [];
  const output = [];
  async function walk(dir) {
    const entries = await fsp.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const filePath = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(filePath);
      else output.push(filePath);
    }
  }
  await walk(root);
  return output;
}

async function sumFileSizes(files) {
  let total = 0;
  for (const filePath of files) total += (await fsp.stat(filePath)).size;
  return total;
}

async function analyzeInitialPageLoad({ distDir, chunks, bundleStatsPath }) {
  const missing = [];
  if (!(await pathExists(bundleStatsPath))) {
    return { available: false, missing: ['Initial page load bundle size requires bundle-stats.json.'] };
  }

  const stats = await readJson(bundleStatsPath);
  const entryChunk = (stats.chunks || []).find((chunk) => chunk.isEntry);
  if (!entryChunk) {
    return { available: false, missing: ['Initial page load bundle size requires an entry chunk in bundle-stats.json.'] };
  }

  const statsByFile = new Map((stats.chunks || []).map((chunk) => [chunk.fileName, chunk]));
  const initialChunkNames = collectStaticChunkImports(entryChunk.fileName, statsByFile);
  const chunksByName = new Map(chunks.map((chunk) => [chunk.name, chunk]));
  const initialJsChunks = Array.from(initialChunkNames)
    .map((name) => chunksByName.get(name))
    .filter(Boolean)
    .sort((left, right) => right.size_bytes - left.size_bytes || left.name.localeCompare(right.name));

  if (initialJsChunks.length === 0) {
    missing.push('Initial page load bundle size could not match entry JS chunks to emitted assets.');
  }

  const initialCssAssets = await collectInitialCssAssets(distDir);
  const jsBytes = initialJsChunks.reduce((sum, chunk) => sum + chunk.size_bytes, 0);
  const jsGzipBytes = initialJsChunks.reduce((sum, chunk) => sum + chunk.gzip_bytes, 0);
  const cssBytes = initialCssAssets.reduce((sum, asset) => sum + asset.size_bytes, 0);
  const cssGzipBytes = initialCssAssets.reduce((sum, asset) => sum + asset.gzip_bytes, 0);

  return {
    available: missing.length === 0,
    missing,
    js_bytes: jsBytes,
    js_gzip_bytes: jsGzipBytes,
    total_bytes: jsBytes + cssBytes,
    total_gzip_bytes: jsGzipBytes + cssGzipBytes,
    details: {
      entry_chunk: entryChunk.fileName,
      js_chunks: initialJsChunks.map((chunk) => ({
        name: chunk.name,
        size_bytes: chunk.size_bytes,
        size_kb: chunk.size_kb,
        gzip_bytes: chunk.gzip_bytes,
        gzip_kb: chunk.gzip_kb,
      })),
      css_assets: initialCssAssets,
      js_bytes: jsBytes,
      js_gzip_bytes: jsGzipBytes,
      css_bytes: cssBytes,
      css_gzip_bytes: cssGzipBytes,
      total_bytes: jsBytes + cssBytes,
      total_gzip_bytes: jsGzipBytes + cssGzipBytes,
    },
  };
}

function collectStaticChunkImports(entryFileName, statsByFile) {
  const seen = new Set();
  const stack = [entryFileName];
  while (stack.length > 0) {
    const fileName = stack.pop();
    if (!fileName || seen.has(fileName)) continue;
    seen.add(fileName);
    const chunk = statsByFile.get(fileName);
    for (const importedFileName of chunk?.imports || []) {
      stack.push(importedFileName);
    }
  }
  return seen;
}

async function collectInitialCssAssets(distDir) {
  const indexHtmlPath = path.join(distDir, 'index.html');
  if (!(await pathExists(indexHtmlPath))) return [];

  const html = await fsp.readFile(indexHtmlPath, 'utf8');
  const stylesheetNames = Array.from(html.matchAll(/<link\b[^>]*>/gi))
    .filter(([tag]) => /\brel=["']stylesheet["']/i.test(tag))
    .map(([tag]) => tag.match(/\bhref=["']([^"']+)["']/i)?.[1])
    .filter(Boolean)
    .map((href) => href.replace(/[?#].*$/, '').replace(/^\/+/, ''))
    .filter((href) => href.startsWith('assets/') && href.endsWith('.css'));

  const uniqueStylesheetNames = Array.from(new Set(stylesheetNames));
  const assets = [];
  for (const name of uniqueStylesheetNames) {
    const filePath = path.join(distDir, name);
    if (!(await pathExists(filePath))) continue;
    const stat = await fsp.stat(filePath);
    const gzipBytes = await gzipSizeBytes(filePath);
    assets.push({
      name,
      size_bytes: stat.size,
      size_kb: formatKb(stat.size),
      gzip_bytes: gzipBytes,
      gzip_kb: formatKb(gzipBytes),
    });
  }
  return assets.sort((left, right) => right.size_bytes - left.size_bytes || left.name.localeCompare(right.name));
}

async function analyzeDependencies(bundleStatsPath) {
  const webPackage = await readJson(path.join(repoRoot, 'web/package.json'));
  const dependencies = Object.keys(webPackage.dependencies || {});
  const sourceImports = await collectImportSpecifiers(path.join(repoRoot, 'web/src'));
  const dependencyContributions = await collectBundledDependencyContributions(bundleStatsPath);

  const unused = dependencies.filter((dependency) => {
    if (dependency === '@ship/shared') return false;
    return !sourceImports.some((specifier) => specifier === dependency || specifier.startsWith(`${dependency}/`));
  });

  return {
    bundle_stats_available: await pathExists(bundleStatsPath),
    dependency_contributions: dependencyContributions,
    top_3_largest_dependencies: dependencyContributions.slice(0, 3),
    unused_dependencies_identified: unused,
  };
}

async function collectBundledDependencyContributions(bundleStatsPath) {
  if (!(await pathExists(bundleStatsPath))) return [];

  const stats = await readJson(bundleStatsPath);
  const packages = new Map();

  for (const chunk of stats.chunks || []) {
    for (const moduleInfo of chunk.modules || []) {
      const packageName = packageNameFromModuleId(moduleInfo.id);
      if (!packageName) continue;

      const renderedBytes = Number(moduleInfo.renderedLength || 0);
      if (!Number.isFinite(renderedBytes) || renderedBytes <= 0) continue;

      const existing = packages.get(packageName) || {
        name: packageName,
        rendered_bytes: 0,
        module_count: 0,
        chunks: new Map(),
      };

      existing.rendered_bytes += renderedBytes;
      existing.module_count += 1;
      existing.chunks.set(chunk.fileName, (existing.chunks.get(chunk.fileName) || 0) + renderedBytes);
      packages.set(packageName, existing);
    }
  }

  return Array.from(packages.values())
    .map((item) => ({
      name: item.name,
      bundled_size_kb: formatKb(item.rendered_bytes),
      rendered_bytes: item.rendered_bytes,
      module_count: item.module_count,
      chunks: Array.from(item.chunks.entries())
        .map(([name, renderedBytes]) => ({
          name,
          bundled_size_kb: formatKb(renderedBytes),
          rendered_bytes: renderedBytes,
        }))
        .sort((a, b) => b.rendered_bytes - a.rendered_bytes || a.name.localeCompare(b.name)),
    }))
    .sort((a, b) => b.rendered_bytes - a.rendered_bytes || a.name.localeCompare(b.name));
}

function packageNameFromModuleId(id) {
  const normalized = String(id || '').replaceAll('\\', '/');
  const matches = Array.from(normalized.matchAll(/(?:^|\/)node_modules\/(?:\.pnpm\/[^/]+\/node_modules\/)?((?:@[^/]+\/[^/]+)|[^/]+)(?=\/|$)/g));
  if (matches.length === 0) return null;

  const packageName = matches[matches.length - 1][1];
  return packageName.startsWith('.') ? null : packageName;
}

async function collectImportSpecifiers(root) {
  const files = await collectDistFiles(root);
  const specifiers = [];
  for (const filePath of files.filter((file) => /\.(ts|tsx)$/.test(file))) {
    const source = await fsp.readFile(filePath, 'utf8');
    for (const match of source.matchAll(/\bimport\s+(?:[^'"]*?\s+from\s*)?['"]([^'"]+)['"]|import\s*\(\s*['"]([^'"]+)['"]\s*\)|\bexport\s+[^'"]*?\s+from\s*['"]([^'"]+)['"]/g)) {
      specifiers.push(match[1] || match[2] || match[3]);
    }
  }
  return specifiers;
}
