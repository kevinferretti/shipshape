# Category 4 Database Query Efficiency Improvement

## Measurement Environment

- Worktree: `C:\dev\shipshape-restart\ship-audit-category-4`
- Branch: `codex/audit-category-4-db-query-efficiency`
- API base URL: `http://localhost:3001`
- Database URL: `postgres://ship:ship_dev_password@localhost:5434/ship_dev`
- Stack: isolated Docker Compose project `ship_audit_cat4`
- Query audit script: `node audit/scripts/db-query-audit.mjs`

## Commands

Before:

```powershell
$env:DATABASE_URL='postgres://ship:ship_dev_password@localhost:5434/ship_dev'
node audit/scripts/db-query-audit.mjs --phase category4-before --base-url http://localhost:3001 --query-log-path audit/tmp/db-query-events.ndjson
```

After:

```powershell
$env:DATABASE_URL='postgres://ship:ship_dev_password@localhost:5434/ship_dev'
node audit/scripts/db-query-audit.mjs --phase category4-after --base-url http://localhost:3001 --query-log-path audit/tmp/db-query-events.ndjson
```

## Results

| User Flow | Before Queries | After Queries | Query Reduction | Before Slowest | After Slowest | N+1 Before/After |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| Load main page | 9 | 8 | 11.1% | 3.3 ms | 3.1 ms | No / No |
| View a document | 4 | 3 | 25.0% | 3.6 ms | 1.8 ms | No / No |
| List issues | 5 | 4 | 20.0% | 4.7 ms | 4.2 ms | No / No |
| Load sprint board | 17 | 14 | 17.6% | 6.1 ms | 4.0 ms | No / No |
| Search content | 5 | 4 | 20.0% | 4.6 ms | 2.3 ms | No / No |

Total across the five audited flows improved from 40 queries to 33 queries, a 17.5% reduction. The PRD target is met by `view a document`, `list issues`, and `search content`.

## Raw Proof

- Before metrics: `audit/artifacts/category4-before/database-2026-05-24T20-31-24-597Z-11c47310/metrics.json`
- After metrics: `audit/artifacts/category4-after/database-2026-05-24T20-33-45-653Z-11c47310/metrics.json`
- Before `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)`: `audit/artifacts/category4-before/database-2026-05-24T20-31-24-597Z-11c47310/explain-raw.json`
- After `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)`: `audit/artifacts/category4-after/database-2026-05-24T20-33-45-653Z-11c47310/explain-raw.json`
- Before query events: `audit/artifacts/category4-before/database-2026-05-24T20-31-24-597Z-11c47310/query-events.json`
- After query events: `audit/artifacts/category4-after/database-2026-05-24T20-33-45-653Z-11c47310/query-events.json`

Representative EXPLAIN summaries from the raw JSON output:

| Phase | Flow | Observed Query Time | EXPLAIN Execution Time | Root Plan Node | Notable Scan |
| --- | --- | ---: | ---: | --- | --- |
| Before | Load main page | 2.7 ms | 0.142 ms | Unique | Bitmap Heap Scan on `documents`, 34 rows removed |
| Before | View a document | 1.5 ms | 0.015 ms | Index Scan | `documents_pkey` |
| Before | List issues | 4.7 ms | 0.232 ms | Sort | Seq Scan on `documents`, 153 rows removed |
| Before | Load sprint board | 5.3 ms | 0.400 ms | Hash Join | Seq Scans on `document_associations` |
| Before | Search content | 2.5 ms | 0.103 ms | Limit | Seq Scan on `documents`, 251 rows removed |
| After | Load main page | 3.1 ms | 0.197 ms | Unique | Bitmap Heap Scan on `documents`, 34 rows removed |
| After | View a document | 1.8 ms | 0.020 ms | Nested Loop | Bitmap Heap Scan on `document_associations` |
| After | List issues | 4.2 ms | 0.258 ms | Sort | Seq Scan on `documents`, 153 rows removed |
| After | Load sprint board | 4.0 ms | 0.369 ms | ProjectSet | Seq Scans on `documents` and `document_associations` |
| After | Search content | 2.3 ms | 0.035 ms | Limit | Index Scan on `idx_documents_active` |

## What Was Inefficient

`authMiddleware` loaded `sessions.last_activity` to enforce the 15-minute inactivity timeout, then wrote `UPDATE sessions SET last_activity = $1 WHERE id = $2` on every authenticated request. The cookie refresh path was already throttled to once per 60 seconds, but the database write was not.

That made each audited authenticated request pay for an extra write even when the session had just been touched. In the before run, that session update was the slowest recorded query for four of the five flows and accounted for seven total queries across the five audited flows.

## Change

The middleware now persists sliding session activity only when the existing `last_activity` is more than 60 seconds old. The timeout checks still run before the update decision, so expired sessions are rejected using the same data as before. The cookie refresh and database activity refresh now share the same threshold.

## Tradeoff

The stored `last_activity` can be stale by up to 60 seconds for highly active sessions. That is the same tolerance the code already accepted for refreshing the browser cookie, and continuous activity still refreshes the database record at least once per minute. The tradeoff removes redundant writes from hot paths while preserving the 15-minute inactivity timeout behavior within that bounded window.

## Verification

```powershell
pnpm build:shared
pnpm --filter @ship/api type-check
$env:DATABASE_URL='postgres://ship:ship_dev_password@localhost:5434/ship_cat4_test'
pnpm --filter @ship/api test
```

Verification result: API type-check passed, and API Vitest passed 451 tests across 28 test files.
