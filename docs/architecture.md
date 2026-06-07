# Plugforge Architecture

Plugforge turns Ship into a developer platform without creating a second product runtime. The existing Express API remains the composition root; Plugforge adds OAuth, a versioned public REST boundary, OpenAPI metadata, rate limiting, signed webhooks, and the `@ship/sdk` workspace package around the same domain services used by the internal UI.

## Module Layout

```text
api/src/app.ts                         Express composition root for internal API, OAuth, and /api/v1.
api/src/routes/oauth.ts                Authorization Code + PKCE, Device Grant, refresh-token rotation.
api/src/routes/v1/index.ts             Public API router, request schemas, route metadata, scope guards.
api/src/platform/api-errors/           Public request IDs, validation, and consistent ApiError responses.
api/src/platform/auth/oauthBearer.ts   OAuth bearer-token authentication for /api/v1 only.
api/src/platform/scopes/               ScopeRegistry and requireScope/requireScopes middleware.
api/src/platform/public-api/           Public rate-limit buckets, Retry-After, and audit-log middleware.
api/src/platform/openapi/              Route metadata registry and OpenAPI 3.1 generation.
api/src/platform/events/               EventRegistry, IEventBus, and InProcessEventBus.
api/src/services/                      Shared domain services for documents, issues, sprints, OAuth, webhooks.
sdk/src/                               ShipClient, resource clients, auth helpers, errors, pagination, verifier.
integrations/cli/src/                  Reference CLI that consumes only @ship/sdk.
web/src/pages/DeveloperPortalPage.tsx  Portal surface for apps, subscriptions, deliveries, and one-time secrets.
```

The important boundary is not directory depth; it is route ownership. Internal routes stay under `/api/*` and may use Ship session or legacy API-token auth. Public routes live under `/api/v1/*`, reject session cookies and `ship_*` bearer tokens, and authenticate only with OAuth access tokens.

## SOLID Rationale

Single responsibility: `api/src/routes/v1/index.ts` owns HTTP contracts while `api/src/services/documents.ts`, `api/src/services/issues.ts`, `api/src/services/sprints.ts`, and `api/src/services/webhooks.ts` own domain behavior. Routes validate, authorize, and translate; services mutate state and publish events.

Open/closed: `api/src/platform/scopes/ScopeRegistry.ts` and `api/src/platform/events/EventRegistry.ts` let new scopes and webhook event schemas register as data. Adding a public capability should add a scope definition, route metadata, and service call rather than editing shared authorization logic.

Liskov and interface segregation: SDK consumers depend on narrow resource clients (`client.documents`, `client.issues`, `client.sprints`, `client.webhooks`, `client.agent`) instead of one large client. Pagination and webhook verification are separate helpers, so a CLI command can use only the surface it needs.

Dependency inversion: domain services depend on `IEventBus` from `api/src/platform/events/IEventBus.ts`; tests can swap in a capturing bus, and production uses `inProcessEventBus`. Webhook fanout subscribes to events instead of route handlers calling webhook delivery directly.

## Composition Root

```mermaid
flowchart TB
  App["api/src/app.ts createApp()"]
  App --> OAuth["/oauth/* routes + OAuth rate limits"]
  App --> PublicBase["/api/v1 middleware"]
  App --> Internal["legacy /api/* routes"]
  PublicBase --> RequestId["publicRequestIdMiddleware"]
  RequestId --> Audit["publicApiAuditMiddleware"]
  Audit --> Rate["createPublicRateLimitMiddleware"]
  Rate --> V1["publicV1Routes"]
  V1 --> Bearer["oauthBearerMiddleware"]
  Bearer --> Scope["requireScope / requireScopes"]
  Scope --> Services["domain services"]
  Internal --> Services
  Services --> Bus["IEventBus implementation"]
  Bus --> Webhooks["WebhookService.initializeEventDelivery()"]
```

Test composition uses the same middleware chain but swaps behavior at the edges: public-rate-limit buckets can be reset, domain services expose test event-bus setters, and webhook retry processing accepts deterministic `now`/`limit` inputs. That keeps tests on the real request path without masking production failures.

## Public/Internal API Sequence

```mermaid
sequenceDiagram
  participant Client as SDK/CLI/external app
  participant Public as /api/v1 route
  participant Auth as OAuth + scope + rate limit
  participant Service as Domain service
  participant Bus as IEventBus
  participant Hook as WebhookService
  Client->>Public: Bearer access token + JSON request
  Public->>Auth: reject legacy auth, resolve token, check scope
  Auth-->>Public: publicAuth + request_id + rate headers
  Public->>Service: typed service call
  Service->>Bus: publish platform event after mutation
  Bus->>Hook: enqueue matching deliveries
  Public-->>Client: typed response or ApiError
```

Internal Ship UI routes call the same services but attach session auth, CSRF, and legacy audit behavior before the service call. Public-only concerns (OAuth app identity, granted scopes, rate-limit headers, public audit rows, and webhook subscription ownership) attach at the `/api/v1` layer.

## OAuth Flows

```mermaid
sequenceDiagram
  participant App as Third-party app
  participant Browser as User browser
  participant Ship as Ship OAuth routes
  participant DB as OAuth tables
  App->>Browser: Redirect to /oauth/authorize with S256 challenge
  Browser->>Ship: Authorization request
  Ship->>DB: Persist request, CSRF, code_challenge
  Ship-->>Browser: Login/resume then consent
  Browser->>Ship: Approve consent with CSRF token
  Ship->>DB: Consume request, store authorization code
  Ship-->>App: Redirect with code and state
  App->>Ship: /oauth/token with code_verifier
  Ship->>DB: Validate verifier, consume code, issue tokens
  Ship-->>App: Access token + refresh token
```

```mermaid
sequenceDiagram
  participant CLI
  participant Ship as Ship OAuth routes
  participant User as Browser user
  CLI->>Ship: POST /oauth/device/code
  Ship-->>CLI: device_code, user_code, interval
  CLI->>Ship: Poll /oauth/token
  Ship-->>CLI: authorization_pending or slow_down
  User->>Ship: /oauth/device/verify with user_code
  Ship->>Ship: Verify session, CSRF, attempt lock, membership
  User->>Ship: Approve
  CLI->>Ship: Poll /oauth/token after approval
  Ship->>Ship: Consume device_code and rotate token family
  Ship-->>CLI: Access token + refresh token
```

PKCE validation happens at `/oauth/token`: the submitted verifier is transformed and compared with the stored S256 challenge before an authorization code is consumed. Refresh-token exchange rotates the token family; reuse or invalid client credentials returns `invalid_grant`.

## Webhook Pipeline

```mermaid
flowchart LR
  Service["Domain service mutation"] --> Event["Platform event"]
  Event --> Bus["InProcessEventBus"]
  Bus --> Match["Active subscription match"]
  Match --> Persist["webhook_events + webhook_deliveries"]
  Persist --> Sign["HMAC SHA-256 Ship-Signature"]
  Sign --> Post["Signed HTTP POST"]
  Post --> Result{"2xx?"}
  Result -- "yes" --> Success["delivered + attempt log"]
  Result -- "no, 429 or 5xx/network" --> Retry["failed + next_attempt_at"]
  Result -- "no, other 4xx" --> DLQ["failed/dead-letter"]
  Retry --> Replay["processDueRetries or replay endpoint"]
```

Webhook secrets are encrypted at rest and returned only when a subscription is created or rotated. Deliveries store the secret version used for signing, response status, response excerpt, latency, attempt rows, and idempotency key. The signature format is `Ship-Signature: t=<unix-seconds>,v1=<hex-hmac>`, and the SDK verifier rejects expired timestamps by default after five minutes.

## SDK Surface

Stable public surface for the current Plugforge contract:

- `new ShipClient({ baseUrl, token }).me()`
- Resource clients: `documents`, `issues`, `sprints`, `webhooks`, and `agent`
- OAuth helpers: `ShipClient.authorizationCodeFlow()`, `ShipClient.deviceLogin()`, and `ShipClient.fromTokenStore()`
- Token stores: memory, file, and browser local storage
- Cursor helpers and async iterators for list endpoints
- Error classes with discriminated `kind`: `auth`, `rate_limit`, `not_found`, `validation`, `server`, and `network`
- `verifyWebhook(headers, rawBody, signingSecret)` for signed delivery validation

Pre-1.0 areas are the breadth of resources and agent helper shape. The route map and SDK parity tests are the fitness layer that prevents the public OpenAPI contract from drifting away from the SDK.

## Agent As Citizen

```mermaid
flowchart LR
  BeforeUI["Ship UI or scheduler"] --> BeforeAgent["Agent code"]
  BeforeAgent --> BeforeService["Direct service/database path"]

  AfterAgent["FleetGraph agent"] --> Mint["first-party token mint"]
  Mint --> SDK["@ship/sdk"]
  SDK --> Public["/api/v1"]
  Public --> Domain["same domain services"]
  Domain --> Audit["public_api_audit_logs"]
```

The architectural payoff is visibility and constraint. FleetGraph is a first-party exception for token issuance: the server ensures a workspace-local OAuth app, mints a user-attributed five-minute access token, and does not issue a refresh token. After that handoff, reads and actions use SDK calls, `/api/v1` routes, bearer auth, public scopes, public rate limits, and the same audit trail as external developers. The public path is feature-flagged separately for reads and actions while it is being rolled out, so disabled flags keep FleetGraph on the internal service path instead of overstating the public boundary.

## Contract Decisions And Failure Modes

- Public API auth is OAuth-only. Session cookies and legacy `ship_*` tokens are deliberately rejected on `/api/v1/*`.
- Public errors use `{ code, message, details, request_id }`; SDK errors map those codes into typed error kinds.
- Rate limits apply per token and per app when a token is valid, otherwise per anonymous IP. `429` responses include `Retry-After` plus `X-RateLimit-*` and standard `RateLimit-*` headers. SDK callers should honor `ShipRateLimitError.retryAfterSeconds` before retrying.
- OAuth app client secrets and webhook signing secrets are displayed once on create or rotate, then stored only as hashes or encrypted ciphertext plus fingerprint metadata. The portal must never offer a "show existing secret" path.
- Device verification locks after repeated invalid attempts and uses CSRF/session binding for approval. OAuth polling returns `authorization_pending` or `slow_down` until the user approves.
- Webhook delivery is at-least-once. Subscribers must dedupe with `Ship-Idempotency-Key`; Ship treats `429`, `5xx`, and network failures as retryable, records every attempt, and exposes replay for non-pending deliveries.
- The in-process event bus and webhook queue are sufficient for the MVP and tests. A production queue can replace `IEventBus`/delivery scheduling without changing public route contracts.

OAuth client secret hashes use the `oauth-client-secret:bcrypt:v1:` verifier format for all new confidential apps and rotations. Legacy 64-character SHA-256 hashes are accepted only as a migration window: a successful `/oauth/token` exchange with the raw secret immediately rewrites the row to the current bcrypt verifier. Apps that never authenticate during the window must be rotated by an admin through the developer portal or `pnpm --filter @ship/api plugforge:grader-app` for the grader app. Operators should inventory any remaining legacy rows with `SELECT id, client_id FROM oauth_apps WHERE client_secret_hash ~ '^[a-f0-9]{64}$' AND revoked_at IS NULL;`, notify owners that the raw secret cannot be recovered, and force rotation rather than attempting to export or reconstruct secrets.

If an SDK token store is corrupted, SDK auth helpers fail closed: unreadable JSON, missing token fields, or an invalid refresh-token family clears the local store entry and surfaces a typed auth error instead of sending malformed credentials. The caller must restart Authorization Code or Device Grant. If a refresh token was already accepted by Ship before the store became corrupt, reuse detection still lives server-side, so a stale local copy cannot silently mint a second valid family.

If a subscriber rotates a webhook signing secret mid-flight while deliveries are pending, each delivery verifies against the secret version captured when that delivery was signed. New deliveries use the newly active secret, but retries and replay of an older delivery preserve the original idempotency key and signing-version metadata so subscribers can verify the exact message they received. The portal shows the new raw secret once and keeps only encrypted secret material plus fingerprint/version metadata afterward.

If the queue deliverer crashes mid-batch, persisted `webhook_events`, `webhook_deliveries`, and attempt rows are the recovery boundary. Already-recorded successes stay delivered; retryable failures retain `next_attempt_at`; deliveries with no terminal attempt are eligible when `processDueRetries` or a future worker restarts. The contract remains at-least-once, so duplicate sends are possible and subscribers must dedupe with `Ship-Idempotency-Key`.

If the public OpenAPI generator throws, `/api/v1/openapi.json` fails for that request because the document is generated inside the route handler from `publicRouteRegistry.list()`. Boot does not currently validate the public spec before mounting `/api/v1`, so CI is the fail-fast boundary: public OpenAPI tests, route inventory checks, SDK parity tests, and the committed `docs/openapi.json` comparison catch generation errors or contract drift before deployment. Ship should not fall back to a hand-written spec that can drift from runtime behavior.
