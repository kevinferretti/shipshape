# Plugforge MVP Implementation Plan

Date: 2026-06-01

Source requirements: [`reqs/PRD.md`](../reqs/PRD.md)

This plan turns Ship into a small but real developer platform: OAuth apps, a versioned public API, generated OpenAPI, a typed SDK, signed webhooks, and a CLI proof loop. It is intentionally scoped around a narrow surface that stays true to the PRD: a small public API that matches its spec beats a large surface that drifts.

## MVP Definition

The MVP has two layers.

1. Hard-gate platform contract:
   - OAuth app registration with one-time client secret display.
   - Authorization Code + PKCE working end to end.
   - OAuth bearer middleware on every `/api/v1/*` route.
   - Scope registry with explicit 403 errors naming the missing scope.
   - Public documents API with `GET list`, `GET by id`, and `POST`.
   - Consistent `ApiError` shape on every public failure.
   - OpenAPI generated from route metadata and schemas at `/api/v1/openapi.json`.
   - SDK pnpm monorepo package with `new ShipClient({ token }).me()` against a running server.
   - Regression checks for existing app behavior, latency, bundle size, and query counts.
   - Deployed public Ship with a pre-registered read-only OAuth app for review.

2. Platform proof loop:
   - Device Authorization Grant for CLI login.
   - One-time-use refresh tokens with rotation and stolen-token-family invalidation.
   - In-process event bus and signed `document.created` webhook delivery.
   - Webhook subscriptions and delivery log through `/api/v1/webhooks`.
   - `@ship/sdk` webhook verifier.
   - `ship login`, `ship docs create`, and `ship webhooks tail`.
   - CI Time-to-First-Event drill proving a signed event arrives and verifies.
   - Agent-as-citizen rewire: the Part 2 agent authenticates as a first-party OAuth app and uses the SDK/public API path.

The hard gate should land first. The proof loop should start as soon as the first public document write exists, because it is the best regression test for the platform contract.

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
  Scope --> Audit["public audit middleware"]
  Audit --> Domain["Domain services"]
  Internal --> Domain
  Domain --> EventBus["IEventBus"]
  EventBus --> Matcher["Subscription matcher"]
  Matcher --> Deliverer["Webhook deliverer"]
  Deliverer --> Log["Delivery log and DLQ"]
```

Key rule: UI writes, public API writes, and agent writes must call the same domain service. Domain services publish events through `IEventBus`; route handlers never publish domain events directly.

## Implementation Phases

### Phase 0: Baseline and Guardrails

Goal: make the public boundary cheap to protect before features accumulate.

Tasks:

- Record current baseline commands and metrics:
  - `pnpm --filter @ship/api test`
  - `pnpm build:shared`
  - `pnpm --filter @ship/api build`
  - `pnpm --filter @ship/web build`
  - Existing audit scripts for API latency, bundle size, and query counts if available.
- Add public route mount points in `api/src/app.ts`:
  - `/oauth/*` for OAuth authorization, token, and device routes.
  - `/api/v1/*` for public API.
- Add `api/src/routes/v1/index.ts` as the only public router composition point.
- Add a lint or fitness test that fails if `api/src/routes/v1/**` imports `api/src/routes/**` internal handlers.
- Add a route metadata model before adding public endpoints.

Done when:

- Empty `/api/v1` router boots.
- Boundary fitness test fails on a deliberate internal route import.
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

Why schemas live beside route metadata:

- The metadata is the public contract.
- The Zod schemas are the runtime truth.
- Keeping them adjacent makes the OpenAPI generator, route validation, and SDK parity tests consume the same source rather than drifting through copy-paste.

Done when:

- A placeholder `/api/v1/openapi.json` is generated in-process.
- OpenAPI validates in a unit test.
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

Done when:

- Admin creates an app and sees the secret once.
- Secret is not recoverable from any later endpoint.
- Unit tests cover hash-only storage and rotation.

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
  - renders or redirects to a consent screen.
- `POST /oauth/authorize/consent`
  - records a short-lived authorization code.
  - redirects back to app callback with `code` and `state`.
- `POST /oauth/token`
  - supports `authorization_code`.
  - validates PKCE `code_verifier`.
  - returns access token and refresh token.

Tests:

- Playwright test completes the full browser flow.
- Negative test exchanges with a wrong `code_verifier` and receives `400 invalid_grant`.
- Token expiration returns `401 token_expired`, distinct from generic invalid token.

Done when:

- A registered app can get a usable access token.
- Refresh tokens rotate on use and reuse invalidates the token family.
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

- Extract document create/list/get logic into domain services instead of importing internal route handlers.
- Public route DTOs can be narrower than internal document shape.
- Public `POST /documents` creates wiki documents only for MVP. Existing internal document create supports multiple document types, but public v1 should avoid leaking issue/sprint/project-specific property semantics until those resources have their own public contracts.
- Keep cursor ordering stable with `(created_at, id)` or `(updated_at, id)`, not offset pagination.

Done when:

- Insufficient scope returns 403 and names the missing scope.
- Documents API has OpenAPI entries.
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

Done when:

- CLI login completes in a test.
- CLI can create a document through the public API.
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

MVP implementation:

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
  - `signing_secret_hash`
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

Signing:

- Header: `Ship-Signature: t=<unix-seconds>,v1=<hex-hmac>`.
- HMAC over `timestamp.rawBody`.
- SDK helper: `verifyWebhook(headers, rawBody, secret, toleranceSec = 300)`.

Retry:

- MVP can deliver in-process immediately for first attempt.
- Add deterministic scheduler abstraction for retries.
- Schedule: `1s, 4s, 16s, 1m, 5m, 30m` with jitter.
- 5xx and timeout retry.
- 4xx dead-letter immediately.
- Six failures go to DLQ.

Done when:

- Creating a document through UI or public API emits `document.created`.
- A subscription receives signed POST within 2 seconds in tests.
- Tampered payloads fail SDK verification.
- Delivery log records attempts.
- Replay preserves original idempotency key.

### Phase 8: Developer Portal

Goal: a Ship admin can operate the platform from the existing UI.

MVP portal screens:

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
- Portal may use internal session-authenticated routes for app management.
- For dogfooding, webhook management and delivery browsing should use public `/api/v1` plus OAuth once auth helpers exist.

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
6. Run or simulate `ship webhooks tail`.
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

Done when:

- The five-line developer story works from a clean shell.
- Demo can show terminal event arrival and portal replay.

### Phase 10: Agent-as-Citizen Rewire

Goal: make the existing agent prove the platform boundary by using the same public API and SDK as an external integration.

Tasks:

- Seed a first-party OAuth app for the agent.
- Grant only the scopes the agent actually needs.
- Add a feature flag so the old direct-service path and new SDK/public-API path can be compared during migration.
- Replace direct domain/service calls with `@ship/sdk` calls where the public API has coverage.
- Record public audit rows for agent actions with the agent app `client_id`.
- Keep platform-layer LLM behavior unchanged: one LLM call per user-initiated agent turn.

Done when:

- Existing agent tests pass with the flag off and on.
- Audit rows prove agent actions entered through OAuth + SDK + `/api/v1`.
- Any public API gaps discovered by the rewire are either implemented or explicitly documented as post-MVP.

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
  - refresh token reuse invalidates family once rotation is implemented.
- Webhooks:
  - valid signature passes.
  - tampered body fails.
  - old timestamp fails.
  - 5xx retries.
  - 4xx dead-letters.
  - replay keeps idempotency key.
- Boundary:
  - public API cannot import internal route handlers.
  - integrations cannot import `api/src`.

## Data Migration Order

1. OAuth apps.
2. Authorization codes and access tokens.
3. Refresh token families.
4. Device codes.
5. Public audit log.
6. Webhook subscriptions.
7. Webhook events.
8. Webhook deliveries.

Prefer additive migrations. Do not modify existing session or API-token tables until OAuth bearer middleware is proven.

## Technology Choices

Use the existing Ship stack unless a specific requirement forces more:

- Express for OAuth and `/api/v1`.
- `pg` with direct SQL for persistence.
- `bcryptjs` or Node `crypto.scrypt` for client secret hashing. Prefer the same hashing pattern already used in Ship if present.
- Node `crypto` for HMAC signing and token hashing.
- Zod for request and response schemas.
- `@asteasolutions/zod-to-openapi` for generated OpenAPI, upgraded or configured for OpenAPI 3.1 if needed.
- In-memory event bus and deliverer for MVP.
- Future queue-backed deliverer can be BullMQ, SQS, Inngest, or similar behind the same `IWebhookDeliverer` interface.
- `commander` for the CLI unless we need `oclif` plugin ergonomics.
- No platform-layer LLM calls.

## Edge Cases To Design For

- Client secret is lost: rotate, never recover.
- Redirect URI mismatch: fail closed.
- PKCE verifier mismatch: `400 invalid_grant`.
- User denies consent: redirect with OAuth error.
- Token expires: `401 token_expired`.
- Refresh token reuse: revoke token family.
- App revoked: all its access tokens stop working.
- Workspace membership removed: public token no longer authorizes workspace data.
- Cursor references deleted row: continue from decoded timestamp/id safely.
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
4. Authorization Code + PKCE and refresh-token rotation.
5. Public bearer middleware and scope registry.
6. `/api/v1/me` and public documents read routes.
7. Public documents create route and document domain service extraction.
8. SDK package with `me()` and documents client.
9. Device Grant and CLI login.
10. CLI docs commands.
11. Event registry, `IEventBus`, and `document.created`.
12. Webhook subscriptions, signing, delivery log.
13. Webhook replay and retry/DLQ.
14. Developer portal.
15. TTFE drill and deployment docs.
16. Agent-as-citizen rewire.

Each PR should state which acceptance criterion it advances and which fitness tests were run.

## Resolved Product Decisions

These defaults are now implementation decisions for the MVP:

- OAuth apps are workspace-local. The PRD names app owner, redirect URIs, requested scopes, and pre-registered grader apps, but does not define a cross-workspace installation model.
- Workspace admins can create OAuth apps. A separate developer role is deferred.
- OAuth consent is user plus workspace.
- `/api/v1/me` requires a valid OAuth access token; no separate `profile:read` scope for MVP.
- Public `POST /api/v1/documents` creates wiki documents only.
- Public-created documents default to `workspace` visibility.
- `/api/v1/*` is OAuth-only. Legacy Ship API tokens remain for the existing internal `/api/*` interface and do not authenticate the public API.
- Refresh-token rotation is required in MVP.
- Agent-as-citizen rewire is required in MVP after the TTFE path is working.
- SDK package name is `@ship/sdk`; it may be a pnpm monorepo package for the assignment without being published to npm.
- CLI package name is `@ship/cli`; the executable command is `ship`, as in `ship login`.

## Open Questions

These do not all block starting, but they should be answered before implementation reaches the affected phase.

1. Future app installation model: after MVP, do we want marketplace-style cross-workspace app installs?
2. Access token lifetime: what should the MVP expiration be? Recommended: 15 minutes access token, 30 days refresh token.
3. Rate limits: what are the initial per-app and per-token limits? Recommended MVP default: 60 requests/min/token, 600 requests/min/app.
4. Webhook secret handling: do we show subscription signing secrets exactly once like app secrets?
5. Delivery retention: how long should successful and failed delivery logs remain? Recommended MVP: 7 days success, 30 days failed/DLQ.
6. Developer portal route: where should it live in the UI navigation, and is it admin-only?
7. Grader app: what redirect URI and scopes should the pre-registered read-only OAuth app use?

## Remaining Recommended Defaults

If no product decision is made on the remaining open questions, use these defaults:

- Access tokens last 15 minutes.
- Refresh tokens last 30 days.
- Signing secrets are shown once.
- Successful deliveries retained 7 days; failed/DLQ retained 30 days.
- Developer portal lives under a workspace/admin settings area and is admin-only for MVP.
