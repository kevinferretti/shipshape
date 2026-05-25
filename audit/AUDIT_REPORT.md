# Baseline Audit Report

Generated: 2026-05-24T01:00:24.525Z

Phase: `baseline`

This report is generated from deterministic artifacts under `audit/artifacts/baseline/`.

## Audit Gate Status

Baseline completeness gate: `BLOCKED`

- Complete categories: 1/8
- Incomplete categories: Type Safety (missing, 1 missing); Api Response Time (missing, 1 missing); Database Query Efficiency (missing, 1 missing); Test Coverage Quality (missing, 1 missing); Runtime Error Edge Case (missing, 1 missing); Accessibility Compliance (missing, 1 missing); Security Audit (missing, 1 missing)

Product behavior improvements must not begin until this gate is `PASS` for all 8 categories.


## Type Safety

### Audit Deliverable

| Metric | Your Baseline |
| --- | --- |
| Total `any` types | MISSING |
| Total type assertions (`as`) | MISSING |
| Total non-null assertions (`!`) | MISSING |
| Total `@ts-ignore` / `@ts-expect-error` | MISSING |
| Strict mode enabled? | MISSING |
| Strict mode error count (if disabled) | MISSING |
| Top 5 violation-dense files | MISSING |


## Bundle Size

### Methodology And Commands

- Command: `node audit/scripts/run-bundle-audit.mjs --phase baseline`
- Methodology: The script builds `shared`, runs the web TypeScript compiler, runs Vite production build with an empty `VITE_API_URL`, then measures emitted JS and CSS assets under `web/dist`.

### Impact Ranking

- High: 2262.7 KB total bundle and 2025.1 KB largest chunk indicate meaningful load-time risk.

### Audit Deliverable

| Metric | Your Baseline |
| --- | --- |
| Total production bundle size | 2262.7 KB |
| Initial page load bundle size (JS + CSS) | 2090.1 KB, gzip 588.6 KB |
| Initial page load JS size | 2025.1 KB, gzip 575.7 KB |
| Largest chunk | assets/index-C2vAyoQ1.js (2025.1 KB, gzip 575.7 KB) |
| Number of chunks | 261 |
| Top 3 largest dependencies | emoji-picker-react (399.6 KB)<br>highlight.js (377.9 KB)<br>yjs (264.9 KB) |
| Unused dependencies identified | @tanstack/query-sync-storage-persister<br>@uswds/uswds |


## Api Response Time

### Audit Deliverable

| Endpoint | P50 | P95 | P99 |
| --- | --- | --- | --- |
| 1. MISSING | MISSING | MISSING | MISSING |
| 2. MISSING | MISSING | MISSING | MISSING |
| 3. MISSING | MISSING | MISSING | MISSING |
| 4. MISSING | MISSING | MISSING | MISSING |
| 5. MISSING | MISSING | MISSING | MISSING |


## Database Query Efficiency

### Audit Deliverable

| User Flow | Total Queries | Slowest Query (ms) | N+1 Detected? |
| --- | --- | --- | --- |
| Load main page | MISSING | MISSING | MISSING |
| View a document | MISSING | MISSING | MISSING |
| List issues | MISSING | MISSING | MISSING |
| Load sprint board | MISSING | MISSING | MISSING |
| Search content | MISSING | MISSING | MISSING |


## Test Coverage Quality

### Audit Deliverable

| Metric | Your Baseline |
| --- | --- |
| Total tests | MISSING |
| Pass / Fail / Flaky | MISSING / MISSING / MISSING |
| Suite runtime | MISSING |
| Critical flows with zero coverage | MISSING |
| Code coverage % (if measured) | MISSING |


## Runtime Error Edge Case

### Audit Deliverable

| Metric | Your Baseline |
| --- | --- |
| Console errors during normal usage | MISSING |
| Unhandled promise rejections (server) | MISSING |
| Network disconnect recovery | MISSING |
| Missing error boundaries | MISSING |
| Silent failures identified | MISSING |


## Accessibility Compliance

### Audit Deliverable

| Metric | Your Baseline |
| --- | --- |
| Lighthouse accessibility score (per page) | MISSING |
| Total Critical/Serious violations | MISSING |
| Keyboard navigation completeness | MISSING |
| Color contrast failures | MISSING |
| Missing ARIA labels or roles | MISSING |


## Security Audit

### Audit Deliverable

| Metric | Your Baseline |
| --- | --- |
| Security probe tool | Runnable: MISSING |
| Auth/session vulnerabilities found | MISSING |
| WebSocket validation failures | MISSING |
| Input sanitization failures | MISSING |
| High/Critical CVEs in dependencies | MISSING |
| CORS/CSP misconfiguration | MISSING |
| Secrets exposure risk | MISSING |
| Rate limiting absent on endpoints | MISSING |
| Verbose error leakage | MISSING |
