# Bundle Audit Methodology

Command: `node audit/scripts/run-bundle-audit.mjs --phase category2-after`

The script builds `shared`, runs the web TypeScript compiler, runs Vite production build with an empty `VITE_API_URL`, then measures emitted JS and CSS assets under `web/dist`.

It defines the PRD bundle deliverables as follows:

- Total production bundle size: raw KB of production JS and CSS assets emitted under `web/dist/assets`, excluding source maps and non-code static assets.
- Initial page load bundle size: raw KB and gzip KB of JS chunks required by the Vite entry chunk plus CSS stylesheets linked from `web/dist/index.html`, before dynamic imports load.
- Initial page load JS size: raw KB and gzip KB of JS chunks required by the Vite entry chunk, before dynamic imports load.
- Largest chunk: largest emitted JS chunk by raw byte size, with gzip KB recorded as supporting evidence.
- Number of chunks: emitted JS chunk count.
- Top 3 largest dependencies: third-party package contributions by actual Rollup rendered module bytes in emitted JS chunks, not installed `node_modules` size.
- Unused dependencies identified: declared frontend runtime dependencies with no detected production import, reported as static-analysis candidates.

The script also records deterministic SVG/HTML treemap artifacts sized by emitted JS chunk bytes and a `bundle-stats.json` artifact with the Rollup chunk/module map used for dependency attribution.
