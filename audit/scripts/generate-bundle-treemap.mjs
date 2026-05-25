import path from 'node:path';
import { getArg, readJson, repoRoot, writeArtifactIndex } from './lib/common.mjs';
import { writeBundleTreemapArtifacts } from './lib/bundle-treemap.mjs';

const runArg = getArg('run');
if (!runArg) {
  throw new Error('Usage: node audit/scripts/generate-bundle-treemap.mjs --run audit/artifacts/<phase>/<bundle-run-id>');
}

const runDir = path.resolve(repoRoot, runArg);
const metrics = await readJson(path.join(runDir, 'metrics.json'));
const runName = path.basename(runDir);
const artifacts = await writeBundleTreemapArtifacts({
  runDir,
  title: `Ship frontend bundle treemap (${runName})`,
  chunks: metrics.chunks || [],
  totalBytes: metrics.total_asset_bytes,
});

await writeArtifactIndex(runDir);
console.log(`Bundle treemap generated: ${artifacts.html}, ${artifacts.svg}`);
