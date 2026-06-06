# Plugforge Pre-Search

This document answers the Plugforge PRD pre-search checklist before and during
implementation. It is intentionally platform-focused: OAuth, public API
contract, signed webhooks, SDK/CLI experience, developer portal, security,
testing, CI, deployment, observability, and the FleetGraph agent-as-citizen
rewire.

Reference artifacts:

- PRD source: [`reqs/PRD.md`](../../reqs/PRD.md)
- MVP evidence ledger: [`docs/plugforge-mvp-evidence.md`](../plugforge-mvp-evidence.md)
- Existing Ship discovery notes: [`docs/discovery-writeup.md`](../discovery-writeup.md)

## Saved AI Conversation Artifact

This repository does not have access to an external chat transcript attachment
from the original planning session. The saved reference artifact for submission
is therefore this section plus the checklist answers below.

Conversation summary:

- Prompt: Evaluate Ship against the Plugforge PRD and produce pre-search
  decisions for the platform layer before implementation.
- Context provided: Plugforge PRD, current Ship architecture, existing FleetGraph
  pre-search, gap ledger, and evidence docs.
- Key questions explored: OAuth flow selection, public API boundary, webhook
  signing and retry semantics, SDK ergonomics, developer portal self-service,
  agent-as-citizen auth model, security failure modes, CI gates, deployment
  evidence, and observability.
- Resulting decisions: Use Authorization Code + PKCE for browser/web apps,
  Device Authorization Grant for CLI, short-lived bearer tokens plus rotating
  refresh tokens, a strict `/api/v1` public boundary, generated OpenAPI metadata,
  HMAC-signed webhooks with idempotent replay, resource-segregated SDK clients,
  a CLI TTFE drill as the must-ship reference integration, and public audit rows
  as the proof that FleetGraph uses the same platform path as external clients.
- Tradeoffs recorded: Prefer a small API that matches its spec over broad route
  coverage, use an in-process webhook deliverer for MVP with a queue-shaped
  service boundary, allow a documented first-party token-minting exception for
  FleetGraph rather than pretending it is a third-party OAuth client, and require
  CI artifacts for TTFE/performance/deployment evidence instead of hand-written
  claims.

## Phase 1: Define Your Constraints

### 1.1 Scale And Load Expectations

The realistic demo load is low but bursty: a grader, a local CLI, a browser
demo, and the FleetGraph agent may all call the public API at the same time.
The deployed demo budget is 20 public API requests/minute sustained, with a
short burst ceiling of 80 requests/minute for OAuth redirects, CLI login, and
document creation. Each `document.created` event can fan out to N deliveries for
N matching active subscriptions, so the demo target is 10 events/minute and 10
matching subscriptions/event: 100 delivery attempts/minute before retries.

Seed data should be small and explicit: one read-only grader OAuth app, one
developer-owned app for the TTFE flow, one first-party FleetGraph app, and 8-10
webhook subscriptions split across success, retry, and dead-letter scenarios.
The in-process deliverer is acceptable through 25 matching subscriptions/event
while preserving the PRD target of `< 2 s P95` enqueue-to-first-attempt latency.
At 50 matching subscriptions/event, or sooner if retries share API-process
memory with request handling and push P95 beyond 2 s, the implementation should
switch to the queue-backed deliverer path.

Device flow concurrency during demo is expected to be two CLI sessions, with a
hard test ceiling of five concurrent sessions. The polling implementation still
needs real `slow_down` behavior because device flow clients are easy to over-poll
in scripts. A correct implementation treats the interval as server-controlled
and increases client delay by at least five seconds when `slow_down` is returned.

Delivery-log growth is attempts multiplied by subscriptions multiplied by
events. The normal demo case above produces 100 rows/minute. The retry ceiling
is 10 events/minute x 10 subscriptions x 6 attempts, or 600 rows/minute during a
fully failing subscriber window. Retain successful delivery attempts for 14 days,
dead-lettered and failed attempts for 90 days, and cap portal queries to paged
views of 100 rows. The MVP storage guardrail is 25,000 delivery-log rows per
workspace before pruning or archival must run.

### 1.2 Budget And Cost Ceilings

The platform layer has a zero-LLM production budget. Public API calls, OAuth,
webhooks, SDK, CLI, OpenAPI generation, and portal views must not call an LLM.
The weekly LLM budget for the Epic 7 FleetGraph rewire is USD 25, reserved only
for user-initiated agent turns during implementation review. The rewire is
verified with a before/after measurement from the same scripted agent scenario:
the accepted delta is no more than 10% change in agent turn count, prompt tokens,
completion tokens, and total model cost while the auth/audit path changes to the
public API path.

CI cost is concentrated in TTFE, OAuth browser coverage, Playwright regression,
OpenAPI validation, SDK footprint, and performance audits. The required daily
ceiling is 30 CI minutes/day for normal merge-request checks. The broader daily
ceiling is 90 CI minutes/day when live deployment, TTFE drill, OAuth Playwright,
and full regression evidence are all refreshed. The enforcement mechanism is to
keep narrow checks required on every merge request and run environment-dependent
or full-regression evidence through explicit CI inputs.

The SDK footprint budget is production install gzip size under 250 KB. It should
be enforced by building, packing, installing into a fresh consumer project, and
measuring production dependencies rather than measuring workspace symlinks.

Webhook runaway cost is capped at six attempts per event/subscription, 25,000
delivery-log rows per workspace before pruning/archival, bounded response
excerpts, per-token/app rate limits, per-subscription active flags, and
dead-lettering after configured failed attempts. A subscriber returning 5xx
forever should produce a finite number of attempts and then require explicit
operator replay.

### 1.3 Timeline And Scope Reality

Must-ship epics are OAuth app registration, Authorization Code + PKCE, Device
Authorization Grant for CLI, the `/api/v1` contract layer, documents as the first
public resource, signed webhooks for `document.created`, typed SDK basics, the
developer portal MVP, TTFE drill, and the FleetGraph public API path.

The CLI is the must-ship reference integration because it proves the PRD's
five-line developer story and exercises OAuth, SDK, documents, webhooks, and
signature verification in one loop. Slack and GitHub are useful examples, but
they should not block the core platform proof.

The portal kill criterion is a working app/subscription/delivery self-service
surface. If time is constrained, a read-only delivery-log viewer with replay is
the minimum viable portal after app registration and secret rotation. Rich
filters, virtualized lists, and audit dashboards can follow.

The honest implementation budget is six focused hours/day. The day-by-day plan
against that budget is:

| Day | Hours | Scope                                                                                                                    |
| --- | ----: | ------------------------------------------------------------------------------------------------------------------------ |
| 1   |     6 | Finalize route metadata, OAuth data model, app registration, secret hashing, and PKCE authorization-code flow.           |
| 2   |     6 | Add token exchange, refresh rotation/reuse detection, Device Authorization Grant, and protocol-contract tests.           |
| 3   |     6 | Build `/api/v1` documents, OpenAPI generation/static diff, public error shape, pagination, and grader app preparation.   |
| 4   |     6 | Implement webhook subscriptions, HMAC signing, retry/dead-letter behavior, delivery logs, and deterministic retry tests. |
| 5   |     6 | Ship SDK and CLI TTFE path, packed install drill, footprint check, and webhook verification helper.                      |
| 6   |     6 | Build portal MVP for apps, secrets, subscriptions, delivery logs, replay, and redacted payload display.                  |
| 7   |     6 | Rewire FleetGraph through the public API path, collect audit proof, run deployment evidence, and update final ledgers.   |

### 1.4 Security And Data Sensitivity

Raw `client_secret` values are shown once on create or rotation, then stored only
as password-style hashes. Lost secrets are not recoverable. Users rotate them.
Secret output must not be printed to CI logs, issue comments, committed
artifacts, browser history, or API responses after the one-time reveal.

Access tokens should be short-lived. Refresh tokens rotate on every use, and
reuse of an already-rotated refresh token invalidates the token family. This
turns stolen-refresh-token detection into a deterministic server-side state
transition rather than a best-effort alert.

Webhook payloads should favor identifiers and event metadata over full document
content. Subscribers can fetch current state through the public API with their
own scopes. This reduces accidental content exposure and keeps webhook signing
focused on a compact canonical raw body.

The developer portal's shown-once secret UX should use a transient panel and
copy control, avoid persisting raw secrets in local storage or URL state, and
ensure API/server logs record redacted metadata only. Browser back-button and
refresh should not recover a secret.

### 1.5 Team Skill Inventory

OAuth is the highest-risk protocol area. The implementation should be guided by
RFC 6749, RFC 7636, and RFC 8628 rather than by memory or provider-specific
shortcuts. The mandatory negative PKCE verifier case and device-flow
`slow_down` behavior should be treated as protocol-contract tests, not optional
edge cases.

OpenAPI generation is valuable only if route metadata is the source of truth.
If generation fails late, the fallback is not a hand-maintained permanent spec;
the fallback is to fail CI, fix the metadata, and regenerate the static copy.

SDK design should prioritize the consuming developer's path: install, log in,
call a resource, iterate pages, handle typed errors, and verify webhooks. The
SDK can be hand-written for quality as long as CI detects drift against the
generated OpenAPI contract.

## Phase 2: Architecture Discovery

### 2.1 OAuth Flow Choices

Ship should support refresh tokens from day one. Starting with long-lived access
tokens would simplify the first route but create migration debt in token storage,
revocation, SDK refresh behavior, and security documentation. Short-lived access
tokens plus rotating refresh tokens are a better platform default.

Scope upgrades should require user re-consent. A client granted
`documents:read` should not silently gain `documents:write` or `webhooks:manage`.
Incremental consent can be added later, but the stored grant must record the
exact granted scopes.

The consent screen should live inside the existing Ship web UI so it can reuse
session auth and workspace context. It should still behave like a security
surface: explicit app name, redirect URI, scopes, workspace, allow/deny controls,
and clickjacking protection.

For Device Authorization Grant, the CLI should display both a user code and a
verification URL. Embedding the code in a URL is ergonomic, but supporting manual
paste keeps the flow robust when terminals cannot open browsers.

### 2.2 Public API Shape

All public failures should use the exact `ApiError` shape:
`{ code, message, details?, request_id }`. Rich diagnostics belong under
`details`, not in route-specific top-level fields. This allows SDK error
normalization and route fitness tests to stay simple.

Sparse fieldsets are out of MVP scope. Documents, issues, sprints, and webhooks
should first establish stable list/get/create/update shapes, cursor pagination,
and generated OpenAPI metadata. Field filtering can be additive later.

Versioning starts at `/api/v1`. The default policy should be additive changes in
v1, breaking changes in a future `/api/v2`, and deprecation headers plus docs for
sunset behavior when a v1 field or route is retired.

Every public list endpoint should return `{ data, next_cursor }`, including
webhook subscriptions and delivery logs. Small static registries such as scopes
or event types can be documented as registry endpoints, but resource collections
should keep the same pagination envelope so the SDK can hide cursors reliably.

### 2.3 Webhook Reliability

The signature should cover the timestamp and exact raw request body:
`HMAC_SHA256(secret, "<timestamp>.<rawBody>")`, exposed through
`Ship-Signature: t=<unix-seconds>,v1=<hex-hmac>`. Signing the raw body prevents
JSON reserialization bugs, and including the timestamp enables replay-window
rejection.

The retry schedule should be 1s, 4s, 16s, 1m, 5m, and 30m with jitter in
production. Tests should not sleep for those durations. The deliverer needs an
injectable clock/scheduler or fast-forward control so retry order and terminal
DLQ behavior are deterministic.

4xx subscriber responses are generally permanent failures. 5xx and timeouts are
transient. A documented exception for 429 can be defended as transient if the
implementation honors `Retry-After`; otherwise strict PRD interpretation treats
all 4xx as permanent. The contract needs to be explicit because subscribers will
build operational assumptions around it.

Replay should preserve the original idempotency key. Subscribers should be told
to dedupe on that key, not on timestamp or delivery attempt number. The portal
and delivery API should make idempotency reuse visible enough to diagnose whether
a subscriber deduped a replay correctly.

### 2.4 SDK Design

The SDK can be hand-written for TypeScript ergonomics while CI verifies route,
method, request, response, error, and pagination parity against generated
OpenAPI. Hand-written clients give better names and async iterator behavior;
parity tests reduce drift risk.

SDK errors should normalize public API failures into a discriminated union such
as `auth`, `rate_limit`, `not_found`, `validation`, `server`, and `network`.
Throwing structured SDK errors is acceptable if consumers can switch
exhaustively on `kind`.

Pagination should support both explicit page calls and async iteration. Resource
clients can expose `list({ cursor, limit })` for control and `iterate()` for the
common case. Cursors should remain opaque and consumers should not construct
them.

`ITokenStore` should persist access tokens, refresh tokens, expiry, scope, app,
and user metadata needed for refresh. Browser, file, and memory stores need the
same contract. Concurrent refresh should be serialized by the client so two
parallel calls do not reuse the same refresh token and accidentally revoke the
family.

### 2.5 Developer Portal And Self-Service

The portal should dogfood the public API where practical, especially for
webhook subscriptions, delivery logs, replay, and audit views. OAuth app
registration itself can remain a session-authenticated control-plane operation
because a developer needs an app before they have an OAuth token.

Client secret rotation should show the new secret once and invalidate the old
secret immediately for MVP. A grace period is more operator-friendly but expands
the authentication state model and audit story. Immediate invalidation is easier
to reason about and test.

Delivery logs should be server-paginated, filterable by app/subscription/event
status, and biased toward failed or dead-lettered deliveries. Virtualization is a
UI optimization; cursor pagination and indexes are the durable backend decision.

Payload display should default to redacted summaries with click-to-reveal for
full payloads. This balances debugging with leakage risk, especially in screen
shares and recorded demos.

### 2.6 Agent-As-Citizen Rewire

FleetGraph is first-party infrastructure, not an external third-party app. The
most honest model is a documented first-party token-minting exception: create a
workspace-stable OAuth app, mint short-lived user-attributed access tokens
server-side for approved actions or system-attributed reads, then call the SDK
and `/api/v1` path with normal scopes, rate limits, and public audit.

The agent app should be ensured by service code or migration in every workspace
where FleetGraph runs. Manual seeding is too fragile for deployed environments.

Agent scopes should be minimal and justified by capability: read scopes for
context and proactive candidate scans, write scopes only for approved human
actions such as issue assignment. Recommendation generation should remain
read-only until a user approves a mutation.

The rollout should keep direct-service and SDK/public-API paths behind feature
flags until CI proves both. The flag-on proof must inspect public audit rows so
the platform-citizen claim is observable, not merely inferred from code.

## Phase 3: Post-Stack Refinement

### 3.1 Security And Failure Modes

If an OAuth app owner is deleted, Ship should prevent orphaned active apps. The
preferred MVP behavior is to deactivate or delete owner-bound apps through
foreign keys and make existing tokens fail bearer validation. Historical audit
rows should preserve redacted app/user identifiers for forensics.

If the webhook deliverer crashes mid-batch, the contract is at-least-once
delivery. Subscribers must dedupe using `Ship-Idempotency-Key`. Exactly-once
delivery is not a realistic distributed guarantee for this MVP.

A leaked client secret is handled by rotation and audit. Owners can rotate
manually, admins can force-rotate if needed, and unusual token exchange patterns
for an app should be detectable from public audit logs.

Developer portal forms and OAuth consent actions need normal session protections:
same-site cookies, CSRF protection for state-changing form posts, redirect URI
validation, and no secret values in query strings.

### 3.2 Testing Strategy

The TTFE drill should install packed SDK and CLI tarballs into a fresh temporary
consumer project, not rely on workspace symlinks. That is fast enough for CI and
proves the pre-publication external install path.

OAuth Playwright tests should run against Ship's own auth implementation rather
than external IdPs. The required browser test includes successful PKCE consent
and the wrong `code_verifier` negative exchange returning `invalid_grant`.

Webhook retry tests should use deterministic scheduler control or fast-forwarded
timers. Tests that sleep for 1s, 4s, and 16s will become slow and flaky as the
suite grows.

### 3.3 Tooling And CI

Boundary checks should fail when public API routes import internal route
handlers and when integration packages import `api/src`. The public API may call
shared domain services through intentional service boundaries, but integrations
must consume only `@ship/sdk`.

OpenAPI validation belongs in CI as a failing check: route metadata generates
the spec, the spec validates as OpenAPI 3.1, and the static `docs/openapi.json`
copy is regenerated and diff-checked.

Performance budgets should be automated against stored baselines: public API P95
latency, production bundle size, per-flow query counts, and N+1 detection. The
PRD allows a +10% regression ceiling, so the gate should compare artifacts rather
than rely on a reviewer eyeballing numbers.

### 3.4 Deployment And Hosting

The deployed Ship instance must expose `/health`, `/api/v1/openapi.json`, the
web UI, OAuth authorize/consent/token routes, public document routes, and
webhook management routes. Grader apps should be prepared by a script that
prints only redacted metadata and writes raw secrets to a protected operator
path outside committed artifacts.

The OpenAPI spec should be served live and committed statically at
`docs/openapi.json`. A docs UI can be added later, but the live JSON and static
copy are the hard evidence.

The external CLI/SDK setup should be documented as registry install once
published and tarball install before publication. The TTFE drill is the runnable
proof that those packages work from a clean consumer project.

### 3.5 Observability Of API Usage

Each public API call should record timestamp, app client id, user id, route,
method, status, latency, request id, and scope used. Rate-limit headers should be
present on public responses, and 429s should include retry timing.

The proof that FleetGraph uses the public API is an audit trail, not a diagram:
run the agent read/action path with feature flags enabled, then inspect audit
rows showing the FleetGraph OAuth app client id, public `/api/v1` route, user
attribution, scope, and status.

Delivery observability should include subscription id, event id, event type,
attempt number, status, response excerpt, latency, next retry time, DLQ state,
and idempotency key. A replay should be visibly linked to the original delivery
or event so operators can tell whether duplicate handling worked.
