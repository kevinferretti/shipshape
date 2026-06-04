# Plugforge PRD Gap Analysis

Date: 2026-06-02
PRD: `reqs/PRD.md`
Implementation window reviewed: changes since `ed7bbf3ea4ccdde52d37565cf8a003d287900cb0` through current `HEAD` (`2e0de9d`)

## Method

This review compares the full Plugforge PRD against the current repository implementation, with a strict-grader mindset. I inspected the PRD, the public API/router/SDK/CLI/webhook/OAuth code, the developer portal, CI configuration, deployment docs, and current evidence documents. I did not run the full test suite or external deployment checks for this gap pass.

The current work has a credible MVP platform foundation: OAuth app registration, Authorization Code + PKCE, Device Authorization Grant, public `/api/v1` routes, OpenAPI generation, a local SDK, signed `document.created` webhooks, retry/replay/DLQ mechanics, a developer portal, and a local TTFE script exist. The gaps below are the remaining ways the implementation falls short of the full PRD.

## Highest-Risk Gaps

### 1. Public API resource coverage is still MVP-sized

**PRD expectation:** Public platform surface includes resource clients and scopes for `documents`, `issues`, `sprints`, and `webhooks`; the SDK exposes `client.documents`, `client.issues`, `client.sprints`, and `client.webhooks`.

**Current evidence:** `docs/openapi.json` exposes only:

- `/openapi.json`
- `/me`
- `/documents`
- `/documents/{id}`
- `/issues/{id}/assign`
- `/webhooks`
- `/webhooks/{id}/rotate`
- `/webhooks/deliveries`
- `/webhooks/deliveries/{id}/replay`

`sdk/src/ShipClient.ts` exposes `documents`, `issues`, and `webhooks`, but no `sprints`. `sdk/src/issues/IssuesClient.ts` only supports assignment.

**Gap:** This is not yet a full public platform surface. There are no public list/get/create/update issue endpoints, no sprint endpoints, and no `client.sprints`.

**Needed:** Add public issue and sprint resource endpoints, generated OpenAPI metadata, scope checks, SDK clients, tests, and parity coverage for the full surface.

### 2. Webhook event support is only `document.created`

**PRD expectation:** Event registry and webhook system support `document.created`, `document.updated`, `document.deleted`, `issue.created`, `issue.assigned`, `issue.status_changed`, `sprint.started`, and `sprint.completed`.

**Current evidence:** `api/src/platform/events/EventRegistry.ts` defines schemas for all required events, but `api/src/services/webhooks.ts` has `SUPPORTED_EVENT_TYPES = ['document.created']`, the public route schema has `z.enum(['document.created'])`, and `api/src/routes/developer-webhooks.ts` has the same single-event enum.

**Gap:** The registry is broader than the actual subscription/delivery system. Third-party developers cannot subscribe to most PRD event types.

**Needed:** Expand webhook subscription validation and delivery matching to all PRD event types, and add route/SDK/portal tests for each.

### 3. Domain writes do not publish the required events

**PRD expectation:** The domain layer publishes events on writes, never the route layer.

**Current evidence:** `api/src/services/documents.ts` publishes `document.created` after `DocumentService.createDocument()`. There is no comparable publish path for document updates/deletes, issue creation/status changes/assignment, or sprint started/completed. `api/src/services/issues.ts` updates assignee state and document history but does not publish `issue.assigned`.

**Gap:** Even if subscriptions accepted all event types, most events would never be emitted.

**Needed:** Move all relevant document, issue, and sprint writes through domain services that publish the matching event after commit.

### 4. Public webhook management is not isolated per OAuth app

**PRD expectation:** Webhook subscriptions are per-app and queryable per app.

**Current evidence:** Public creation uses `oauthAppId: publicAuth.app.id`, but list/rotate/delivery/replay paths call `WebhookService` with only `workspaceId`. `WebhookService.listSubscriptions(workspaceId)`, `listDeliveries(workspaceId, ...)`, `rotateSigningSecret(workspaceId, id)`, and `replayDelivery(workspaceId, id)` do not constrain by the authenticated app.

**Gap:** Any OAuth app in a workspace with `webhooks:manage` can list, rotate, or replay webhook subscriptions/deliveries owned by other OAuth apps in that same workspace.

**Needed:** Scope public webhook queries and mutations by `workspace_id` plus `oauth_app_id`; keep workspace-wide views only for the session-authenticated admin portal if desired.

### 5. Webhook delivery log overwrites attempts instead of recording every attempt

**PRD expectation:** `webhook_deliveries` records every attempt with subscription, event, attempt number, response status, excerpt, and latency.

**Current evidence:** `api/src/services/webhooks.ts` creates one `webhook_deliveries` row and then updates `attempt_number`, `status`, response fields, timestamps, and retry state in place.

**Gap:** Attempt history is lost. A subscriber that fails three times and succeeds on the fourth leaves only the latest row, not four attempt records.

**Needed:** Split delivery state from delivery attempts, or append one row per attempt while preserving a parent delivery/event id.

### 6. Retryable webhook failures DLQ after the 7th failed attempt, not after 6

**PRD expectation:** After 6 failed attempts, deliveries land in the DLQ.

**Current evidence:** Addressed. `api/src/routes/v1/public-webhooks.test.ts` now expects retryable failures to become terminal DLQ at `attempt_number: 6`.

**Gap:** Closed for the retryable-failure terminal count.

**Needed:** Keep regression coverage for the sixth-attempt DLQ contract and the documented `429` retry exception.

### 7. List endpoints are not consistently cursor-paginated

**PRD expectation:** List responses always return `{ data, next_cursor }`; cursors are opaque and stable.

**Current evidence:** `GET /api/v1/documents` returns `{ data, next_cursor }`. `GET /api/v1/webhooks` and `GET /api/v1/webhooks/deliveries` return only `{ data }`, and delivery list accepts `limit` but not `cursor`.

**Gap:** Public list endpoint shape is inconsistent and not all list endpoints support cursor pagination.

**Needed:** Add cursor pagination and `next_cursor` to all public list endpoints, including webhooks and delivery logs.

### 8. Webhook subscription lifecycle is incomplete

**PRD expectation:** Subscriptions include target URL, event types, hashed/recoverable signing material, and active flag, and are manageable through `/api/v1/webhooks`.

**Current evidence:** Public API supports create, list, rotate signing secret, list deliveries, and replay. There is no public endpoint to deactivate/reactivate/delete a subscription or update event types/target URL.

**Gap:** The `active` flag exists but is not manageable via public API.

**Needed:** Add update/deactivate/reactivate/delete routes with OpenAPI metadata, SDK methods, portal controls, and tests.

### 9. Rate-limit headers do not match the PRD names

**PRD expectation:** Public responses carry `X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Reset`; 429 responses carry `Retry-After`.

**Current evidence:** `api/src/platform/public-api/rateLimit.ts` emits `RateLimit-Limit`, `RateLimit-Remaining`, `RateLimit-Reset`, and `RateLimit-Policy`.

**Gap:** The implementation uses standard `RateLimit-*` headers, not the PRD-required `X-RateLimit-*` headers. A strict evaluator checking exact names can fail this.

**Needed:** Emit the PRD headers, or emit both `X-RateLimit-*` and `RateLimit-*`.

### 10. Public audit trail is not queryable in the developer portal

**PRD expectation:** Every public API call is recorded and queryable in the developer portal.

**Current evidence:** `api/src/platform/public-api/audit.ts` writes `public_api_audit_logs`, and tests verify persistence. The developer portal loads apps, webhook subscriptions, and deliveries from `/api/developer/*`; there is no public audit API or portal view.

**Gap:** Audit rows exist but developers cannot inspect them through the portal.

**Needed:** Add audit-log API endpoints and a portal view with filters by app, route, status, scope, and request id.

## SDK And CLI Gaps

### 11. SDK helper surface is incomplete

**PRD expectation:** SDK exposes `client.documents`, `client.issues`, `client.sprints`, `client.webhooks`; OAuth helpers for authorization-code and device flows; pluggable token stores; async-iterator pagination; and cursor handling hidden from consumers.

**Current evidence:** `ShipClient` has `documents`, `issues`, `sprints`, `webhooks`, `deviceLogin()`, `authorizationCodeFlow()`, `fromTokenStore()`, `me()`, SDK-provided memory/file/browser token stores, and a generic request method. Resource list clients expose async iterator pagination.

**Gap:** The core SDK helper surface is now present. Remaining SDK gaps are tracked separately for verifier signature shape, typed error union, parity depth, package publishability, and install footprint.

**Needed:** Keep this entry closed unless new route/helper drift is found; continue with the adjacent SDK gap entries.

### 12. SDK webhook verifier signature matches the PRD interface

**PRD expectation:** `verifyWebhook(headers, rawBody, secret)` returns true/false in one call.

**Current evidence:** `sdk/src/webhooks.ts` exposes `verifyWebhook(headers, rawBody, signingSecret, options)` and keeps a compatibility overload for the previous raw body plus signature header call shape. `sdk/src/__tests__/webhooks.test.ts` covers valid signatures, stale timestamps, malformed headers, missing headers, tampered payloads, and exact raw body verification. `scripts/drill.mjs` uses the public PRD-shaped helper.

**Gap:** Closed.

**Needed:** Keep this entry closed unless new verifier drift is found.

### 13. SDK error model is not the requested discriminated union

**PRD expectation:** SDK errors are a discriminated union with `kind: 'auth' | 'rate_limit' | 'not_found' | 'validation' | 'server' | ...`.

**Current evidence:** `sdk/src/errors.ts` exposes classes with `kind = 'api_error'`, `kind = 'http_error'`, and `kind = 'network_error'`.

**Gap:** Consumers cannot exhaustively switch on PRD-level error categories.

**Needed:** Map `ApiError.code`/HTTP status into the PRD error union or expose a result/normalization helper.

### 14. SDK parity testing checks route presence, not typed signature/spec drift

**PRD expectation:** Method signatures match the OpenAPI spec; drift fails CI.

**Current evidence:** `api/src/routes/v1/sdk-spec-parity.test.ts` compares registered authenticated route method/path pairs against a handwritten `SDK_PUBLIC_ROUTE_METHODS` map.

**Gap:** The test can pass even if request body types, response types, parameter names, pagination shape, or error mappings drift.

**Needed:** Walk the generated OpenAPI spec and assert SDK method inputs/outputs at the type/contract level, or generate a machine-readable SDK route manifest from the same source as OpenAPI.

### 15. `@ship/sdk` is not installable as a clean external package

**PRD expectation:** A developer can start from `pnpm install @ship/sdk`; the SDK is a typed package suitable for external consumption.

**Current evidence:** Resolved for the pre-publication path. `sdk/package.json` is publishable, documents public package metadata, and includes only `dist`. `scripts/drill.mjs` builds, packs, installs the SDK tarball into a fresh temp consumer project, and imports `@ship/sdk` from that install.

**Gap:** Registry publication is still not exercised because the project is pre-publication, but the documented tarball path proves clean external installation.

**Needed:** Publish `@ship/sdk` when registry release is in scope; keep the tarball smoke and TTFE drill as the pre-publication contract.

### 16. SDK install footprint is not measured or enforced

**PRD expectation:** SDK production install size is under 250 KB minified+gzipped.

**Current evidence:** `scripts/sdk-footprint.mjs` builds and packs `@ship/sdk`, installs the tarball into a fresh temporary consumer project with `pnpm add --prod --ignore-scripts`, records `artifacts/sdk-footprint.json`, and fails when the production install gzip footprint exceeds the default 250 KB budget. The current measurement recorded in `docs/plugforge-mvp-evidence.md` is 35.69 KB packed SDK tarball, 37.3 KB production install gzip footprint, and 0 production runtime dependency packages.

**Gap:** Resolved for CI-enforced tarball and clean production install footprint measurement.

**Needed:** Keep the threshold current if the PRD budget changes or the SDK intentionally adds runtime production dependencies.

### 17. CLI `ship webhooks tail` does not stream and verify signed webhook payloads

**PRD expectation:** The five-line developer story ends with `ship webhooks tail` showing a signed `document.created` event arriving and verified.

**Current evidence:** Resolved for local listener mode. `integrations/cli/src/runCli.ts` implements `ship webhooks tail` as an HTTP listener that receives raw signed webhook POSTs, verifies `Ship-Signature` through the SDK `verifyWebhook()` helper, and prints the verified payload. Delivery-log polling remains available behind `--delivery-log`.

**Gap:** External tunnel automation is still not provided, so remote deployed demos need a reachable callback URL or local port forwarding.

**Needed:** Add tunnel setup only if deployed-demo ergonomics require it.

## TTFE, Testing, CI, And Performance Gaps

### 18. TTFE drill does not prove a clean SDK/CLI install

**PRD expectation:** From a clean container, install SDK, log in, create document, receive verified webhook.

**Current evidence:** Resolved for the pre-publication external artifact path. `scripts/drill.mjs` builds and packs `@ship/sdk` and `@ship/cli`, installs both tarballs into a fresh temp project with `pnpm add`, imports the SDK from that temp project's `node_modules`, executes `ship` from that temp project's `.bin`, authenticates, creates a subscription, triggers `document.created`, and verifies the signed webhook received by `ship webhooks tail`.

**Gap:** The drill still runs the local API server and provisions test database rows directly, so it is a clean external SDK/CLI consumer proof rather than a fully clean deployed-instance proof.

**Needed:** Add a deployed/containerized variant only if the grader requires proving the API service itself from outside the monorepo.

### 19. TTFE drill is not enforced in CI on every PR

**PRD expectation:** `pnpm drill ttfe` runs in CI on every PR and fails on regressions.

**Current evidence:** Resolved for merge requests and default-branch pushes. `.gitlab-ci.yml` includes `verify:ttfe`, starts Postgres, runs migrations, executes `pnpm drill ttfe`, and archives `artifacts/ttfe-drill.log`.

**Gap:** Timing thresholds and repeated flake checks remain separate from CI presence.

**Needed:** Keep `verify:ttfe` required for PRs; add threshold/flakiness enforcement under gap 20.

### 20. TTFE timing thresholds and flake targets are not enforced

**PRD expectation:** TTFE runtime in CI P95 < 60s, clean-machine docs-only <= 30 min, and 0 flakes over 20 consecutive CI runs.

**Current evidence:** `scripts/drill.mjs` records per-stage timings, records total elapsed milliseconds, and fails when total elapsed meets or exceeds `SHIP_TTFE_MAX_ELAPSED_MS` (default `60000`). `.gitlab-ci.yml` sets the CI threshold, declares `retry: 0`, archives `artifacts/ttfe-drill.log` and `artifacts/ttfe-drill.json`, and documents a zero-automatic-retry flake policy in the job log. The JSON artifact records the threshold check and flake policy.

**Gap:** Historical P95 and 20-consecutive-run flake evidence still has to be collected from CI history; the per-run gate is enforced.

**Needed:** Keep the per-run threshold gate required for PRs and publish 20-run CI stability evidence when enough TTFE job history exists.

### 21. Mandatory Playwright negative PKCE case is missing

**PRD expectation:** The Authorization Code + PKCE Playwright test includes the wrong `code_verifier` negative case.

**Current evidence:** `e2e/oauth.spec.ts` covers positive browser flows and third-party resume. The wrong verifier case exists in `api/src/routes/oauth.test.ts`, not Playwright.

**Gap:** The implementation likely rejects wrong verifiers correctly, but not at the required browser-flow test level.

**Needed:** Add a Playwright test that completes consent and then exchanges with a wrong verifier, asserting `400 invalid_grant`.

### 22. Device-flow CLI scenario is split across tests rather than proven end-to-end

**PRD expectation:** Run Device Authorization Grant from a test CLI, poll until authorized, honor `slow_down`, and verify token works against `/api/v1/me`.

**Current evidence:** API route tests cover device flow and `slow_down`; SDK unit tests mock `slow_down`; the TTFE script runs CLI device login but does not exercise a real `slow_down` path.

**Gap:** No single CLI-level integration proves the full required device-flow scenario against the real API including slow-down handling.

**Needed:** Add CLI integration coverage or extend TTFE/device tests to exercise slow-down with the real OAuth server.

### 23. Performance targets are not currently proven

**PRD expectation:** OAuth P95 < 3s, webhook first-attempt P95 < 2s, public API responses with rate-limit headers 100%, telemetry/regression within +10% of Part 1 baseline.

**Current evidence:** Audit scripts exist, and `docs/plugforge-mvp-evidence.md` lists required live evidence, but it says the hard-gate status is blocked on live-deployment evidence. No current artifact proves the performance targets for this HEAD.

**Gap:** Performance compliance is not demonstrated.

**Needed:** Run and record audit/API/bundle/query/e2e artifacts against current HEAD and enforce budgets in CI where possible.

### 24. Existing Playwright regression suite is not proven passing for current HEAD

**PRD expectation:** Existing Playwright regression suite passes on main.

**Current evidence:** `.gitlab-ci.yml` includes the opt-in `verify:playwright_regression` job for the full `pnpm test:e2e` suite with retained Playwright artifacts, and `verify:prd_performance` can run a bounded critical-flow Playwright scope when enabled. The evidence ledger records that this issue worker could not complete the full suite because Corepack package-manager bootstrap needs network access and Docker is not installed, so there is not yet a passing full-suite artifact for current HEAD.

**Gap:** Full regression health is not established by a passing current-HEAD artifact.

**Needed:** Add or record Playwright regression runs for current HEAD, with artifacts.

### 25. Static OpenAPI copy can drift from generated OpenAPI

**PRD expectation:** Live OpenAPI and static repo copy are generated and validated.

**Current evidence:** `docs/openapi.json` exists and `pnpm plugforge:openapi` can regenerate it. The CI verify jobs do not appear to regenerate and diff-check `docs/openapi.json`.

**Gap:** The static submission copy can drift from route metadata without failing CI.

**Needed:** Add a CI check that regenerates `docs/openapi.json` and fails on diff.

## Developer Portal Gaps

### 26. Portal does not dogfood the public API

**PRD expectation:** The developer portal reuses the public API like any other client.

**Current evidence:** `web/src/pages/DeveloperPortalPage.tsx` calls `api.developer.*`, which maps to `/api/developer/oauth-apps` and `/api/developer/webhooks`. These endpoints are session-authenticated internal control-plane routes.

**Gap:** Portal operations do not prove third-party public API usability.

**Needed:** Decide which portal operations are control-plane exceptions, then move webhook/delivery/audit operations to `/api/v1` with OAuth where the PRD expects dogfooding.

### 27. Portal only exposes MVP scopes and event types

**PRD expectation:** Portal manages app scopes and webhook subscriptions for the platform scope/event model.

**Current evidence:** `DeveloperPortalPage.tsx` hardcodes `PUBLIC_SCOPES = ['documents:read', 'documents:write', 'webhooks:manage']` and `WEBHOOK_EVENTS = ['document.created']`.

**Gap:** Portal users cannot request `issues:*` or `sprints:*` scopes and cannot subscribe to required non-`document.created` events.

**Needed:** Load scopes and events from registry-backed APIs and support all PRD scopes/events.

### 28. Portal delivery log lacks scale and observability features

**PRD expectation:** Developer portal supports browsing delivery log and public audit trail; PRD discovery asks how log views scale and how idempotency key reuse is observable.

**Current evidence:** Portal displays the latest delivery rows in a table. It does not show public audit rows, idempotency keys, app scoping, server-side pagination/cursors, or time/status filters in the UI.

**Gap:** The portal is adequate for MVP demos but not for full operational self-service.

**Needed:** Add paginated/filterable views for deliveries and public audit logs, include app and idempotency metadata, and support DLQ-focused workflows.

## Reference Integration Gaps

### 29. Fewer than five PRD-listed integrations/flows are complete

**PRD expectation:** Implement at least five of the listed integrations/flows. CLI is must-ship.

**Current status:**

- CLI tool: complete for local/CI proof. `ship login`, `ship docs ls/get/create`, and `ship webhooks tail --once` are exercised by `pnpm drill ttfe`; tail listens for signed deliveries and verifies them with the SDK helper.
- Slack integration: absent.
- Browser SDK demo: present under `integrations/ship-mvp`; it proves Authorization Code + PKCE and live document calls from a standalone browser app through `@ship/sdk/browser`.
- GitHub integration: absent.
- Refresh-token rotation drill: `pnpm drill oauth-refresh-rotation` mints a token through Device Authorization Grant, rotates it through `/oauth/token`, rejects original-token reuse with `invalid_grant`, and verifies family revocation.
- Idempotency-Key end-to-end: `pnpm drill webhook-replay-idempotency` creates a public webhook subscription, triggers a delivery, replays it through public API, and proves the subscriber observes the same `Ship-Idempotency-Key` as a duplicate.
- In-process plugin runtime: experimental proof present. `api/src/platform/plugins/InProcessPluginRuntime.ts` runs registered `document.beforeCreate` hooks in a capped worker-thread isolate before document inserts; `api/src/services/documents.test.ts` verifies the hook mutates the inserted document.

**Gap:** The repository now has five named PRD-listed flows with runnable proof paths, documented in `docs/plugforge-mvp-evidence.md`. Slack and GitHub integrations remain absent and should not be claimed.

**Needed:** Keep the five-flow evidence table current as drills evolve. Harden the experimental plugin runtime or implement Slack/GitHub only if a later issue selects those flows beyond the five-flow proof.

### 30. Browser SDK demo exists

**PRD expectation:** Browser SDK demo uses Authorization Code + PKCE in a SPA that lists documents.

**Current evidence:** `integrations/ship-mvp` is a standalone browser app that imports workspace `@ship/sdk/browser`, starts Authorization Code + PKCE with `ShipClient.authorizationCodeFlow()`, stores browser tokens with `BrowserLocalStorageTokenStore`, exchanges the callback code without a client secret, and calls `client.documents.list()` / `client.documents.create()` from the browser.

**Gap:** Resolved for the local workspace demo. A deployed smoke still needs to confirm the registered grader OAuth app redirect URI and proxy target are configured for the live demo domain.

**Needed:** Keep the demo smoke command and deployed OAuth app settings current with the evidence document.

### 31. Slack and GitHub integrations are absent

**PRD expectation:** Optional flows include Slack signed-webhook-to-channel integration and GitHub issue/PR bridge.

**Current evidence:** `integrations/` contains only `cli`.

**Gap:** These flows are not implemented.

**Needed:** Add one or both if they are selected to reach the five-flow requirement.

## Agent-As-Citizen Gaps

### 32. Agent rewire is mostly public-API-backed, with rollout fallbacks

**PRD expectation:** The Part 2 agent authenticates as a first-party OAuth app and consumes the public API through the SDK with the same scopes, rate limits, and audit trail.

**Current evidence:** `api/src/services/fleetgraph-actions.ts` can execute approved `assign_issue` actions through `ShipClient.issues.assign()` when `FLEETGRAPH_PUBLIC_API_ACTIONS_ENABLED=true`. FleetGraph context and proactive candidate reads can use `GET /api/v1/agent/fleetgraph/context` and `GET /api/v1/agent/fleetgraph/proactive-candidates` through `ShipClient.agent` when `FLEETGRAPH_PUBLIC_API_READS_ENABLED=true`. The focused public API test proves read/action SDK calls and audit rows identify the FleetGraph OAuth client id.

**Gap:** The currently implemented read and `assign_issue` write paths have public API coverage, but legacy fallbacks still exist for rollout and future FleetGraph actions would need explicit public API coverage before being enabled.

**Needed:** Keep `FLEETGRAPH_PUBLIC_API_READS_ENABLED=true` and `FLEETGRAPH_PUBLIC_API_ACTIONS_ENABLED=true` in agent-as-citizen verification, and require new FleetGraph actions to add public API/SDK coverage before release.

### 33. Feature-flag proof is incomplete

**PRD expectation:** Old and new agent paths exist behind a feature flag, and CI proves Part 2 tests pass with the flag on and off.

**Current evidence:** There is a targeted `fleetgraph-public-api-actions` test for the flag-on assignment path. I did not find a CI matrix that runs the full relevant FleetGraph/Part 2 suite with the flag both enabled and disabled.

**Gap:** The dual-path migration is not fully proven.

**Needed:** Add CI jobs or test suites that exercise agent behavior with `FLEETGRAPH_PUBLIC_API_ACTIONS_ENABLED=true` and false.

### 34. Agent OAuth flow is a documented first-party minting exception

**PRD expectation:** The agent OAuth flow should be documented and defended: Authorization Code, Device Grant, or Client Credentials.

**Current evidence:** `createFleetGraphPublicApiToken()` directly inserts a short-lived OAuth access token after ensuring a first-party app row. This is pragmatic, but it bypasses `/oauth/token` and is closer to privileged server minting than a normal OAuth grant.

**Resolution:** The chosen model is a defended first-party token-minting exception, not Authorization Code, Device Grant, or Client Credentials. `docs/ship-agent-integration.md` and `docs/plugforge-mvp-evidence.md` document the exception: FleetGraph runs as Ship's built-in agent, mints five-minute user-attributed access tokens server-side, and then uses the same SDK, `/api/v1`, bearer middleware, scope checks, rate limits, and public audit trail as external clients.

**Proof:** `api/src/routes/v1/fleetgraph-public-api-actions.test.ts` covers token issuance, short token lifetime, public API read/action audit attribution, and invalidation when the FleetGraph OAuth app is revoked.

**Gap:** Resolved for the documented first-party minting model. Reopen only if Ship chooses to replace this exception with a standard external OAuth grant.

**Needed:** Keep docs and tests aligned if the FleetGraph token issuance model changes.

## Deployment And Submission Artifact Gaps

### 35. Live deployment evidence is missing or marked blocked

**PRD expectation:** Public deployment, live OpenAPI URL, and pre-registered grader OAuth app are available.

**Current evidence:** `docs/plugforge-mvp-review.md` names expected URLs and grader app preparation commands. `docs/plugforge-mvp-evidence.md` says hard-gate status is blocked on live-deployment evidence.

**Gap:** The repository does not currently prove the deployed app, live spec, grader app, OAuth smoke, SDK smoke, latency, bundle, query count, or TTFE public smoke for current HEAD.

**Needed:** Run deployment preparation and append redacted evidence artifacts.

### 36. Required architecture document is missing in the requested form

**PRD expectation:** `docs/architecture.md`, 1-2 pages, with module layout, SOLID rationale, composition root, public/internal sequence, OAuth diagrams, webhook pipeline, SDK surface, agent-as-citizen, and failure modes.

**Current evidence:** There is `docs/application-architecture.md` for the broader app and `docs/plugforge-mvp-implementation-plan.md`, but no `docs/architecture.md`.

**Gap:** Required final architecture document is not present.

**Needed:** Write the Plugforge-specific `docs/architecture.md` with the required sections and diagrams.

### 37. Plugforge Pre-Search is complete

**PRD expectation:** Complete all Pre-Search phases and attach/save the AI conversation artifact.

**Current evidence:** `PRESEARCH.md` is now Plugforge-oriented and answers the PRD pre-search checklist for constraints, OAuth choices, public API shape, webhook reliability, SDK design, portal/self-service, agent-as-citizen, security/failure modes, testing, CI, deployment, and observability. It includes the saved AI conversation artifact summary required for final submission. `docs/plugforge-mvp-evidence.md` links this artifact from the final evidence ledger.

**Gap:** Closed by the Plugforge pre-search artifact and evidence linkage.

**Needed:** No further PRD 37 action. Preserve this entry as historical tracking until the gap ledger is regenerated or archived.

### 38. Plugforge AI cost analysis is complete

**PRD expectation:** Track development spend, CI minutes for TTFE, OAuth test costs, OpenAPI validation overhead, delivery-log storage/egress, production cost projections, and assumptions for fanout, agent active rate, and retention.

**Current evidence:** `audit/AI_COST_ANALYSIS.md` now records direct AI spend, TTFE CI minute estimates, OAuth browser-test compute estimates, OpenAPI validation overhead, delivery-log storage and egress estimates, explicit fanout/active-agent/retention assumptions, and the PRD tiered production cost table.

**Gap:** Closed by the Plugforge-specific AI/platform cost analysis.

**Needed:** Replace planning estimates with actual CI/cloud invoice values when production billing data exists.

### 39. Per-epic final writeups still need TTFE CI proof

**PRD expectation:** Per-epic write-up: before -> fix -> after -> proof. Epic 6 proof is TTFE CI passing; Epic 7 proof is agent audit rows.

**Current evidence:** `docs/plugforge-final-epic-writeup.md` now packages Epics 1-7 with before, fix, after, and proof sections. Epic 6 documents the `verify:ttfe` CI proof contract and retained artifact paths, but `.gitlab-ci.yml` keeps `VERIFY_TTFE_ENABLED` defaulted to `false`, so normal MR/default-branch pipelines do not currently produce the retained TTFE artifacts required to close this gap. Epic 7 links the FleetGraph OAuth/public API audit-row proof and flag-matrix CI job.

**Gap:** Qualified open for Epic 6 CI proof. The final narrative artifact exists, but PRD 39 is not fully closed until TTFE is enabled for a current CI run or the writeup links to a current retained passing TTFE artifact.

**Needed:** Produce and link a current passing `verify:ttfe` CI artifact/run, or enable `VERIFY_TTFE_ENABLED=true` for the relevant MR/default-branch proof path.

### 40. Demo video and social post artifacts are absent

**PRD expectation:** 3-5 minute demo video and social post tagging `@GauntletAI`, with terminal screenshot showing verified webhook arrival.

**Current evidence:** `docs/plugforge-submission/` now contains the safe evidence intake packet: a 3-5 minute demo runbook, social post copy tagging `@GauntletAI`, webhook-arrival evidence requirements, and a final-link manifest template. This is runbook preparation only. It does not include a recorded video, published social URL, or terminal screenshot from a current TTFE/live run.

**Gap:** Qualified open until the submission operator captures and links the public video, published social post, and verified webhook terminal artifact from the submitted commit. Packet-only merge requests must not close issue #63.

**Needed:** Run current TTFE/live evidence, record the 3-5 minute demo, publish the social post, and attach the final public links in the submission manifest or GitLab work item.

### 41. Three Plugforge discoveries are not documented

**PRD expectation:** Three discoveries, preferably around OAuth Device Grant, Zod/OpenAPI generation, HMAC replay protection, async iterator pagination, etc.

**Current evidence:** Resolved. `docs/discovery-writeup.md` now documents three Plugforge-specific discoveries with file references and lessons learned: OAuth Device Grant polling as a server/SDK contract, HMAC webhook replay protection, and async-iterator cursor pagination. `docs/plugforge-mvp-evidence.md` links the discovery write-up from the Plugforge evidence ledger.

**Gap:** Closed for PRD gap 41.

**Needed:** Keep the discovery notes current if the submitted Plugforge evidence changes materially.

### 42. README does not yet provide a one-command external CLI/SDK setup

**PRD expectation:** A grader can install the CLI from the repo and run it against the deployed instance with a clear one-command setup.

**Current evidence:** Resolved for pre-publication tarballs. README documents direct `pnpm add @ship/sdk @ship/cli` once published, the current tarball build/install path for both packages, and `pnpm drill ttfe` as the full external SDK/CLI proof.

**Gap:** The one-command install is still registry-dependent until packages are published.

**Needed:** Replace tarball commands with registry-first commands after package publication.

## Additional Strict-Grader Notes

- `webhook_events.idempotency_key` exists and replay preserves `Ship-Idempotency-Key`, but delivery DTOs and portal views do not expose enough idempotency metadata to diagnose subscriber dedupe behavior.
- OAuth app owner deletion behavior is implicit (`owner_user_id ... ON DELETE CASCADE`) rather than documented as a defended failure mode.
- Webhook retry treats `429` as retryable, while the PRD says subscribers returning `4xx` are permanent failures. That may be a good design choice, but it needs explicit documentation because it is a contract deviation.
- The public webhook deliverer is implemented inside `WebhookService` with `setImmediate()` and a scheduler, not behind an explicit `IWebhookDeliverer` interface. A queue-backed replacement is possible, but not yet expressed as a clean Liskov-substitutable boundary.
- The developer portal shows secret values in a dismissible panel and copy button, but the final security/failure-mode doc should still address screenshot, browser back-button, and log leakage concerns.

## Suggested Completion Order

Use the issue workflow in `gaps/PRD-GITLAB-ISSUE-WORKFLOW.md` when turning these gaps into GitLab issues. In particular, every implementation issue should include a separate read-only freshness gate, and each major milestone should include a queue-refresh issue to update or close downstream issues that drift as implementation lands.

1. Finish contract correctness: per-app webhook isolation, all-list cursor pagination, `X-RateLimit-*` headers, append-only delivery attempts, DLQ attempt count.
2. Expand event coverage: emit all required domain events and allow subscriptions for every PRD event type.
3. Complete SDK/CLI developer experience: `client.sprints`, richer `client.issues`, auth-code helper, token stores, async iterators, PRD-shaped `verifyWebhook`, typed error union, real tail.
4. Make TTFE a real external proof: publishable/tarball SDK and CLI install, clean temp project/container, threshold checks, CI job.
5. Complete portal dogfooding and observability: public audit view, rate-limit diagnostics, full scope/event registry, app-scoped delivery logs.
6. Finish agent-as-citizen beyond one mutation: public API coverage for agent reads/actions and flag-on/off CI proof.
7. Complete submission artifacts: Plugforge pre-search, `docs/architecture.md`, AI cost analysis, per-epic writeup, deployment evidence, demo video, and social post.
