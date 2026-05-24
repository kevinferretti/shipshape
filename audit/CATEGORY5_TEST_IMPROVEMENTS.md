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

Because `PRD.md` maps these flows to browser-level audit coverage, I also added three E2E tests over the same critical paths. The before/after measurement used the same Playwright list command against the same three spec files.

E2E before/after command:

```powershell
pnpm exec playwright test e2e/auth.spec.ts e2e/documents.spec.ts e2e/issues.spec.ts --list
```

E2E targeted verification command:

```powershell
pnpm exec playwright test e2e/auth.spec.ts e2e/documents.spec.ts e2e/issues.spec.ts --grep "logout invalidates|invalid content update|blocks manual deletion" --workers=1 --retries=0
```

E2E result:

| Measurement | Before | After |
| --- | ---: | ---: |
| Listed E2E tests in mapped files | 24 | 27 |
| Added meaningful E2E critical-path tests | 0 | 3 |
| Targeted new E2E tests passing | n/a | 3 |

Targeted E2E verification passed: `3 passed (30.3s)`.

Full E2E slice verification after committing the tests also passed: `27 passed (45.9s)`.

Supporting harness fix: the E2E fixture was spawning `npx` for `vite preview`, which failed on this Windows runner before any assertions executed (`spawn npx ENOENT`, then `spawn npx.cmd EINVAL`). The fixture now starts Vite through the local CLI JS file with `process.execPath`, preserving `vite preview` behavior without relying on shell or `.cmd` resolution.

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

4. E2E logout session revocation (`e2e/auth.spec.ts`)

What changed: Added a browser test that logs in, captures the issued `session_id`, logs out through the UI, and then proves the old cookie can no longer access `/api/auth/me`.

Why the original coverage was suboptimal: The existing E2E logout test only verified navigation back to `/login`, which would still pass if logout merely cleared client state and left the server session reusable.

Why this is better: It catches a real security regression where a stolen or retained cookie remains valid after the user believes they logged out.

Tradeoff: The test uses a direct API check after the UI logout because the risk is server-side session invalidation, not rendering another page after logout.

5. E2E malformed document content guard (`e2e/documents.spec.ts`)

What changed: Added a browser test that creates a document with valid TipTap content, opens it in the editor, sends a malformed content update through the authenticated request context, expects a 400, reloads the editor, and verifies the original content remains intact in both API and UI state.

Why the original coverage was suboptimal: Existing E2E document tests covered happy-path viewing, creation, title editing, and list updates, but not corrupt payload handling for the content persistence path.

Why this is better: It catches a data-loss regression where a malformed editor/API payload could overwrite or erase the last good document body.

Tradeoff: The malformed update is sent through Playwright's request context instead of trying to make the editor emit invalid JSON, because the browser cannot naturally create this payload through valid UI interactions. The test still verifies the user-visible editor state before and after the rejected write.

6. E2E accountability issue deletion guard (`e2e/issues.spec.ts`)

What changed: Added a browser test that creates a generated `action_items` issue, opens its document route in the UI, attempts manual deletion, expects 403, and verifies the issue is still retrievable, listed by the action-items API, and visible after reloading the document route.

Why the original coverage was suboptimal: Existing E2E issue tests covered navigation, creation, editing, view switching, columns, and filters, but not the protected lifecycle rule for generated accountability follow-ups.

Why this is better: It catches a workflow regression where generated accountability work could disappear through a generic issue deletion path.

Tradeoff: The test creates the generated issue through the API instead of running the full accountability generation workflow so the test isolates the deletion contract while still using authenticated browser infrastructure and user-visible document rendering.
