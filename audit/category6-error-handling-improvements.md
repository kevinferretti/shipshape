# Category 6 Error Handling Improvements

PRD target: fix 3 runtime error handling gaps. At least one must involve a real user-facing data loss or confusion scenario. Each fix needs reproducible before/after behavior and a screenshot or recording.

## Measurement Conditions

Proof command for both accepted runs:

```powershell
node audit/scripts/category6-error-handling-proof.mjs --phase <category6-before|category6-after> --web-url http://localhost:5174 --api-url http://localhost:3002
```

Both runs used:

- Browser viewport: 1280x720
- Account: `dev@ship.local`
- API: `http://localhost:3002`
- Web: `http://localhost:5174`
- Script: `audit/scripts/category6-error-handling-proof.mjs`

Accepted before artifact:

- `audit/artifacts/category6-before/category6-error-handling-2026-05-24T20-43-06-444Z-11c4731/category6-error-handling-proof.json`

Accepted after artifact:

- `audit/artifacts/category6-after/category6-error-handling-2026-05-24T20-53-57-992Z-11c4731/category6-error-handling-proof.json`

## Improvement 1: Title Autosave Failure No Longer Looks Saved

This is the real user-facing data loss/confusion scenario.

Reproduction steps:

1. Create a wiki document.
2. Open the document editor.
3. Force `PATCH /api/documents/:id` to return HTTP 503.
4. Change the title and wait for autosave retries to finish.

Before behavior:

- UI title: attempted unsaved title.
- Database title: original persisted title.
- Header status: `Saved`.
- Toast: `Failed to update document`.
- Screenshot: `audit/artifacts/category6-before/category6-error-handling-2026-05-24T20-43-06-444Z-11c4731/screenshots/title-autosave-failure.png`

After behavior:

- UI title: attempted unsaved title is preserved for the user.
- Database title: original persisted title.
- Header status: `Title not saved`.
- Screenshot: `audit/artifacts/category6-after/category6-error-handling-2026-05-24T20-53-57-992Z-11c4731/screenshots/title-autosave-failure.png`

What changed:

- `useAutoSave` now exposes save status and terminal error callbacks.
- The title header renders title save failures separately from collaborative document sync.
- The editor only clears its local title-change guard after a real saved status, not after an optimistic cache update.
- The title autosave path uses one retry and disables nested TanStack mutation retries for document updates, so terminal failure appears promptly.
- The autosave hook no longer starts an immediate save and schedules a duplicate trailing save for the same value.

Why the original code was suboptimal:

- A failed title save could leave the local title different from the database while the header still said `Saved`.
- The optimistic cache update was treated like a completed save, allowing rollback to overwrite the local unsaved edit.
- Nested retries kept the header in `Saving` too long and obscured the real failure state.

Why this approach is better:

- The user sees persistent, field-specific failure state at the point where the unsaved data is visible.
- The unsaved title remains available instead of being silently replaced by stale persisted data.
- Retry ownership is clearer: autosave controls autosave retry timing rather than stacking on top of mutation-cache retries.

Tradeoffs:

- Title update failures surface sooner after one retry, so a brief transient outage is less likely to be hidden. That is acceptable for title edits because the safer behavior is to tell the user the visible title is not persisted.

Coverage:

- `web/src/hooks/useAutoSave.test.tsx` verifies terminal autosave failure reports `saving` then `error`, calls the error callback, and does not schedule a duplicate trailing save after an immediate save.
- The Playwright proof verifies the visible title, persisted title, and header status against a real API failure.

## Improvement 2: Bulk Issue Delete Reports Partial/Failed Results Honestly

Reproduction steps:

1. Open the issues list.
2. Select two issues.
3. Force `POST /api/issues/bulk` to return HTTP 200 with `updated: []` and two failed issue IDs.
4. Click `Delete` in the bulk action bar.

Before behavior:

- Toast: `2 issues deleted Undo`.
- The API reported zero deleted issues and two failures.
- Screenshot: `audit/artifacts/category6-before/category6-error-handling-2026-05-24T20-43-06-444Z-11c4731/screenshots/bulk-issue-delete-partial-failure.png`

After behavior:

- Toast: `No issues deleted. 2 failed.`
- No undo action is offered when no issue was actually updated.
- Screenshot: `audit/artifacts/category6-after/category6-error-handling-2026-05-24T20-53-57-992Z-11c4731/screenshots/bulk-issue-delete-partial-failure.png`

What changed:

- Bulk archive/delete handlers now derive user feedback from the actual `updated` and `failed` arrays returned by the API.
- Undo payloads include only IDs that were actually updated.
- Fully failed operations show an error toast instead of a success toast.

Why the original code was suboptimal:

- It used the selected count as the success count, so partial or fully failed responses looked successful.
- The undo action could be offered for records that were never changed.

Why this approach is better:

- The UI now matches the API result and avoids telling users that data was changed when it was not.
- The helper is exported and unit-tested separately from the large issues list component.

Tradeoffs:

- The toast text is slightly more detailed for partial failures, but it avoids false success messaging.

Coverage:

- `web/src/components/IssuesList.bulkResult.test.ts` covers full failure feedback and partial success feedback.
- The Playwright proof verifies the user-facing toast for a fully failed bulk delete response.

## Improvement 3: Malformed Document IDs Return Clear 400/Invalid Link

Reproduction steps:

1. Request `GET /api/documents/not-a-uuid` while authenticated.
2. Open `/documents/not-a-uuid` in the web app.

Before behavior:

- API status: `500`.
- API body: `{ "error": "Internal server error" }`.
- Web page: `Failed to fetch document`.
- Screenshot: `audit/artifacts/category6-before/category6-error-handling-2026-05-24T20-43-06-444Z-11c4731/screenshots/malformed-document-route.png`

After behavior:

- API status: `400`.
- API body: `{ "error": "Invalid document ID" }`.
- Web page: `Invalid document link`.
- Screenshot: `audit/artifacts/category6-after/category6-error-handling-2026-05-24T20-53-57-992Z-11c4731/screenshots/malformed-document-route.png`

What changed:

- Document `/:id` routes validate UUID path params before hitting database queries.
- The document page validates route IDs before calling the API and shows an invalid-link error state for malformed URLs.

Why the original code was suboptimal:

- Malformed input reached PostgreSQL UUID casts and produced a server error.
- Users got a generic fetch failure for a bad link, and server logs contained avoidable stack traces.

Why this approach is better:

- Bad input is rejected at the route boundary with a client error.
- The web app avoids unnecessary API calls for obviously malformed document links.
- The error text tells users the link is invalid rather than implying the app failed to fetch a valid document.

Tradeoffs:

- Non-UUID document URLs now fail fast as invalid links instead of falling through to a generic fetch error. That matches the current API contract because document IDs are UUIDs.

Coverage:

- `api/src/routes/documents.test.ts` covers authenticated malformed document ID requests returning `400`.
- The Playwright proof verifies both the API response and the web error state.

## Verification Commands

```powershell
pnpm --filter @ship/web test -- src/hooks/useAutoSave.test.tsx src/components/IssuesList.bulkResult.test.ts
$env:DATABASE_URL='postgres://ship:ship_dev_password@localhost:5435/ship_cat6'; $env:NODE_ENV='test'; pnpm --filter @ship/api test -- src/routes/documents.test.ts
pnpm --filter @ship/web type-check
pnpm --filter @ship/api type-check
```
