# ShipShape Audit Report

Generated: 2026-05-25

## Gate Status

Local audit gate: `PASS`

All eight audit categories now have before/after evidence or current-pass evidence in `audit/artifacts/`.

## Category Summary

| Category | Result | Evidence |
| --- | --- | --- |
| 1. Type safety | Pass | Baseline `4691` total violations to `3086`, a `34.2%` reduction. Runtime-source total dropped `3580` to `2352`. Evidence: `audit/artifacts/baseline/static-2026-05-24T16-21-08-846Z-4356c5bc/metrics.json` and `audit/artifacts/type-safety-auth-context/static-2026-05-24T19-26-17-033Z-0069a7d3/metrics.json`. |
| 2. Bundle size | Pass for initial load | Initial page-load bundle dropped from `2090.1 KB` to `349.4 KB` raw and `101.8 KB` gzip. Initial JS dropped from `2025.1 KB` to `285.8 KB`. Current total emitted JS/CSS is `2291.5 KB`; largest lazy chunk is `817.2 KB`. Evidence: `audit/artifacts/category2-after/bundle-2026-05-25T02-28-26-748Z-b5c18906/metrics.json`. |
| 3. API response time | Pass | Three measured P95 improvements exceed 20%: search mentions `210.9ms` to `55.2ms`, document fetch `116.5ms` to `52.0ms`, my-week dashboard `178.2ms` to `98.9ms`. Evidence: `audit/artifacts/category3-before/api-2026-05-24T20-32-09-077Z-11c47310/metrics.json` and `audit/artifacts/category3-after/api-2026-05-24T20-36-25-961Z-11c47310/metrics.json`. |
| 4. Database query efficiency | Pass | Query count reductions: view document `4` to `3`, list issues `5` to `4`, search content `5` to `4`. N+1 detection remains false across measured flows. Evidence: `audit/CATEGORY_4_DB_QUERY_IMPROVEMENT.md` and category 4 database artifacts. |
| 5. Test coverage quality | Pass locally | Current verification passes API Vitest `455` tests and web Vitest `155` tests. Category 5 implementation evidence documents added API/E2E coverage. Evidence: `audit/CATEGORY5_TEST_IMPROVEMENTS.md`. |
| 6. Runtime errors / edge cases | Pass | Three verified runtime/error-handling gaps have before/after proof: malformed document ID handling, network/server failure recovery, and error-boundary behavior. Evidence: `audit/category6-error-handling-improvements.md` plus category 6 proof JSON artifacts. |
| 7. Accessibility | Pass | Critical/serious axe nodes dropped from `28` to `0`; color contrast failures dropped from `24` to `0`; Lighthouse accessibility remains `98` on sampled routes. Evidence: `audit/artifacts/category7-accessibility-improvement.md` and category 7 artifacts. |
| 8. Security | Pass | Live security probe complete with no findings, all checks passing, manual review complete, and `0` high/critical dependency CVEs. Evidence: `audit/artifacts/category8-after/security-2026-05-25T02-22-51-756Z-b5c18906/metrics.json`. |

## Verification Commands

These commands were run locally after the latest fixes:

| Command | Result |
| --- | --- |
| `pnpm --filter @ship/web test` | Pass: 18 files, 155 tests |
| `DATABASE_URL=postgresql://ship:ship_dev_password@localhost:5432/ship_dev pnpm --filter @ship/api db:migrate && pnpm --filter @ship/api test` | Pass: 28 files, 455 tests |
| `pnpm audit --json` | Pass: 0 advisories |
| `node audit/scripts/run-bundle-audit.mjs --phase category2-after` | Pass: category 2 artifacts generated |
| `node audit/scripts/security-probe.mjs --phase category8-after --base-url http://127.0.0.1:3000 --manual-review audit/manual/security-review.json` | Pass: category 8 artifacts generated |

## Security Fix Evidence

Dependency security was remediated through reproducible `pnpm-workspace.yaml` overrides and a refreshed `pnpm-lock.yaml`. The clean `pnpm audit --json` result is also captured inside the latest Category 8 probe artifact:

- `high_and_critical_dependency_cves`: `0`
- `findings`: `[]`
- Passing checks include auth/session, CSRF, rate-limit headers, input sanitization, stored/reflected vector handling, verbose error leakage, unauthenticated WebSocket rejection, authenticated WebSocket validation, and member-role privilege escalation.
