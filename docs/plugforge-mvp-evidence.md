# Plugforge MVP Hard-Gate Evidence

This ledger records evidence for merge request !70. The automated review loop
started from commit `9e90a1a6f7ead64cf868dfab9935c18de489959e`; later commits
on the same MR branch should keep this ledger current.

Hard-gate status: not passed in this CI sandbox. The repository evidence below
proves the static contract and local code paths that can be checked without
network or deployment credentials. A deployment operator must append or attach
the live-deployment evidence before treating the MVP hard gate as complete.

## CI Review Loop Evidence

Recorded at: `2026-06-02T05:16:11Z`

| Requirement | Evidence | Result |
| --- | --- | --- |
| Static public OpenAPI copy | `docs/openapi.json` committed for the public `/api/v1` contract. | Recorded |
| Public OpenAPI generator | `api/src/scripts/generate-public-openapi.ts` generates the static copy. | Recorded |
| Read-only grader app preparation | `api/src/scripts/prepare-grader-oauth-app.ts` creates or rotates `Plugforge Grader Read-Only` and rejects write/manage scopes. | Recorded |
| Safe credential handoff | Grader credential output requires `GRADER_OAUTH_OUTPUT_PATH`; stdout contains only non-secret metadata, and the secret file is forced to mode `0600`. | Recorded |
| Existing audit harness artifact locations | Baseline and category artifacts are under `audit/artifacts/`; FleetGraph deployment artifacts are under `api/artifacts/`. | Recorded |

## CI Review Loop Verification

These commands were run in the review sandbox on `2026-06-02`.

| Command | Result |
| --- | --- |
| `shared/node_modules/.bin/tsc -p shared/tsconfig.json` | Passed |
| `sdk/node_modules/.bin/tsc -p sdk/tsconfig.json` | Passed |
| `api/node_modules/.bin/tsc -p api/tsconfig.json` | Failed before checking this change because TypeScript could not resolve existing workspace imports for `@ship/shared` from multiple API files. |
| `node api/dist/scripts/generate-public-openapi.js` | Passed; regenerated `docs/openapi.json`. |
| `node -e "...validate docs/openapi.json..."` | Passed; OpenAPI `3.1.0` and required paths `/openapi.json`, `/me`, `/documents`, `/documents/{id}` were present. |
| `GRADER_OAUTH_REDIRECT_URI=https://grader.example.com/oauth/callback node api/dist/scripts/prepare-grader-oauth-app.js` | Failed closed with `Set GRADER_OAUTH_OUTPUT_PATH...`; no secret was printed. |
| `api/node_modules/.bin/vitest run api/src/routes/v1/public-openapi.test.ts api/src/routes/v1/sdk-spec-parity.test.ts` | Passed; 2 files and 8 tests. |
| `git diff --check` | Passed |

## Required Live Evidence

The following evidence cannot be produced by this CI worker because it has no
deployment control, no reviewer OAuth secret, and no database access to the live
environment. These items must be recorded in the MR or attached artifacts by the
deployment operator:

| Requirement | Command or artifact | Required recorded result |
| --- | --- | --- |
| Target deployment identity | `git rev-parse HEAD`, deployment release metadata, or FleetGraph deployment evidence JSON. | Deployed SHA equals `9e90a1a6f7ead64cf868dfab9935c18de489959e` or the reviewed successor commit. |
| Public app health | `curl -fsS "$SHIP_URL/health"` | HTTP success with timestamp and deployment URL. |
| Public OpenAPI fetch and validation | `curl -fsS "$SHIP_URL/api/v1/openapi.json" -o artifacts/plugforge-public-openapi.json` plus the validator from the runbook. | OpenAPI `3.1.0`; paths `/openapi.json`, `/me`, `/documents`, and `/documents/{id}` present. |
| Grader OAuth app | `pnpm plugforge:grader-app` with `GRADER_OAUTH_OUTPUT_PATH` set to an operator-controlled secret file. | Redacted stdout summary, client ID, read-only scopes, redirect URI, and proof the secret file mode is `0600`. |
| OAuth Authorization Code + PKCE smoke | Browser authorization, consent, token exchange, and bearer calls. | `/api/v1/me` succeeds, `GET /api/v1/documents` succeeds, and `POST /api/v1/documents` returns 403 for missing `documents:write`. |
| SDK smoke | `new ShipClient({ baseUrl: SHIP_URL, token }).me()` against the live token. | SDK `me()` returns the same reviewer/user identity as `/api/v1/me`. |
| App behavior regression | `pnpm --filter @ship/api test` and relevant web/e2e smoke selected by the operator. | Passing command output or artifact path. |
| Latency evidence | `pnpm audit:api` and any deployment latency smoke. | JSON artifact with request timing metrics and timestamp. |
| Bundle size evidence | `pnpm audit:bundle` | JSON artifact with bundle sizes and timestamp. |
| Query count evidence | `pnpm audit:db` | JSON artifact with query-count findings and timestamp. |
| Audit test evidence | `pnpm audit:tests` | JSON artifact with test-run summary and timestamp. |

OAuth secrets, bearer tokens, CI tokens, and database credentials must not be
stored in this file, committed artifacts, MR text, or issue comments.
