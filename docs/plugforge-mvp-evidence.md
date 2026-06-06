# Plugforge MVP Hard-Gate Evidence

This ledger records evidence for merge request !70. The automated review loop
started from commit `9e90a1a6f7ead64cf868dfab9935c18de489959e`; later commits
on the same MR branch should keep this ledger current.

Hard-gate status: pending full live evidence artifact. The repository now
contains the deployment evidence collector and CI artifact retention needed to
prove the live deployment for the submitted commit. The public OVH smoke records
deployment identity, live OpenAPI, public latency, and bundle artifacts on every
deployment. The full `smoke:plugforge_live_evidence` job remains fail-closed
unless a deployment operator supplies the approved grader OAuth token and
redacted grader metadata, and the current pipeline provides the PRD performance
and TTFE producer artifacts described below.

## CI Review Loop Evidence

Recorded at: `2026-06-02T05:16:11Z`

| Requirement                               | Evidence                                                                                                                                                                                        | Result   |
| ----------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- |
| Static public OpenAPI copy                | `docs/openapi.json` committed for the public `/api/v1` contract.                                                                                                                                | Recorded |
| Public OpenAPI generator                  | `api/src/scripts/generate-public-openapi.ts` generates the static copy.                                                                                                                         | Recorded |
| Read-only grader app preparation          | `api/src/scripts/prepare-grader-oauth-app.ts` creates or rotates `Plugforge Grader Read-Only`, rejects write/manage scopes, and fails closed when a workspace name matches multiple workspaces. | Recorded |
| Safe credential handoff                   | Grader credential output requires `GRADER_OAUTH_OUTPUT_PATH`; stdout contains only non-secret metadata, and the secret file is forced to mode `0600`.                                           | Recorded |
| Existing audit harness artifact locations | Baseline and category artifacts are under `audit/artifacts/`; FleetGraph deployment artifacts are under `api/artifacts/`.                                                                       | Recorded |
| Plugforge AI/platform cost analysis       | [`audit/AI_COST_ANALYSIS.md`](../audit/AI_COST_ANALYSIS.md) records development spend, CI/test/storage/egress assumptions, production projections, and limitations.                             | Recorded |

## Plugforge Pre-Search Evidence

Recorded at: `2026-06-04T16:02:56Z`

| Requirement                    | Evidence                                                                                                                                           | Result   |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------- | -------- |
| Pre-search checklist completed | [`presearch.md`](./plugforge/presearch.md) now answers all Plugforge PRD pre-search phases: constraints, architecture discovery, and post-stack refinement. | Recorded |
| AI conversation artifact saved | [`presearch.md`](./plugforge/presearch.md) includes a saved AI conversation artifact summary with prompt, context, key questions, decisions, and tradeoffs. | Recorded |
| Final evidence linkage         | This ledger links the pre-search artifact alongside the PRD, gap analysis, and discovery write-up.                                                 | Recorded |

## Plugforge Discovery Evidence

Recorded at: `2026-06-04T17:25:37Z`

| Requirement                  | Evidence                                                                                                                                                                               | Result   |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- |
| Three Plugforge discoveries  | [`docs/discovery-writeup.md`](./discovery-writeup.md) documents OAuth Device Grant polling, HMAC webhook replay protection, and async-iterator cursor pagination with file references. | Recorded |
| PRD discovery checklist item | The discovery notes are Plugforge-specific and replace the earlier app-architecture topics that did not satisfy the platform discovery requirement.                                    | Recorded |

## Plugforge Submission Evidence Intake

Recorded at: `2026-06-04T16:58:00Z`

| Requirement              | Evidence                                                                                                                                                                                                                                                                           | Result                               |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------ |
| Demo video runbook       | [`docs/plugforge-submission/demo-video-runbook.md`](./plugforge-submission/demo-video-runbook.md) defines the required 3-5 minute flow: clean terminal install, `ship login`, document creation, verified `ship webhooks tail`, developer-portal replay, and final artifact links. | Ready for operator recording         |
| Social post copy         | [`docs/plugforge-submission/social-post.md`](./plugforge-submission/social-post.md) provides the final post copy and includes the required `@GauntletAI` tag.                                                                                                                      | Ready to post after evidence capture |
| Webhook arrival evidence | [`docs/plugforge-submission/webhook-arrival-evidence.md`](./plugforge-submission/webhook-arrival-evidence.md) defines the terminal screenshot or retained artifact requirements for verified signed webhook arrival without committing secrets.                                    | Awaiting current TTFE/live capture   |
| Submission manifest      | [`docs/plugforge-submission/README.md`](./plugforge-submission/README.md) lists the final links that the submission operator must fill with the public video, post, terminal evidence, and current TTFE artifacts.                                                                 | Recorded                             |

The repo now contains the safe, reviewable evidence intake packet. This is
runbook preparation only; it does not satisfy PRD 40/42 final submission
acceptance on its own. The actual 3-5 minute video, published social URL, and
terminal screenshot must still be captured from a current passing TTFE or live
deployment run; fabricated recordings or historical artifacts from another
commit are not acceptable evidence. Do not mark issue #63 or PRD 40/42 resolved
based only on this packet, and do not use this packet-only change as a
`Closes #63` merge request.

## CI Review Loop Verification

These commands were run in the review sandbox on `2026-06-02`.

| Command                                                                                                                                                                | Result                                                                                                           |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `shared/node_modules/.bin/tsc -p shared/tsconfig.json`                                                                                                                 | Passed                                                                                                           |
| `sdk/node_modules/.bin/tsc -p sdk/tsconfig.json`                                                                                                                       | Passed                                                                                                           |
| `cd api && ./node_modules/.bin/tsc -p tsconfig.json`                                                                                                                   | Passed                                                                                                           |
| `node api/dist/scripts/generate-public-openapi.js`                                                                                                                     | Passed; regenerated `docs/openapi.json`.                                                                         |
| `node -e "...validate docs/openapi.json..."`                                                                                                                           | Passed; OpenAPI `3.1.0` and required paths `/openapi.json`, `/me`, `/documents`, `/documents/{id}` were present. |
| `GRADER_OAUTH_REDIRECT_URI=https://grader.example.com/oauth/callback node api/dist/scripts/prepare-grader-oauth-app.js`                                                | Failed closed with `Set GRADER_OAUTH_OUTPUT_PATH...`; no secret was printed.                                     |
| `api/node_modules/.bin/vitest run api/src/scripts/prepare-grader-oauth-app.test.ts api/src/routes/v1/public-openapi.test.ts api/src/routes/v1/sdk-spec-parity.test.ts` | Passed; 3 files and 10 tests.                                                                                    |
| `git diff --check`                                                                                                                                                     | Passed                                                                                                           |

## SDK Install Footprint Evidence

Recorded at: `2026-06-03T00:54:46Z`

Command: `pnpm sdk:footprint`

Artifact path: `artifacts/sdk-footprint.json`

Assumptions:

- The SDK is built before packing.
- The packed tarball is installed into a fresh temporary consumer project with `pnpm add --prod --ignore-scripts`.
- The enforced budget is the gzip size of the clean production `node_modules` install footprint.
- The SDK currently has no runtime production dependencies; future production dependencies are included by the same clean install measurement.

| Metric                                      | Current value | Threshold | Result |
| ------------------------------------------- | ------------- | --------- | ------ |
| Packed SDK tarball                          | 35.69 KB      | Recorded  | Pass   |
| Installed SDK package gzip footprint        | 36.27 KB      | Recorded  | Pass   |
| Production install gzip footprint           | 37.3 KB       | 250 KB    | Pass   |
| Production runtime dependency package count | 0             | Recorded  | Pass   |

CI enforcement: `.gitlab-ci.yml` runs `verify:sdk_footprint` for SDK/package/CI changes and keeps `artifacts/sdk-footprint.json` for 30 days. The default budget is `250 * 1024` bytes and can be overridden with `SHIP_SDK_FOOTPRINT_LIMIT_BYTES`.

External install smoke: `pnpm sdk:external-smoke` builds and packs both
`@ship/sdk` and `@ship/cli`, installs the generated tarballs into a fresh
temporary consumer project, starts the installed `ship` binary with `--help`,
imports the SDK at runtime, and type-checks an external consumer file. Registry
publication remains operator-owned; this smoke is the pre-publication contract
that the packages work outside the workspace.

## PRD Performance Evidence Gate

The repository now enforces the PRD performance proof with `pnpm audit:prd-performance`, backed by [`audit/prd-performance-budgets.json`](../audit/prd-performance-budgets.json). The gate consumes the latest same-phase artifacts from:

- `pnpm audit:api`
- `pnpm audit:bundle`
- `pnpm audit:db`
- `pnpm audit:tests`

Thresholds:

| Check                 | Threshold                                                                                                                                                                                                                               |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| API latency P95       | Each measured endpoint must stay below the PRD hard budget of `3000 ms` and within `+10%` of the recorded Part 1/category baseline.                                                                                                     |
| Bundle size           | Initial page-load gzip bundle and total production bundle size must stay within `+10%` of the recorded baseline.                                                                                                                        |
| Query count           | Each audited user flow must stay within `+10%` of the recorded baseline query count, rounded up.                                                                                                                                        |
| N+1 detection         | Every audited user flow must report `false`.                                                                                                                                                                                            |
| Tests                 | `fail_count <= 0` and `flaky_count <= 0`.                                                                                                                                                                                               |
| Artifact freshness    | Each source artifact must be complete and measured at current HEAD unless the gate is run with `--allow-stale` for historical review.                                                                                                   |
| Budgeted key coverage | Every endpoint or flow listed in `audit/prd-performance-budgets.json` must be present in the source artifacts before the gate compares values. Missing `p95_ms`, `total_queries_per_flow`, or `n_plus_one_detected` keys fail the gate. |

CI enforcement: `.gitlab-ci.yml` adds `verify:prd_performance`, which runs on merge-request and default-branch pipelines, starts the API with query-audit logging, runs the API, database, bundle, and audited test commands, runs `pnpm audit:prd-performance`, and preserves `audit/artifacts/baseline/` plus the API/query logs for 30 days. Current target SHA, run timestamp, and source artifact paths are recorded in the retained CI artifact manifests for each run rather than as static checked-in values. The blocking CI test profile runs API/web Vitest twice for flake signal, runs the critical-flow Playwright E2E scope once with retries disabled, splits that E2E pass across two shard processes without increasing the total Playwright worker budget, and runs coverage with per-command timeouts. The audit platform runner also includes `prd-performance` in `audit:run -- --suites all`, so full manual audit runs continue to fail when the evidence set breaches these budgets.

Local CI-worker exception: this issue worker could not generate current performance artifacts in the sandbox because `pnpm` requires a Corepack registry download and network access is unavailable, while the API/database audits require a live app/database stack and Docker is not installed. The current local verification recorded this as a blocked execution path rather than substituting deterministic demo output.

## Playwright Regression Suite Evidence

Recorded at: `2026-06-03T23:59:53Z`

Current HEAD: `687a7a577842f2ec8db3be23813f5b5660a452de`

| Command                               | Result                                                                                                                                                                                            |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm test:e2e`                       | Blocked before Playwright startup. Corepack attempted to download `pnpm@10.27.0` from `registry.npmjs.org` and failed with `getaddrinfo EAI_AGAIN`; network access is unavailable in this worker. |
| `./node_modules/.bin/playwright test` | Blocked in `e2e/global-setup.ts` while running `pnpm build:api`; the same Corepack download failed with `getaddrinfo EAI_AGAIN`.                                                                  |
| `docker version`                      | Blocked because `docker` is not installed in this worker. The default local e2e path uses Testcontainers unless `E2E_EXTERNAL_DATABASE_URL` points at an external PostgreSQL service.             |

CI enforcement: `.gitlab-ci.yml` adds the opt-in `verify:playwright_regression` job, which runs the full existing `pnpm test:e2e` suite when `VERIFY_PLAYWRIGHT_REGRESSION_ENABLED=true`, installs Chromium, uses the existing `E2E_EXTERNAL_DATABASE_URL` fixture path against a GitLab PostgreSQL service instead of Docker/Testcontainers, and preserves `playwright-report/` plus `test-results/` for 30 days. This worker did not produce a passing full-suite result because package-manager bootstrap and Docker are unavailable in the sandbox; the next enabled GitLab `verify:playwright_regression` artifact is the durable pass/fail evidence for the full suite.

## PRD-Listed Integration And Flow Evidence

Issue #52 selects five PRD-listed flows that can be defended from runnable code,
docs, or proof artifacts without claiming absent Slack or GitHub integrations.
Each selected flow uses Ship OAuth, public API, SDK, signed webhook, or plugin
runtime paths.

| Selected flow                               | PRD source                                                                                                | Runnable proof                                                                                                                                               | Artifact or review path                                                                                                                 | Current status                                                                                                                                                                                                                                                         |
| ------------------------------------------- | --------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| CLI reference integration                   | PRD reference integrations: CLI must ship with device flow, docs commands, and webhook tail.              | `DATABASE_URL=postgresql://localhost:5432/ship_test SHIP_TTFE_EVIDENCE_PATH=artifacts/ttfe-drill.json pnpm drill ttfe`                                       | `integrations/cli/src/runCli.ts`, `integrations/cli/src/__tests__/webhooks.test.ts`, `artifacts/ttfe-drill.json` when the drill is run. | Complete locally/CI when the TTFE drill passes; verifies device login, public document creation, signed webhook receipt, SDK helper verification, and replay.                                                                                                          |
| Browser SDK demo                            | PRD should-ship browser SDK demo using Authorization Code + PKCE.                                         | `SHIP_PROXY_TARGET=http://localhost:3000 pnpm --dir integrations/ship-mvp mvp:dev`                                                                           | `integrations/ship-mvp/README.md`, `integrations/ship-mvp/src/App.tsx`, `integrations/ship-mvp/src/App.test.tsx`                        | Complete as a standalone SPA demo; imports workspace `@ship/sdk/browser`, uses `ShipClient.authorizationCodeFlow()` with `BrowserLocalStorageTokenStore`, exchanges the callback code without a client secret, and lists/creates documents through `client.documents`. |
| Refresh-token rotation and reuse rejection  | PRD OAuth helper expectations include refresh-token rotation and invalid-grant handling.                  | `DATABASE_URL=postgresql://localhost:5432/ship_test SHIP_TTFE_EVIDENCE_PATH=artifacts/oauth-refresh-rotation.json pnpm drill oauth-refresh-rotation`         | `scripts/drill.mjs` standalone drill; `api/src/routes/oauth.test.ts` covers backend rotation/reuse cases.                               | Complete proof command added; mints a token through the real device grant, refreshes through `/oauth/token`, rejects reuse with `invalid_grant`, and verifies family revocation.                                                                                       |
| Webhook replay idempotency subscriber proof | PRD webhook replay/idempotency expectation: replay preserves `Idempotency-Key` so subscribers can dedupe. | `DATABASE_URL=postgresql://localhost:5432/ship_test SHIP_TTFE_EVIDENCE_PATH=artifacts/webhook-replay-idempotency.json pnpm drill webhook-replay-idempotency` | `scripts/drill.mjs` standalone drill; `api/src/routes/v1/public-webhooks.test.ts` covers replay key preservation.                       | Complete proof command added; creates a public webhook subscription, triggers `document.created`, replays the delivery through public API, and proves the receiver observes the same `Ship-Idempotency-Key` as a duplicate.                                            |
| Experimental in-process plugin runtime      | PRD stretch flow: one `document.beforeCreate` hook with hard CPU/memory caps.                             | `SKIP_API_TEST_DB_SETUP=1 sh -c 'cd api && ../node_modules/.bin/vitest run --config vitest.config.ts src/services/documents.test.ts'`                        | `api/src/platform/plugins/InProcessPluginRuntime.ts`, `api/src/services/documents.ts`, `api/src/services/documents.test.ts`             | Complete as an experimental in-process runtime proof; document creation executes registered `document.beforeCreate` plugins in a capped worker-thread isolate before the database insert.                                                                              |

Issue #54 adds runnable Slack and GitHub integration examples under
[`integrations/plugforge-examples`](../integrations/plugforge-examples). They
are not required for the five-flow claim from issue #52, but they close the
separate PRD gap for concrete external-service examples:

| Integration           | Runnable proof                                                                                                                                                                                                         | Real behavior exercised                                                                                                                                                                                                                                                                                      | Current status                                                                                                                                                                                                       |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Slack bridge          | `pnpm --filter @ship/plugforge-examples test`; live smoke uses `pnpm --filter @ship/plugforge-examples slack:install-url`, `slack:exchange-code`, and `slack:listen` with Slack/Ship secrets in environment variables. | Slack OAuth install URL, Slack `oauth.v2.access`, Ship `/api/v1/webhooks` creation through `ShipClient.webhooks.create()`, SDK `verifyWebhook()` signature verification, and Slack `chat.postMessage`.                                                                                                       | Complete as a runnable example; live message delivery requires a Slack app, bot token, channel id, Ship OAuth token with `webhooks:manage`, and a public callback URL.                                               |
| GitHub PR link bridge | `pnpm --filter @ship/plugforge-examples test`; live smoke uses `pnpm --filter @ship/plugforge-examples github:listen` behind a public callback URL configured on a GitHub App pull request webhook.                    | GitHub `X-Hub-Signature-256` verification, `pull_request` webhook parsing, `SHIP-ISSUE:<id>` marker extraction, public `ShipClient.issues.get()`/`update()` with an `updated_at` concurrency precondition, optional GitHub App installation token exchange, and optional PR comment through GitHub REST API. | Complete as a runnable example; live PR comment requires GitHub App id/private key/installation id, webhook secret, Ship OAuth token with `issues:read` and `issues:write`, and a PR containing a Ship issue marker. |

OAuth secrets, Slack bot tokens, GitHub webhook secrets/private keys, Ship bearer
tokens, and live callback URLs are intentionally kept out of committed artifacts.

## Required Live Evidence

The local issue worker cannot produce the full live evidence because it has no
deployment control, no reviewer OAuth token, and no database access to the live
environment. The default deployment pipeline and the opt-in full evidence job now
produce retained artifacts for these items:

| Requirement                           | Command or artifact                                                                                                                                                                                        | Required recorded result                                                                                                                                                                                                                                                                                                                                                                                                            |
| ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Target deployment identity            | `smoke:ovh` runs `SHIP_URL="$OVH_APP_URL" SHIP_EXPECTED_COMMIT="$CI_COMMIT_SHA" node scripts/plugforge-live-evidence.mjs --public-only`.                                                                   | `artifacts/plugforge-live-evidence.json` records `/health` commit equal to the submitted `CI_COMMIT_SHA`.                                                                                                                                                                                                                                                                                                                           |
| Public app health                     | `curl -fsS "$SHIP_URL/health"` plus the public evidence collector.                                                                                                                                         | HTTP success with timestamp, deployment URL, and deployed commit.                                                                                                                                                                                                                                                                                                                                                                   |
| Public OpenAPI fetch and validation   | `artifacts/plugforge-public-openapi.json` from `scripts/plugforge-live-evidence.mjs`.                                                                                                                      | OpenAPI `3.1.0`; paths `/openapi.json`, `/me`, `/documents`, and `/documents/{id}` present.                                                                                                                                                                                                                                                                                                                                         |
| Grader OAuth app                      | `pnpm plugforge:grader-app` with `GRADER_OAUTH_WORKSPACE_ID` and `GRADER_OAUTH_OUTPUT_PATH` set by the operator, then `smoke:plugforge_live_evidence` with redacted metadata variables.                    | Redacted client ID, read-only scopes, redirect URI, workspace ID, and proof the secret output file mode is `0600`; raw secret is never recorded.                                                                                                                                                                                                                                                                                    |
| OAuth Authorization Code + PKCE smoke | Browser authorization, consent, token exchange, and `smoke:plugforge_live_evidence` with `SHIP_GRADER_OAUTH_FLOW_EVIDENCE=authorization-code-pkce`.                                                        | `/api/v1/me` succeeds, `GET /api/v1/documents` succeeds, and `POST /api/v1/documents` returns 403 for missing `documents:write`.                                                                                                                                                                                                                                                                                                    |
| SDK smoke                             | `smoke:plugforge_live_evidence` builds `@ship/sdk` and runs `new ShipClient({ baseUrl: SHIP_URL, token }).me()` against the live token.                                                                    | SDK `me()` returns the same reviewer/user identity as `/api/v1/me`, with only redacted identity fields retained.                                                                                                                                                                                                                                                                                                                    |
| App behavior regression               | Opt-in `verify:playwright_regression` in GitLab CI with `VERIFY_PLAYWRIGHT_REGRESSION_ENABLED=true`, or `pnpm test:e2e` in an equivalent environment with package-manager access and PostgreSQL isolation. | Passing command output or artifact path for the full Playwright regression suite.                                                                                                                                                                                                                                                                                                                                                   |
| Latency evidence                      | `artifacts/plugforge-live-latency.json` from the public or full evidence collector, plus `pnpm audit:api` when the PRD performance job is enabled.                                                         | JSON artifact with request timing metrics, P95, and timestamp.                                                                                                                                                                                                                                                                                                                                                                      |
| Bundle size evidence                  | `artifacts/plugforge-live-bundle.json` from the public or full evidence collector, plus `pnpm audit:bundle` when the PRD performance job is enabled.                                                       | JSON artifact with fetched production JS/CSS asset sizes and gzip sizes.                                                                                                                                                                                                                                                                                                                                                            |
| Query count evidence                  | `SHIP_QUERY_COUNT_EVIDENCE_PATH` supplied to `smoke:plugforge_live_evidence`, normally `audit/artifacts/baseline/latest-database.json` from `pnpm audit:db`.                                               | JSON artifact is complete, measured for `CI_COMMIT_SHA`, contains query-count and N+1 values, and is recorded in `artifacts/plugforge-live-evidence.json`.                                                                                                                                                                                                                                                                          |
| Audit test evidence                   | `SHIP_AUDIT_TEST_EVIDENCE_PATH=audit/artifacts/baseline/latest-tests.json` from `pnpm audit:tests`.                                                                                                        | JSON artifact is complete, measured for `CI_COMMIT_SHA`, and includes total, failed, and flaky test counts.                                                                                                                                                                                                                                                                                                                         |
| TTFE CI gate                          | `verify:ttfe` in GitLab CI                                                                                                                                                                                 | Blocking merge-request job runs `pnpm drill ttfe` with Postgres+migrations, enforces `SHIP_TTFE_MAX_ELAPSED_MS=60000`, declares `retry: 0`, and publishes `artifacts/ttfe-drill.log` plus redacted `artifacts/ttfe-drill.json` for auth, subscription, delivery, verification, replay, total elapsed time, threshold status, flake policy, and stage timing diagnosis. Any failure or threshold breach fails the merge-request job. |
| TTFE local drill                      | `DATABASE_URL=postgresql://localhost:5432/ship_test SHIP_TTFE_EVIDENCE_PATH=artifacts/ttfe-drill.json pnpm drill ttfe`                                                                                     | Passing output with total elapsed time and timings for setup, device login, webhook subscription, `ship docs create --title hello`, webhook arrival, SDK signature verification, `ship webhooks tail`, replay, and optional JSON evidence. Override `SHIP_TTFE_MAX_ELAPSED_MS` only when intentionally testing a non-CI budget.                                                                                                     |
| TTFE public smoke                     | Writable deployment test app plus the public smoke commands in [`ttfe-public-smoke.md`](./plugforge/ttfe-public-smoke.md).                                                                                 | Terminal event arrival, portal or public replay success, and SDK verification of the signed event.                                                                                                                                                                                                                                                                                                                                  |

OAuth secrets, bearer tokens, CI tokens, and database credentials must not be
stored in this file, committed artifacts, MR text, or issue comments.

## Issue #58 Live Evidence Contract

Recorded at: `2026-06-04T15:07:16Z`

Commit under automated review: `cfef6e1`

| Evidence item                                     | Artifact or command                                                                                                                        | Current repository status                                                                                                                                                                                                                                                               |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Public deployment identity and OpenAPI            | `smoke:ovh` artifact `artifacts/plugforge-live-evidence.json`; `artifacts/plugforge-public-openapi.json`                                   | Implemented and retained for each OVH deployment smoke.                                                                                                                                                                                                                                 |
| Public latency and bundle smoke                   | `artifacts/plugforge-live-latency.json`; `artifacts/plugforge-live-bundle.json`                                                            | Implemented and retained for each OVH deployment smoke.                                                                                                                                                                                                                                 |
| Grader OAuth app redacted metadata                | `smoke:plugforge_live_evidence` with `SHIP_GRADER_OAUTH_CLIENT_ID`, `SHIP_GRADER_OAUTH_REDIRECT_URI`, and `SHIP_GRADER_OAUTH_WORKSPACE_ID` | Implemented as a fail-closed CI input contract; raw `client_secret` summaries are rejected.                                                                                                                                                                                             |
| OAuth PKCE and SDK smoke                          | `smoke:plugforge_live_evidence` with `SHIP_GRADER_OAUTH_ACCESS_TOKEN` and `SHIP_GRADER_OAUTH_FLOW_EVIDENCE=authorization-code-pkce`        | Implemented as a live smoke that calls `/api/v1/me`, `GET /api/v1/documents`, denied `POST /api/v1/documents`, and SDK `me()`.                                                                                                                                                          |
| Query count, audit-test, and TTFE public evidence | `SHIP_QUERY_COUNT_EVIDENCE_PATH`, `SHIP_AUDIT_TEST_EVIDENCE_PATH`, and `SHIP_TTFE_PUBLIC_EVIDENCE_PATH`                                    | Implemented as required current-commit artifact validation when the full live evidence job is enabled. The GitLab job downloads `verify:prd_performance` and `verify:ttfe` artifacts and fails when those producer artifacts are missing, incomplete, stale, or for a different commit. |

## Agent-As-Citizen Evidence

### FleetGraph OAuth Model

FleetGraph uses a first-party OAuth app named `FleetGraph Agent` with a workspace-stable client id shaped as `ship_oac_fleetgraph_agent_<workspace_id_without_dashes>`.

The agent uses a first-party user-attributed token mint, not client credentials. FleetGraph action execution is always triggered by an authenticated Ship user approving a pending proposal, so the API token minted for the SDK call is bound to that approving user and expires after five minutes. FleetGraph proactive reads can run without a direct actor; those tokens are attributed to a workspace member while public audit rows still identify the stable FleetGraph OAuth app client id. This remains a defended internal issuance exception: request handling, scopes, rate limits, SDK calls, and public audit use the same public API path as external clients, but token creation is server-side first-party minting rather than `/oauth/token`.

Security/failure-mode proof for the exception: minted FleetGraph tokens do not receive refresh tokens, bearer auth rejects revoked access tokens and tokens for a revoked FleetGraph OAuth app, and bearer auth rejects tokens when the attributed user loses workspace membership. Workspace deletion removes the first-party OAuth app and token rows through workspace foreign keys. Owner deletion removes the first-party OAuth app row; existing minted tokens then fail bearer auth because they can no longer join to an active OAuth app. Public audit rows preserve nullable historical references and the stable client id.

### Public API Coverage

Current agent/MCP inventory for this proof:

- FleetGraph contextual chat and proactive analysis can read workspace, document, issue, project, sprint, and role context through `GET /api/v1/agent/fleetgraph/context` and `GET /api/v1/agent/fleetgraph/proactive-candidates` via `ShipClient.agent` when `FLEETGRAPH_PUBLIC_API_READS_ENABLED=true`.
- FleetGraph proposes `assign_issue` actions but does not mutate Ship data until a human approves.
- Approved `assign_issue` actions are covered by `POST /api/v1/issues/:id/assign` and `ShipClient.issues.assign`.
- Public audit rows for the SDK read/action paths include the FleetGraph app `client_id`, attributed `user_id`, route (`GET /api/v1/agent/fleetgraph/context`, `GET /api/v1/agent/fleetgraph/proactive-candidates`, or `POST /api/v1/issues/:id/assign`), and required scope (`documents:read`, `issues:read`, or `issues:write`).

### Feature-Flag Matrix Proof

CI enforcement: `.gitlab-ci.yml` adds the blocking `verify:fleetgraph_agent_flag_matrix` job for merge-request and default-branch pipelines. The job runs with `parallel:matrix` over `FLEETGRAPH_PUBLIC_API_ACTIONS_ENABLED=true` and `FLEETGRAPH_PUBLIC_API_ACTIONS_ENABLED=false`, starts Postgres, runs migrations, and keeps `artifacts/fleetgraph-agent-flag-<value>.log` for 30 days. The service test asserts the configured flag dispatches approval through the SDK/public API path when true and the legacy direct-service path when false. The true matrix entry also runs `src/routes/v1/fleetgraph-public-api-actions.test.ts` to prove OAuth, SDK, `/api/v1`, and public audit rows for the action route.

Local proof commands after migrating a test database:

```bash
FLEETGRAPH_PUBLIC_API_ACTIONS_ENABLED=false \
  pnpm --filter @ship/api exec vitest run src/services/fleetgraph-actions.test.ts src/services/fleetgraph-public-api-read-path.test.ts

FLEETGRAPH_PUBLIC_API_ACTIONS_ENABLED=true \
  pnpm --filter @ship/api exec vitest run src/services/fleetgraph-actions.test.ts src/services/fleetgraph-public-api-read-path.test.ts src/routes/v1/fleetgraph-public-api-actions.test.ts
```

The flag is removable only after the legacy direct-service action fallback is deleted and the FleetGraph action suite no longer has a rollback path to prove.

Final-scope gaps: sprint write operations are not implemented here because the current executable FleetGraph action surface only requires issue assignment. Undocumented internal fallbacks remain unacceptable for agent mutations when `FLEETGRAPH_PUBLIC_API_ACTIONS_ENABLED=true`; read fallbacks remain available only behind `FLEETGRAPH_PUBLIC_API_READS_ENABLED=false` for rollout safety.
