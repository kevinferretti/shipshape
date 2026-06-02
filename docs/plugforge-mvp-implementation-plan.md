# Plugforge MVP Implementation Plan

Date: 2026-06-01

Source requirements: [`reqs/PRD.md`](../reqs/PRD.md)

This plan turns Ship into a small but real developer platform: OAuth apps, a versioned public API, generated OpenAPI, a typed SDK, signed webhooks, and a CLI proof loop. It is intentionally scoped around a narrow surface that stays true to the PRD: a small public API that matches its spec beats a large surface that drifts.

Scope note: this document is optimized for the MVP hard gate first. Items required by the full Plugforge PRD but not by the MVP hard gate are still planned here, but they are labeled as proof-loop or final/core-PRD work so they do not displace the hard-gate contract.

## MVP Definition

The MVP has one hard-gate layer and one follow-on proof layer.

1. MVP hard-gate platform contract:
   - OAuth app registration with one-time client secret display.
   - Authorization Code + PKCE working end to end.
   - OAuth bearer middleware on every `/api/v1/*` route.
   - Legacy Ship API tokens and session cookies rejected on `/api/v1/*`; the public API is OAuth-only.
   - Authorization/consent flow works from a third-party redirect despite Ship's existing `SameSite=Strict` session cookies, and consent POSTs have explicit CSRF and clickjacking protections.
   - Scope registry with explicit 403 errors naming the missing scope.
   - Public documents API with `GET list`, `GET by id`, and `POST`.
   - Consistent `ApiError` shape on every public failure.
   - OpenAPI generated from route metadata and schemas at `/api/v1/openapi.json`.
   - OpenAPI document emits and validates as OpenAPI 3.1, not the existing internal 3.0 spec.
   - SDK pnpm monorepo package with `new ShipClient({ token }).me()` against a running server.
   - Regression checks for existing app behavior, latency, bundle size, and query counts using the existing audit harness.
   - Deployed public Ship with a pre-registered read-only OAuth app for review.

2. Follow-on proof loop for final/core PRD completion:
   - Per-app and per-token rate limiting with headers on every public response.
   - Public API audit trail with app client id, user id, route, scope, status, latency, and request id.
   - Device Authorization Grant for CLI login.
   - One-time-use refresh tokens with rotation and stolen-token-family invalidation.
   - In-process event bus and signed `document.created` webhook delivery.
   - Webhook subscriptions and delivery log through `/api/v1/webhooks`.
   - `@ship/sdk` webhook verifier.
   - `ShipClient.authorizationCodeFlow()`, `ShipClient.deviceLogin()`, `ITokenStore`, async iterator pagination, and resource clients beyond MVP `me()`.
   - `ship login`, `ship docs create`, and `ship webhooks tail`.
   - CI Time-to-First-Event drill proving a signed event arrives and verifies.
   - Agent-as-citizen rewire: the Part 2 agent authenticates as a first-party OAuth app and uses the SDK/public API path.
   - At least five PRD-listed flows are completed and named with proof artifacts before final submission.

The hard gate should land first. The proof loop should start as soon as the first public document write exists, because it is the best regression test for the platform contract, but it must not hide hard-gate failures.

## Current Ship Anchors

Ship already has the foundation we should extend:

- Backend: Node, Express, TypeScript, direct `pg` SQL in `api/src`.
- Existing routes: internal app API mounted under `/api/*` in `api/src/app.ts`.
- Existing auth: session cookie and legacy API token middleware in `api/src/middleware/auth.ts`.
- Existing OpenAPI: `@asteasolutions/zod-to-openapi` in `api/src/openapi`, served at `/api/openapi.json`.
- Existing documents route: `api/src/routes/documents.ts`, currently route-owned validation and SQL.
- Existing app model: documents, issues, weeks, programs, workspaces, users.
- Existing monorepo: `api`, `web`, `shared`, and audit packages in `pnpm-workspace.yaml`.

The MVP should not introduce a separate auth server or platform service. The "auth server" for this project is Ship's Express API process, with OAuth routes added under Ship.

Current-code hazards to account for explicitly:

- `api/src/middleware/auth.ts` accepts legacy `ship_*` API tokens before session cookies. Public `/api/v1/*` must use a separate OAuth bearer middleware and must not call this middleware.
- Ship session cookies are `SameSite=Strict`. `/oauth/authorize` cannot assume a cross-site entry from a third-party app already carries the Ship session cookie. The flow must preserve the authorization request through login and resume safely.
- Existing document behavior is route-owned in `api/src/routes/documents.ts`. Public and internal document writes cannot share event behavior until the common create/list/get logic is extracted into a domain service.
- Existing OpenAPI generation emits the internal `/api` spec as OpenAPI 3.0.0. The public spec must be independently generated and validated as OpenAPI 3.1.

## Target Module Layout

Add public-platform modules under `api/src/platform` and keep public API handlers under `api/src/routes/v1`.

```text
api/src/platform/
  api-errors/
    ApiError.ts
    publicErrorMiddleware.ts
  audit/
    publicAudit.ts
  oauth/
    apps.ts
    authorizationCodes.ts
    deviceCodes.ts
    tokens.ts
    pkce.ts
    refreshTokenFamilies.ts
  openapi/
    publicRegistry.ts
    publicRoute.ts
    generatePublicOpenApi.ts
  pagination/
    cursor.ts
  ratelimit/
    tokenBucket.ts
  scopes/
    ScopeRegistry.ts
    requireScope.ts
  webhooks/
    EventRegistry.ts
    IEventBus.ts
    InProcessEventBus.ts
    signer.ts
    subscriptions.ts
    deliveries.ts
    InProcessWebhookDeliverer.ts
api/src/routes/
  oauth.ts
  v1/
    index.ts
    me.ts
    documents.ts
    webhooks.ts
sdk/
  package.json
  src/
    ShipClient.ts
    auth/
    documents/
    errors.ts
    pagination.ts
    webhooks/
integrations/
  cli/
    package.json
    src/
      index.ts
      commands/
    tests/
      ttfe.drill.ts
web/src/pages/developer/
  DeveloperPortalPage.tsx
```

Update `pnpm-workspace.yaml` to include `sdk` and `integrations/*` when those packages are added.

## Architecture Shape

```mermaid
flowchart LR
  Web["Ship UI"] --> Internal["Internal /api routes"]
  PublicClient["External app or CLI"] --> Public["Public /api/v1 routes"]
  Public --> Authn["OAuth bearer middleware"]
  Authn --> Scope["requireScope(scope)"]
  Scope --> RateLimit["public rate-limit middleware"]
  RateLimit --> Audit["public audit middleware"]
  Audit --> Domain["Domain services"]
  Internal --> Domain
  Domain --> EventBus["IEventBus"]
  EventBus --> Matcher["Subscription matcher"]
  Matcher --> Deliverer["Webhook deliverer"]
  Deliverer --> Log["Delivery log and DLQ"]
```

Key rule: UI writes, public API writes, and agent writes must call the same domain service. Domain services publish events through `IEventBus`; route handlers never publish domain events directly. For MVP hard gate, the public request path may ship before rate-limit and public-audit persistence are complete, but those middleware interfaces should still be reserved so they can be added without changing route handlers.

## Implementation Phases

### Phase 0: Baseline and Guardrails

Goal: make the public boundary cheap to protect before features accumulate.

Tasks:

- Record current baseline commands and metrics:
  - `pnpm --filter @ship/api test`
  - `pnpm build:shared`
  - `pnpm --filter @ship/api build`
  - `pnpm --filter @ship/web build`
  - `pnpm audit:api`
  - `pnpm audit:bundle`
  - `pnpm audit:db`
  - `pnpm audit:tests`
- Add public route mount points in `api/src/app.ts`:
  - `/oauth/*` for OAuth authorization, token, and device routes.
  - `/api/v1/*` for public API.
- Add `api/src/routes/v1/index.ts` as the only public router composition point.
- Add a lint or fitness test that fails if `api/src/routes/v1/**` imports `api/src/routes/**` internal handlers.
- Add a public-auth isolation fitness test that fails if a legacy `ship_*` API token or session cookie authenticates any `/api/v1/*` route.
- Add a route metadata model before adding public endpoints.

Done when:

- Empty `/api/v1` router boots.
- Boundary fitness test fails on a deliberate internal route import.
- Public-auth isolation test exists and fails until OAuth bearer middleware is wired.
- Existing tests still pass.

### Phase 1: ApiError and Route Metadata

Goal: every public endpoint has a declared contract from the first real route.

Tasks:

- Implement `ApiError`:

```ts
type ApiErrorCode =
  | 'unauthorized'
  | 'token_expired'
  | 'forbidden'
  | 'not_found'
  | 'validation_failed'
  | 'rate_limited'
  | 'invalid_grant'
  | 'server_error';
```

- Add public error middleware that always returns:

```json
{ "code": "validation_failed", "message": "Title is required", "details": {}, "request_id": "..." }
```

- Add request ID middleware for `/api/v1`.
- Create `definePublicRoute` metadata beside each route's Zod request and response schemas:
  - method
  - path
  - required scope
  - request schema
  - response schema
  - error responses
  - pagination flag
- Generate `/api/v1/openapi.json` from the metadata registry, separate from the existing internal `/api/openapi.json`.
- Treat OpenAPI 3.1 as an explicit compatibility task:
  - verify whether the current `@asteasolutions/zod-to-openapi` version can emit valid 3.1.
  - upgrade/configure the generator or wrap the output so `openapi: "3.1.0"` validates against the OpenAPI 3.1 schema.
  - keep the existing internal `/api/openapi.json` unchanged unless a safe shared upgrade is proven.

Why schemas live beside route metadata:

- The metadata is the public contract.
- The Zod schemas are the runtime truth.
- Keeping them adjacent makes the OpenAPI generator, route validation, and SDK parity tests consume the same source rather than drifting through copy-paste.

Done when:

- A placeholder `/api/v1/openapi.json` is generated in-process.
- OpenAPI 3.1 validates in a unit test.
- Public error middleware returns `ApiError` for validation, auth, scope, and unhandled failures.

### Phase 2: OAuth App Registration

Goal: admins can create platform apps and receive credentials safely.

Database:

- `oauth_apps`
  - `id`
  - `workspace_id`
  - `owner_user_id`
  - `name`
  - `client_id`
  - `client_secret_hash`
  - `redirect_uris text[]`
  - `requested_scopes text[]`
  - `created_at`
  - `updated_at`
  - `revoked_at`
- `oauth_app_secret_rotations` if rotation history is needed.

API:

- Internal session-authenticated developer portal route:
  - `POST /api/developer/oauth-apps`
  - `GET /api/developer/oauth-apps`
  - `POST /api/developer/oauth-apps/:id/rotate-secret`
- Or public-admin route if preferred later, but use existing session auth for creation first.

Rules:

- Generate `client_id` as a public random identifier.
- Generate raw `client_secret` once.
- Store only a hash.
- Return the raw secret exactly once on create and rotation.
- Validate redirect URIs strictly.
- Require workspace admin for app creation unless product says otherwise.
- Developer app-management routes are internal session-authenticated routes for MVP hard gate, but they must be CSRF-protected and must reject legacy API-token authentication.
- Redirect URI validation is exact-match on normalized HTTPS URLs, with localhost allowed only in development/test fixtures.

Done when:

- Admin creates an app and sees the secret once.
- Secret is not recoverable from any later endpoint.
- Unit tests cover hash-only storage and rotation.
- Tests cover non-admin rejection, missing CSRF rejection, and legacy API-token rejection on app-management routes.

### Phase 3: OAuth Authorization Code + PKCE

Goal: a web app can complete `/oauth/authorize -> consent -> /oauth/token -> /api/v1/me`.

Database:

- `oauth_authorization_codes`
  - `id`
  - `code_hash`
  - `client_id`
  - `user_id`
  - `workspace_id`
  - `redirect_uri`
  - `scopes text[]`
  - `code_challenge`
  - `code_challenge_method`
  - `expires_at`
  - `consumed_at`
- `oauth_access_tokens`
  - `id`
  - `token_hash`
  - `client_id`
  - `user_id`
  - `workspace_id`
  - `scopes text[]`
  - `expires_at`
  - `revoked_at`
- `oauth_refresh_token_families`
- `oauth_refresh_tokens`

Routes:

- `GET /oauth/authorize`
  - validates `client_id`, `redirect_uri`, `response_type=code`, `scope`, `state`, `code_challenge`, `code_challenge_method=S256`.
  - uses existing session auth for the logged-in Ship user.
  - if no valid Ship session is present, stores the validated authorization request server-side, redirects to login with a safe same-origin continuation, and resumes the consent flow after login.
  - renders or redirects to a consent screen with `frame-ancestors 'none'` / `X-Frame-Options: DENY` protection.
- `POST /oauth/authorize/consent`
  - records a short-lived authorization code.
  - redirects back to app callback with `code` and `state`.
  - requires CSRF protection because it is a session-authenticated state-changing route.
- `POST /oauth/token`
  - supports `authorization_code`.
  - validates PKCE `code_verifier`.
  - returns access token and refresh token.

Public bearer middleware rules:

- Use a new OAuth-only middleware; never call existing `authMiddleware` or `validateApiToken`.
- Populate a public auth context with app, user, workspace, granted scopes, token id, and request id.
- Missing bearer, malformed bearer, invalid token, expired token, revoked app, and removed workspace membership must return distinct `ApiError` responses where required by the hard gate.
- Legacy `ship_*` API tokens and session cookies must not authenticate `/api/v1/*`.

Tests:

- Playwright test completes the full browser flow.
- Playwright test starts from a third-party app origin and proves the flow resumes correctly when the user must log in first.
- Negative test exchanges with a wrong `code_verifier` and receives `400 invalid_grant`.
- Token expiration returns `401 token_expired`, distinct from generic invalid token.
- Consent POST without CSRF is rejected.
- Legacy API token and session-cookie attempts against `/api/v1/me` return 401.

Done when:

- A registered app can get a usable access token.
- If refresh tokens are issued in this phase, they rotate on use and reuse invalidates the token family; otherwise the access-token-only hard gate is accepted and refresh rotation is completed before Device Grant.
- `/api/v1/me` works with that token.
- Bad, missing, and expired bearer tokens all return distinct public auth failures.

### Phase 4: Scope Registry and Public Documents API

Goal: the first real public resource proves the route, auth, scope, error, OpenAPI, and pagination pattern.

Scopes:

- `documents:read`
- `documents:write`
- `issues:read`
- `issues:write`
- `sprints:read`
- `sprints:write`
- `webhooks:manage`

Routes:

- `GET /api/v1/me`
  - scope: authenticated token only.
- `GET /api/v1/documents`
  - scope: `documents:read`
  - response: `{ data, next_cursor }`
  - cursor: opaque base64 over `{ id, timestamp }`
- `GET /api/v1/documents/:id`
  - scope: `documents:read`
- `POST /api/v1/documents`
  - scope: `documents:write`

Implementation notes:

- Extract document create/list/get logic into domain services before implementing public document routes. At minimum:
  - `DocumentService.createWikiDocument`.
  - `DocumentService.listVisibleDocuments`.
  - `DocumentService.getVisibleDocument`.
  - shared visibility checks and workspace scoping.
- Public routes and internal routes must call the service for overlapping behavior; public routes must not import internal route handlers.
- Public route DTOs must be narrower than the internal document shape. Redact fields that are internal workflow metadata, raw `properties` blobs, private-only visibility details, or collaboration state.
- Public `POST /documents` creates wiki documents only for MVP. Existing internal document create supports multiple document types, but public v1 should avoid leaking issue/sprint/project-specific property semantics until those resources have their own public contracts.
- Keep cursor ordering stable with `(created_at, id)`, not offset pagination or mutable `updated_at` ordering.

Done when:

- Insufficient scope returns 403 and names the missing scope.
- Documents API has OpenAPI entries.
- Internal and public document create share the same domain service and both enforce workspace visibility correctly.
- Public-created wiki documents are visible through the internal UI/API when workspace-visible, and internal workspace-visible wiki documents are visible through public `GET /api/v1/documents`.
- Fitness test enumerates public routes and asserts scope, spec entry, error shape, and pagination for list routes.

### Phase 5: SDK Skeleton

Goal: first consumer compiles against the public contract.

Workspace:

- Add `sdk/package.json` with package name `@ship/sdk`.
- Keep it dependency-light.
- Export ESM with TypeScript declarations.

Surface:

```ts
const client = new ShipClient({ baseUrl, token });
await client.me();
await client.documents.list();
await client.documents.get(id);
await client.documents.create({ title: 'hello' });
```

MVP hard gate:

- `new ShipClient({ token }).me()` must return the typed authenticated user against a running server.
- Documents methods should ship in this phase because they are the first real consumer of the public resource contract, but `me()` is the hard-gate minimum.

Follow-on proof-loop SDK surface:

- `ShipClient.authorizationCodeFlow()`.
- `ShipClient.deviceLogin()`.
- `ITokenStore` implementations for memory, local file, and browser localStorage.
- async iterator pagination, e.g. `for await (const doc of client.documents.iterate())`.
- `client.webhooks` and any issues/sprints methods required by the agent-as-citizen rewire.

Errors:

- Map `ApiError` into SDK discriminated union:
  - `auth`
  - `rate_limit`
  - `not_found`
  - `validation`
  - `server`

Tests:

- SDK integration test starts or targets a running API and verifies `client.me()`.
- Spec parity test confirms every MVP public route has an SDK method.
- Dependency rule proves the SDK does not import `api/src`.
- Package-size check records production dependency footprint before final submission.

Done when:

- `new ShipClient({ token }).me()` returns the authenticated user against a running server.
- SDK compiles as a pnpm monorepo package.

### Phase 6: Device Authorization Grant and CLI

Goal: a terminal user can authenticate without copying browser cookies or private tokens.

Database:

- `oauth_device_codes`
  - `device_code_hash`
  - `user_code_hash`
  - `client_id`
  - `scopes text[]`
  - `expires_at`
  - `interval_seconds`
  - `last_polled_at`
  - `authorized_user_id`
  - `authorized_workspace_id`
  - `denied_at`
  - `consumed_at`

Routes:

- `POST /oauth/device/code`
- `GET /oauth/device/verify`
- `POST /oauth/device/verify`
- Extend `POST /oauth/token` with `urn:ietf:params:oauth:grant-type:device_code`.

Device-flow contract:

- `/oauth/token` returns `authorization_pending`, `slow_down`, `expired_token`, `access_denied`, and success responses according to the device-code state.
- Polling too quickly updates `last_polled_at`, increases the effective interval, and returns `slow_down`.
- Verification attempts are rate-limited by user code and client id to prevent brute force.
- Device approval uses the same session, CSRF, and clickjacking protections as the consent flow.

CLI package:

- Add `integrations/cli`.
- Commands:
  - `ship login`
  - `ship docs ls`
  - `ship docs get <id>`
  - `ship docs create --title <title>`
  - `ship webhooks tail`

Implementation notes:

- CLI imports only `@ship/sdk`.
- Token store defaults to a local file outside the repo, such as `~/.ship/tokens.json`.
- Polling honors `authorization_pending` and `slow_down`.
- `ship login` uses `ShipClient.deviceLogin()` and an `ITokenStore`, not one-off CLI HTTP code.

Done when:

- CLI login completes in a test.
- CLI can create a document through the public API.
- Device-flow test proves server-side `slow_down` behavior and resulting token access to `/api/v1/me`.
- Dependency rule prevents CLI from importing `api/src`.

### Phase 7: Event Bus and Webhooks

Goal: public and internal writes emit the same domain events and produce signed deliveries.

Event registry:

- `document.created`
- `document.updated`
- `document.deleted`
- `issue.created`
- `issue.assigned`
- `issue.status_changed`
- `sprint.started`
- `sprint.completed`

Proof-loop implementation:

- Fully implement `document.created`.
- Register schemas for all required event names so the contract is visible.
- Use `IEventBus` with in-process implementation.
- Let the document domain service publish events after the database write succeeds.

Database:

- `webhook_subscriptions`
  - `id`
  - `oauth_app_id`
  - `event_type`
  - `target_url`
  - `signing_secret_ciphertext`
  - `signing_secret_fingerprint`
  - `signing_secret_version`
  - `active`
  - `created_at`
  - `updated_at`
- `webhook_events`
  - `id`
  - `event_type`
  - `schema_version`
  - `payload jsonb`
  - `idempotency_key`
  - `occurred_at`
- `webhook_deliveries`
  - `id`
  - `subscription_id`
  - `event_id`
  - `status`
  - `attempt_number`
  - `next_attempt_at`
  - `response_status`
  - `response_excerpt`
  - `latency_ms`
  - `created_at`
  - `updated_at`

Routes:

- `POST /api/v1/webhooks`
- `GET /api/v1/webhooks`
- `GET /api/v1/webhooks/deliveries`
- `POST /api/v1/webhooks/deliveries/:id/replay`

Subscription rules:

- Return the raw signing secret exactly once on subscription creation and secret rotation.
- Store recoverable signing secret material encrypted at rest; do not store hash-only secrets because Ship must compute outbound HMACs.
- Store a fingerprint/hash for display, lookup, and audit only.
- Validate `target_url` to reduce SSRF risk: require HTTPS in production, block private/link-local/metadata IP ranges after DNS resolution, set strict connect/read timeouts, cap response excerpts, and allow localhost only in test/development.

Signing:

- Header: `Ship-Signature: t=<unix-seconds>,v1=<hex-hmac>`.
- HMAC over `timestamp.rawBody`.
- SDK helper: `verifyWebhook(headers, rawBody, secret, toleranceSec = 300)`.
- Persist the signing secret version used for each delivery so rotation mid-flight can be verified and replayed consistently.

Retry:

- The proof loop can deliver in-process immediately for first attempt.
- Add deterministic scheduler abstraction for retries.
- Schedule retryable failures with jitter from the PRD sequence, but cap terminal state at six failed attempts: failures 1-5 can schedule another attempt; failure 6 goes directly to DLQ.
- 5xx and timeout retry.
- 4xx dead-letter immediately, except `429 Too Many Requests` is intentionally retryable because the subscriber is explicitly asking Ship to back off rather than declaring the payload permanently invalid.
- Six failures go to DLQ.

Done when:

- Creating a document through UI or public API emits `document.created`.
- A subscription receives signed POST within 2 seconds in tests.
- Tampered payloads fail SDK verification.
- Delivery log records attempts.
- Replay preserves original idempotency key.
- SSRF validation rejects private-network targets in production-mode tests.

### Phase 8: Developer Portal

Goal: a Ship admin can operate the platform from the existing UI.

Portal screens:

- Apps list.
- Create app.
- Show raw secret once.
- Rotate secret.
- Webhook subscriptions list.
- Create subscription.
- Delivery log.
- Replay failed delivery.

Implementation notes:

- Use existing React, Vite, shadcn/ui, and route patterns.
- For MVP hard gate, portal app management may use internal session-authenticated routes because OAuth app creation is an admin control-plane action and no public admin route is required yet.
- Internal portal routes must be CSRF-protected, admin-only, and rejected for legacy API-token auth.
- For final/core PRD dogfooding, webhook management, delivery browsing, and any non-control-plane platform operations should use public `/api/v1` plus OAuth once auth helpers exist.
- The portal should expose public audit rows and rate-limit diagnostics after those final/core PRD features land.

Done when:

- A reviewer can register an app and configure a webhook without touching the database.
- Failed delivery is visible and replayable.

### Phase 9: TTFE Drill and Deployment

Goal: prove the platform loop from a clean consumer's point of view.

Drill:

```sh
pnpm drill ttfe
```

Scripted flow:

1. Start clean Ship instance or target test server.
2. Install or link `@ship/sdk`.
3. Run `ship login` via device flow.
4. Register `document.created` webhook subscription.
5. Run `ship docs create --title "hello"`.
6. Run `ship webhooks tail` against a real local test listener.
7. Verify signed event with SDK helper.
8. Emit elapsed timings for each stage.

CI target:

- Under 60 seconds in CI.
- Zero flakes over repeated runs before final submission.

Deployment:

- Ship app publicly reachable.
- `/api/v1/openapi.json` publicly reachable.
- Pre-register at least one read-only OAuth app for review.
- Commit static OpenAPI copy to `docs/openapi.json`.
- Add README instructions for the grader app redirect URI, scopes, and safe credentials handoff.

Done when:

- The five-line developer story works from a clean shell.
- Demo can show terminal event arrival and portal replay.
- CI drill runs from a clean temporary workspace without importing `api/src` or relying on workspace-only shortcuts, except where explicitly documented for unpublished `@ship/sdk` installation.

### Phase 10: Agent-as-Citizen Rewire

Goal: make the existing agent prove the platform boundary by using the same public API and SDK as an external integration. This is final/core PRD proof, not an MVP hard-gate blocker.

Tasks:

- Seed a first-party OAuth app for the agent.
- Decide and document the agent OAuth flow before implementation. If the agent acts without an interactive user, defend whether Client Credentials is required; if it acts on behalf of a user, defend the user-grant model.
- Grant only the scopes the agent actually needs.
- Add a feature flag so the old direct-service path and new SDK/public-API path can be compared during migration.
- Inventory existing agent/MCP operations and identify required public API coverage. Do not claim the rewire is complete while required issue/sprint/document update operations still use privileged internal paths.
- Replace direct domain/service calls with `@ship/sdk` calls where the public API has coverage.
- Record public audit rows for agent actions with the agent app `client_id`.
- Keep platform-layer LLM behavior unchanged: one LLM call per user-initiated agent turn.

Done when:

- Existing agent tests pass with the flag off and on.
- Audit rows prove agent actions entered through OAuth + SDK + `/api/v1`.
- Any public API gaps discovered by the rewire are implemented or explicitly documented as final-scope gaps; undocumented internal fallbacks fail the proof.

## Fitness Tests

Add these tests early and keep them red-green as implementation progresses:

- Public route inventory:
  - every `/api/v1/*` route has metadata.
  - every route declares scope behavior.
  - every route has an OpenAPI path entry.
- Error shape:
  - missing token.
  - invalid token.
  - expired token.
  - insufficient scope.
  - validation failure.
  - server failure path.
- OpenAPI:
  - generated document validates.
  - public spec uses OpenAPI 3.1.
  - route metadata and spec paths match.
- SDK parity:
  - every MVP operation has an SDK method.
  - SDK typed errors map from `ApiError`.
- OAuth:
  - correct PKCE exchange succeeds.
  - wrong verifier returns `invalid_grant`.
  - third-party-origin authorize flow resumes after login with `SameSite=Strict` session cookies.
  - consent POST rejects missing or invalid CSRF token.
  - `/api/v1/*` rejects legacy `ship_*` API tokens.
  - `/api/v1/*` rejects session-cookie-only requests.
  - refresh token reuse invalidates family once rotation is implemented.
- Document service parity:
  - public and internal document creation call the shared domain service.
  - public-created documents appear through existing internal list/get paths when visible.
  - internal workspace-visible wiki documents appear through public list/get paths.
- Rate limits and audit, final/core PRD:
  - every public response carries rate-limit headers once the rate limiter lands.
  - 429 returns `ApiError` plus `Retry-After`.
  - every public API call records app client id, user id, route, scope, status, latency, and request id.
- Webhooks:
  - valid signature passes.
  - tampered body fails.
  - old timestamp fails.
  - hash-only signing secret storage is forbidden by test or schema review; encrypted signing secret material is available to the signer.
  - private-network webhook targets are rejected in production-mode validation.
  - 5xx retries.
  - 4xx dead-letters.
  - replay keeps idempotency key.
- Boundary:
  - public API cannot import internal route handlers.
  - integrations cannot import `api/src`.

## Data Migration Order

1. OAuth apps.
2. OAuth grants/consents.
3. Authorization codes and access tokens.
4. Refresh token families.
5. Device codes.
6. Public audit log.
7. Public rate-limit storage if in-memory buckets are not enough for the deployed topology.
8. Webhook subscriptions.
9. Webhook events.
10. Webhook deliveries.

Prefer additive migrations. Do not modify existing session or API-token tables until OAuth bearer middleware is proven.

## Technology Choices

Use the existing Ship stack unless a specific requirement forces more:

- Express for OAuth and `/api/v1`.
- `pg` with direct SQL for persistence.
- `bcryptjs` or Node `crypto.scrypt` for client secret hashing. Prefer the same hashing pattern already used in Ship if present.
- Node `crypto` for HMAC signing and token hashing.
- Encrypted-at-rest storage for webhook signing secrets because Ship must recover the secret to sign outbound deliveries; hashes are only for fingerprints and audit display.
- Zod for request and response schemas.
- `@asteasolutions/zod-to-openapi` for generated OpenAPI, upgraded or configured for OpenAPI 3.1 if needed.
- In-memory event bus and deliverer for the proof loop.
- In-memory token buckets are acceptable for a single-process deployed MVP, but the middleware contract must be per-token and per-app and must emit standard rate-limit headers.
- Future queue-backed deliverer can be BullMQ, SQS, Inngest, or similar behind the same `IWebhookDeliverer` interface.
- `commander` for the CLI unless we need `oclif` plugin ergonomics.
- No platform-layer LLM calls.

## Edge Cases To Design For

- Client secret is lost: rotate, never recover.
- Redirect URI mismatch: fail closed.
- Third-party OAuth authorize starts without a Ship session due to `SameSite=Strict`: preserve the validated authorization request and resume after login.
- Consent POST missing CSRF token: reject.
- Consent screen embedded in a frame: block with frame protections.
- PKCE verifier mismatch: `400 invalid_grant`.
- User denies consent: redirect with OAuth error.
- Token expires: `401 token_expired`.
- Legacy `ship_*` API token sent to `/api/v1/*`: reject as unauthorized.
- Refresh token reuse: revoke token family.
- App revoked: all its access tokens stop working.
- Workspace membership removed: public token no longer authorizes workspace data.
- Cursor references deleted row: continue from decoded timestamp/id safely.
- Webhook target resolves to private, link-local, loopback, or metadata IP in production: reject.
- Subscriber timeout: retry.
- Subscriber 400: permanent failure.
- Subscriber 500: retry.
- Signing secret rotated mid-flight: verify against the subscription secret used at send time.
- Queue deliverer crashes after event recorded but before delivery: outbox upgrade path can recover.
- OpenAPI generation fails at boot: fail startup in production, fail tests always.

## Suggested PR Slices

1. Public platform skeleton and guardrails.
2. ApiError, request IDs, route metadata, and generated public OpenAPI.
3. OAuth app registration and secret rotation.
4. Authorization Code + PKCE, login continuation, consent CSRF, and public OAuth bearer isolation.
5. Scope registry and `/api/v1/me`.
6. Document domain service extraction and internal-route parity tests.
7. Public documents read/write routes.
8. SDK package with `me()` and documents client.
9. MVP deployment, public OpenAPI, grader app, and hard-gate regression evidence.
10. Refresh-token rotation and token-family reuse detection.
11. Device Grant and CLI login.
12. CLI docs commands.
13. Public rate-limit and audit middleware.
14. Event registry, `IEventBus`, and `document.created`.
15. Webhook subscriptions, encrypted signing secrets, signing, delivery log.
16. Webhook replay and retry/DLQ.
17. Developer portal.
18. TTFE drill and deployment docs.
19. Agent-as-citizen rewire.

Each PR should state which acceptance criterion it advances and which fitness tests were run.

## Resolved Product Decisions

These defaults are now implementation decisions for the MVP:

- OAuth apps are workspace-local. The PRD names app owner, redirect URIs, requested scopes, and pre-registered grader apps, but does not define a cross-workspace installation model.
- Workspace admins can create OAuth apps. A separate developer role is deferred.
- OAuth consent is user plus workspace.
- OAuth authorization requests are persisted through login so existing `SameSite=Strict` session cookies do not break third-party authorize redirects.
- Consent POSTs are CSRF-protected and consent screens cannot be framed.
- `/api/v1/me` requires a valid OAuth access token; no separate `profile:read` scope for MVP.
- Public `POST /api/v1/documents` creates wiki documents only.
- Public-created documents default to `workspace` visibility.
- `/api/v1/*` is OAuth-only. Legacy Ship API tokens remain for the existing internal `/api/*` interface and do not authenticate the public API.
- Refresh-token rotation is required for final/core PRD completion; if refresh tokens are issued before then, rotation and family invalidation are required immediately.
- Agent-as-citizen rewire is required for final/core PRD completion after the TTFE path is working; it is not a Tuesday MVP hard-gate blocker.
- SDK package name is `@ship/sdk`; it may be a pnpm monorepo package for the assignment without being published to npm.
- CLI package name is `@ship/cli`; the executable command is `ship`, as in `ship login`.
- Webhook signing secrets are shown once but stored encrypted, not hash-only.
- Public rate limiting and public audit are final/core PRD gates and should be wired behind middleware interfaces during MVP skeleton work.

## Open Questions

These do not all block starting, but they should be answered before implementation reaches the affected phase.

1. Future app installation model: after MVP, do we want marketplace-style cross-workspace app installs?
2. Access token lifetime: what should the MVP expiration be? Recommended: 15 minutes access token, 30 days refresh token.
3. Rate limits: what are the initial per-app and per-token limits? Recommended initial default: 60 requests/min/token, 600 requests/min/app.
4. Webhook secret rotation: should old and new signing secrets overlap for a grace window, or should rotation invalidate the old secret immediately?
5. Delivery retention: how long should successful and failed delivery logs remain? Recommended initial default: 7 days success, 30 days failed/DLQ.
6. Developer portal route: where should it live in the UI navigation, and is it admin-only?
7. Grader app: what redirect URI and scopes should the pre-registered read-only OAuth app use?
8. Final flow count: which five PRD-listed integrations/flows will be claimed for final submission beyond the required CLI?

## Remaining Recommended Defaults

If no product decision is made on the remaining open questions, use these defaults:

- Access tokens last 15 minutes.
- Refresh tokens last 30 days.
- Signing secrets are shown once.
- Successful deliveries retained 7 days; failed/DLQ retained 30 days.
- Developer portal lives under a workspace/admin settings area and is admin-only initially.
