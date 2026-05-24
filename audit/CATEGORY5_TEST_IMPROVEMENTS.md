# Category 5 Test Improvements

## Measurement

Focused API test measurement was used for the before/after proof because the first full harness run exposed unrelated baseline failures: the fresh worktree was missing `shared/dist`, the Playwright audit config failed to load on this Windows/Node setup, and the web suite already had failing tests outside this change. After building `@ship/shared`, the API suite was clean before and after under the same database and environment.

Before command:

```powershell
pnpm build:shared
$env:DATABASE_URL='postgres://ship:ship_dev_password@localhost:5433/ship_test'
$env:NODE_ENV='test'
pnpm --filter @ship/api exec vitest run --reporter=json --outputFile=api/audit/artifacts/category5-api-before/api-test-run-1.json
```

After command:

```powershell
$env:DATABASE_URL='postgres://ship:ship_dev_password@localhost:5433/ship_test'
$env:NODE_ENV='test'
pnpm --filter @ship/api exec vitest run --reporter=json --outputFile=C:\dev\shipshape-restart\ship-audit-category-5-tests\audit\artifacts\category5-api-after\api-test-run-1.json
```

Result:

| Measurement | Before | After |
| --- | ---: | ---: |
| API tests | 451 | 454 |
| API passed | 451 | 454 |
| API failed | 0 | 0 |
| Added meaningful critical-path tests | 0 | 3 |

Targeted verification also passed:

- `pnpm --filter @ship/api exec vitest run src/routes/auth.test.ts` -> 17 passed.
- `pnpm --filter @ship/api exec vitest run src/routes/documents.test.ts` -> 20 passed.
- `pnpm --filter @ship/api exec vitest run src/routes/issues.test.ts` -> 22 passed.

## Improvements

1. Archived last-workspace login fallback (`api/src/routes/auth.test.ts`)

What changed: Added an API integration test that stores an archived workspace in `users.last_workspace_id`, logs in, and verifies the active workspace is selected and persisted instead.

Why the original coverage was suboptimal: Login had tests for valid credentials, case-insensitive email, PIV-only users, sessions, and fixation prevention, but no direct coverage for the stale workspace pointer branch.

Why this is better: A regression here can strand a user in an archived workspace or expose confusing empty workspace state immediately after login.

Tradeoff: This stays at the API/database level rather than E2E because the risk is server-side workspace selection and persistence.

2. Direct document content canonicalization (`api/src/routes/documents.test.ts`)

What changed: Added an API integration test for `PATCH /api/documents/:id/content` that verifies new TipTap content is stored, stale `yjs_state` is cleared, and extracted planning fields are merged into existing properties.

Why the original coverage was suboptimal: Extractor utility tests existed, but the route behavior that makes API-authored content canonical over realtime state was not covered end to end.

Why this is better: It catches a real data-loss regression where stale Yjs binary state could overwrite a direct API edit when collaboration reloads.

Tradeoff: The test seeds stale binary state directly instead of driving a WebSocket session because the route's persistence contract is the critical path.

3. Protected deletion for system-generated accountability issues (`api/src/routes/issues.test.ts`)

What changed: Added an API integration test that attempts to delete a system-generated `action_items` issue and verifies the API rejects it while the issue remains retrievable.

Why the original coverage was suboptimal: Issue deletion was covered for normal issues, but the special accountability guard was untested.

Why this is better: It catches accidental removal of automatically generated review follow-ups, which would silently erase required work from accountability workflows.

Tradeoff: The issue is created directly in the database to focus the test on the deletion contract and avoid coupling it to the larger accountability generation workflow.
