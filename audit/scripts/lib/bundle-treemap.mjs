import path from 'node:path';
import { ensureDir, formatKb, writeText } from './common.mjs';

const SVG_WIDTH = 1200;
const SVG_HEIGHT = 720;
const PADDING = 24;
const HEADER_HEIGHT = 86;
const TABLE_LIMIT = 35;
const RECT_LIMIT = 28;

const COLORS = [
  '#2563eb',
  '#16a34a',
  '#dc2626',
  '#9333ea',
  '#ea580c',
  '#0891b2',
  '#4f46e5',
  '#be123c',
  '#0f766e',
  '#a16207',
  '#7c3aed',
  '#15803d',
];

export async function writeBundleTreemapArtifacts({ runDir, title, chunks, totalBytes }) {
  await ensureDir(runDir);
  const normalizedChunks = normalizeChunks(chunks);
  const items = collapseSmallChunks(normalizedChunks);
  const rects = layoutTreemap(items, PADDING, HEADER_HEIGHT, SVG_WIDTH - (PADDING * 2), 440);
  const svg = renderSvg({ title, rects, totalBytes, chunkCount: normalizedChunks.length });
  const html = renderHtml({ title, svg, chunks: normalizedChunks, totalBytes });

  const svgPath = path.join(runDir, 'bundle-treemap.svg');
  const htmlPath = path.join(runDir, 'bundle-treemap.html');
  await writeText(svgPath, svg);
  await writeText(htmlPath, html);

  return {
    html: 'bundle-treemap.html',
    svg: 'bundle-treemap.svg',
  };
}

function normalizeChunks(chunks) {
  return (chunks || [])
    .filter((chunk) => Number.isFinite(Number(chunk.size_bytes)) && Number(chunk.size_bytes) > 0)
    .map((chunk) => ({
      name: String(chunk.name || 'unknown'),
      size_bytes: Number(chunk.size_bytes),
      size_kb: Number.isFinite(Number(chunk.size_kb)) ? Number(chunk.size_kb) : formatKb(Number(chunk.size_bytes)),
      gzip_kb: Number.isFinite(Number(chunk.gzip_kb)) ? Number(chunk.gzip_kb) : null,
    }))
    .sort((a, b) => b.size_bytes - a.size_bytes || a.name.localeCompare(b.name));
}

function collapseSmallChunks(chunks) {
  const visible = chunks.slice(0, RECT_LIMIT);
  const remainder = chunks.slice(RECT_LIMIT);
  const remainderBytes = remainder.reduce((sum, chunk) => sum + chunk.size_bytes, 0);
  if (remainderBytes > 0) {
    visible.push({
      name: `Other ${remainder.length} chunks`,
      size_bytes: remainderBytes,
      size_kb: formatKb(remainderBytes),
      gzip_kb: null,
    });
  }
  return visible;
}

function layoutTreemap(items, x, y, width, height) {
  const total = items.reduce((sum, item) => sum + item.size_bytes, 0);
  if (total <= 0 || items.length === 0) return [];
  return splitLayout(items, x, y, width, height);
}

function splitLayout(items, x, y, width, height) {
  if (items.length === 0) return [];
  if (items.length === 1) {
    return [{ ...items[0], x, y, width, height }];
  }

  const total = items.reduce((sum, item) => sum + item.size_bytes, 0);
  let running = 0;
  let splitIndex = 1;
  for (let index = 0; index < items.length - 1; index += 1) {
    const nextRunning = running + items[index].size_bytes;
    if (Math.abs((total / 2) - nextRunning) <= Math.abs((total / 2) - running)) {
      running = nextRunning;
      splitIndex = index + 1;
    } else {
      break;
    }
  }

  const first = items.slice(0, splitIndex);
  const second = items.slice(splitIndex);
  const firstTotal = first.reduce((sum, item) => sum + item.size_bytes, 0);
  const ratio = firstTotal / total;

  if (width >= height) {
    const firstWidth = Math.max(1, Math.round(width * ratio));
    return [
      ...splitLayout(first, x, y, firstWidth, height),
      ...splitLayout(second, x + firstWidth, y, width - firstWidth, height),
    ];
  }

  const firstHeight = Math.max(1, Math.round(height * ratio));
  return [
    ...splitLayout(first, x, y, width, firstHeight),
    ...splitLayout(second, x, y + firstHeight, width, height - firstHeight),
  ];
}

function renderSvg({ title, rects, totalBytes, chunkCount }) {
  const totalKb = formatKb(totalBytes || rects.reduce((sum, item) => sum + item.size_bytes, 0));
  const legendY = 572;
  const tableRows = rects.slice(0, 10).map((rect, index) => {
    const percent = totalBytes ? ((rect.size_bytes / totalBytes) * 100).toFixed(1) : '0.0';
    return `<text x="${PADDING}" y="${legendY + 24 + (index * 18)}" class="legend">${index + 1}. ${escapeXml(shortName(rect.name, 78))} - ${formatKb(rect.size_bytes)} KB (${percent}%)</text>`;
  }).join('\n');

  const rectElements = rects.map((rect, index) => {
    const fill = COLORS[index % COLORS.length];
    const label = rect.width > 110 && rect.height > 46
      ? `<text x="${rect.x + 10}" y="${rect.y + 23}" class="label">${escapeXml(shortName(rect.name, Math.max(12, Math.floor(rect.width / 8))))}</text>
<text x="${rect.x + 10}" y="${rect.y + 42}" class="sublabel">${formatKb(rect.size_bytes)} KB</text>`
      : '';
    return `<g>
<rect x="${rect.x}" y="${rect.y}" width="${Math.max(0, rect.width - 2)}" height="${Math.max(0, rect.height - 2)}" rx="3" fill="${fill}" />
${label}
</g>`;
  }).join('\n');

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${SVG_WIDTH}" height="${SVG_HEIGHT}" viewBox="0 0 ${SVG_WIDTH} ${SVG_HEIGHT}" role="img" aria-labelledby="title desc">
<title id="title">${escapeXml(title)}</title>
<desc id="desc">Production frontend bundle treemap sized by emitted JavaScript chunk bytes.</desc>
<style>
  .bg { fill: #f8fafc; }
  .title { fill: #0f172a; font: 700 24px Arial, sans-serif; }
  .meta { fill: #475569; font: 14px Arial, sans-serif; }
  .label { fill: #ffffff; font: 700 13px Arial, sans-serif; }
  .sublabel { fill: #e2e8f0; font: 12px Arial, sans-serif; }
  .legend { fill: #1e293b; font: 12px Arial, sans-serif; }
</style>
<rect class="bg" x="0" y="0" width="${SVG_WIDTH}" height="${SVG_HEIGHT}" />
<text class="title" x="${PADDING}" y="38">${escapeXml(title)}</text>
<text class="meta" x="${PADDING}" y="64">Total JS/CSS assets: ${totalKb} KB. JS chunk count: ${chunkCount}. Rectangles are sized by raw JS bytes.</text>
${rectElements}
${tableRows}
</svg>
`;
}

function renderHtml({ title, svg, chunks, totalBytes }) {
  const rows = chunks.slice(0, TABLE_LIMIT).map((chunk, index) => {
    const percent = totalBytes ? ((chunk.size_bytes / totalBytes) * 100).toFixed(2) : '0.00';
    return `<tr><td>${index + 1}</td><td><code>${escapeHtml(chunk.name)}</code></td><td>${formatKb(chunk.size_bytes)}</td><td>${chunk.gzip_kb ?? ''}</td><td>${percent}%</td></tr>`;
  }).join('\n');

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>${escapeHtml(title)}</title>
  <style>
    body { margin: 0; background: #f8fafc; color: #0f172a; font-family: Arial, sans-serif; }
    main { max-width: 1240px; margin: 0 auto; padding: 24px; }
    svg { display: block; width: 100%; height: auto; border: 1px solid #cbd5e1; background: #f8fafc; }
    table { width: 100%; margin-top: 24px; border-collapse: collapse; font-size: 14px; background: #ffffff; }
    th, td { border: 1px solid #cbd5e1; padding: 8px 10px; text-align: left; }
    th { background: #e2e8f0; }
    code { font-family: Consolas, "Liberation Mono", monospace; font-size: 13px; }
  </style>
</head>
<body>
<main>
${svg}
<table>
  <thead>
    <tr><th>Rank</th><th>Chunk</th><th>Size KB</th><th>Gzip KB</th><th>Share</th></tr>
  </thead>
  <tbody>
${rows}
  </tbody>
</table>
</main>
</body>
</html>
`;
}

function shortName(value, maxLength) {
  const basename = value.split('/').pop() || value;
  if (basename.length <= maxLength) return basename;
  return `${basename.slice(0, Math.max(1, maxLength - 1))}...`;
}

function escapeXml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function escapeHtml(value) {
  return escapeXml(value).replaceAll("'", '&#39;');
}
