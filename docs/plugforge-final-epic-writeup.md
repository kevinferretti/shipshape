# Plugforge Final Epic Writeup

This document packages the Plugforge final PRD evidence in the requested
per-epic format: before, fix, after, and proof. It links to current repository
artifacts rather than restating the full evidence ledger.

Status: the per-epic narrative is packaged here, but Epic 6 remains an open
proof item until a current passing `verify:ttfe` CI run or retained TTFE
artifact is produced and linked.

Primary references:

- PRD: [reqs/PRD.md](../reqs/PRD.md)
- Evidence ledger: [docs/plugforge-mvp-evidence.md](./plugforge-mvp-evidence.md)
- Discovery write-up: [docs/discovery-writeup.md](./discovery-writeup.md)
- Review runbook: [docs/plugforge-mvp-review.md](./plugforge-mvp-review.md)
- CI automation notes: [docs/codex-ci-automation.md](./codex-ci-automation.md)
- Agent integration proof: [docs/ship-agent-integration.md](./ship-agent-integration.md)

## Epic 1: OAuth App Registration And Authorization

### Before

Ship behaved like an application with internal session-authenticated routes.
Third-party clients did not have a durable app identity, scoped authorization,
or an OAuth path that matched the public platform contract.

### Fix

The platform added OAuth app registration with one-time client secret display,
Authorization Code + PKCE, Device Authorization Grant, refresh-token rotation,
and bearer-token middleware for public API requests.

### After

External clients can authenticate as OAuth apps, users can grant scoped access,
and public requests carry app, user, token, and scope context into the `/api/v1`
boundary.

### Proof

- The MVP evidence ledger records OAuth app preparation, safe credential handoff,
  and OAuth/SDK smoke expectations in
  [docs/plugforge-mvp-evidence.md](./plugforge-mvp-evidence.md#ci-review-loop-evidence)
  and
  [docs/plugforge-mvp-evidence.md](./plugforge-mvp-evidence.md#required-live-evidence).
- The review runbook documents the deployed Authorization Code + PKCE smoke and
  read-only grader app flow in
  [docs/plugforge-mvp-review.md](./plugforge-mvp-review.md#oauth-and-sdk-smoke).

## Epic 2: Public API Contract Layer

### Before

Ship's API surface was internal-first. There was no versioned public contract
that could be validated independently by SDK consumers or graders.

### Fix

The implementation introduced `/api/v1`, route-level scopes, generated OpenAPI
3.1 output, consistent `ApiError` responses, cursor pagination for document
lists, and SDK/spec parity checks.

### After

Public clients have a versioned API boundary and a committed OpenAPI artifact
that is generated from route metadata instead of maintained by hand.

### Proof

- The static OpenAPI copy is committed at
  [docs/openapi.json](./openapi.json).
- The evidence ledger records the OpenAPI generator and validation commands in
  [docs/plugforge-mvp-evidence.md](./plugforge-mvp-evidence.md#ci-review-loop-verification).
- The runbook documents live OpenAPI validation in
  [docs/plugforge-mvp-review.md](./plugforge-mvp-review.md#static-openapi-copy).

## Epic 3: Webhooks, Delivery Log, And Replay

### Before

Domain changes did not produce a developer-facing signed event stream. There
was no public subscription lifecycle, HMAC verifier contract, retry proof, or
replay path.

### Fix

The platform added event registration, public webhook subscriptions, Stripe-style
HMAC signatures, retry/DLQ behavior, delivery logs, replay, and SDK signature
verification.

### After

A public client can subscribe to `document.created`, receive a signed delivery,
verify it with `@ship/sdk`, inspect delivery records, and replay retained
deliveries.

### Proof

- The selected flow table records the CLI signed-webhook loop and replay
  idempotency drill in
  [docs/plugforge-mvp-evidence.md](./plugforge-mvp-evidence.md#prd-listed-integration-and-flow-evidence).
- The local TTFE proof command in
  [docs/plugforge-mvp-evidence.md](./plugforge-mvp-evidence.md#required-live-evidence)
  covers subscription, document creation, signed webhook arrival, SDK
  verification, and replay.

## Epic 4: SDK And Developer Experience

### Before

Developers had no typed package that hid bearer requests, pagination, OAuth
helpers, or webhook signature verification behind stable APIs.

### Fix

The SDK added `ShipClient`, resource clients, OAuth helpers, token stores,
async-iterator pagination, package metadata, clean tarball installation proof,
and the `verifyWebhook(headers, rawBody, secret)` helper.

### After

External examples and the CLI can consume Ship through `@ship/sdk` instead of
importing server internals or duplicating request logic.

### Proof

- SDK install footprint and clean production install proof are recorded in
  [docs/plugforge-mvp-evidence.md](./plugforge-mvp-evidence.md#sdk-install-footprint-evidence).
- The five selected PRD flows show SDK usage by the CLI, browser demo, refresh
  drill, replay drill, and plugin-runtime proof in
  [docs/plugforge-mvp-evidence.md](./plugforge-mvp-evidence.md#prd-listed-integration-and-flow-evidence).

## Epic 5: Developer Portal, Observability, And Performance Gates

### Before

The platform lacked a packaged reviewer path for public deployment evidence,
performance checks, bundle/query baselines, and developer-facing operational
diagnostics.

### Fix

The work added deployment evidence collectors, PRD performance budget checks,
public latency and bundle artifacts, audit/test artifact validation, and portal
surfaces for apps, webhook subscriptions, and delivery logs.

### After

The repository can preserve redacted deployment evidence and fail CI when current
performance or evidence artifacts are missing, stale, or over budget.

### Proof

- Performance gate behavior and artifact sources are documented in
  [docs/plugforge-mvp-evidence.md](./plugforge-mvp-evidence.md#prd-performance-evidence-gate).
- The live evidence contract records current-commit validation for deployment,
  OpenAPI, grader metadata, OAuth/SDK smoke, query-count, audit-test, and TTFE
  artifacts in
  [docs/plugforge-mvp-evidence.md](./plugforge-mvp-evidence.md#issue-58-live-evidence-contract).

## Epic 6: CLI Reference Integration And TTFE

### Before

The platform did not prove the PRD's five-line developer story from a clean
consumer path. Unit tests could pass while SDK packaging, CLI login, webhook
tailing, or signature verification regressed.

### Fix

The CLI reference integration was wired through the SDK for device login,
document commands, and webhook tailing. The TTFE drill packs and installs the
SDK and CLI tarballs into a fresh temp consumer project, creates a document via
the public API, receives a signed webhook, verifies it, replays it, records
timings, and emits redacted artifacts.

### After

TTFE is implemented as an opt-in CI proof for merge requests and default-branch
pushes. A failed install, login, subscription, document creation, signed webhook
receipt, SDK verification, replay, or elapsed-time threshold exits non-zero when
the job runs. Because `VERIFY_TTFE_ENABLED` currently defaults to `false`, normal
MR and default-branch pipelines do not yet produce retained TTFE artifacts.

### Proof

- `verify:ttfe` is defined in
  [.gitlab-ci.yml](../.gitlab-ci.yml) and runs `pnpm drill ttfe` with
  `SHIP_TTFE_MAX_ELAPSED_MS=60000`, `retry: 0`, and retained
  `artifacts/ttfe-drill.log` plus `artifacts/ttfe-drill.json` when
  `VERIFY_TTFE_ENABLED=true`.
- Current proof gap: the job is skipped while `VERIFY_TTFE_ENABLED` remains
  `false`, so Epic 6 still needs a current passing TTFE CI run or retained
  artifact link before the CI proof is complete.
- The CI automation doc describes the TTFE job, failure modes, and artifact
  contract in
  [docs/codex-ci-automation.md](./codex-ci-automation.md#ttfe-drill-gate).
- The evidence ledger records the TTFE CI gate, local drill command, and public
  smoke expectations in
  [docs/plugforge-mvp-evidence.md](./plugforge-mvp-evidence.md#required-live-evidence).

## Epic 7: Agent-As-Citizen Rewire

### Before

FleetGraph could act as a privileged first-party feature that bypassed the same
OAuth app identity, SDK route, scope checks, rate limits, and public audit rows
used by third-party clients.

### Fix

FleetGraph now has a stable first-party OAuth app identity and can use short
five-minute user-attributed access tokens through `@ship/sdk` and `/api/v1`.
Read paths call public FleetGraph agent routes when
`FLEETGRAPH_PUBLIC_API_READS_ENABLED=true`; approved `assign_issue` actions call
`ShipClient.issues.assign()` and `POST /api/v1/issues/:id/assign` when
`FLEETGRAPH_PUBLIC_API_ACTIONS_ENABLED=true`.

### After

The executable FleetGraph read/action paths can run through the same public API
boundary as external clients. The remaining exception is token issuance: the
built-in agent mints short-lived first-party tokens server-side, then all
request handling proceeds through bearer auth, scopes, rate limiting, SDK calls,
and public audit.

### Proof

- Agent-as-citizen evidence records the OAuth model, public API coverage, audit
  rows, and flag-matrix proof in
  [docs/plugforge-mvp-evidence.md](./plugforge-mvp-evidence.md#agent-as-citizen-evidence).
- The agent guide states that public audit rows identify FleetGraph's stable
  OAuth app client id, attributed user id, route, required scope, status,
  latency, token id, and request id in
  [docs/ship-agent-integration.md](./ship-agent-integration.md#first-party-fleetgraph-agent).
- `verify:fleetgraph_agent_flag_matrix` is defined in
  [.gitlab-ci.yml](../.gitlab-ci.yml) and runs the focused FleetGraph suite with
  `FLEETGRAPH_PUBLIC_API_ACTIONS_ENABLED=true` and `false`, retaining
  `artifacts/fleetgraph-agent-flag-<value>.log`.
