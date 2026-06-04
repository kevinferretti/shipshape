# Plugforge MVP Review Runbook

This runbook packages the MVP hard gate for a reviewer using a real deployment.
It covers the public OpenAPI document, the read-only grader OAuth app, smoke
tests, and regression evidence. The current evidence ledger is
[docs/plugforge-mvp-evidence.md](./plugforge-mvp-evidence.md). Do not commit
OAuth client secrets or access tokens; hand them off through an approved secret
channel only.

## Public Deployment

Expected public origins:

- Ship app: `https://ship.demos.kevinferretti.com`
- Public OpenAPI: `https://ship.demos.kevinferretti.com/api/v1/openapi.json`
- Audit viewer: `https://audit.demos.kevinferretti.com/audit/`

The public API must support:

- Admin OAuth app registration at `/api/developer/oauth-apps`
- Authorization Code + PKCE at `/oauth/authorize` and `/oauth/token`
- OAuth-only public routes under `/api/v1/*`
- `GET /api/v1/me`
- `GET /api/v1/documents`
- `GET /api/v1/documents/{id}`
- `POST /api/v1/documents`
- SDK `new ShipClient({ baseUrl, token }).me()`

## Static OpenAPI Copy

The committed static public OpenAPI contract is [docs/openapi.json](./openapi.json).
Regenerate it from route metadata after any public route or schema change:

```sh
pnpm plugforge:openapi
```

When `pnpm` is unavailable because Corepack cannot reach the registry, build the
local packages and run the compiled generator:

```sh
shared/node_modules/.bin/tsc -p shared/tsconfig.json
sdk/node_modules/.bin/tsc -p sdk/tsconfig.json
api/node_modules/.bin/tsc -p api/tsconfig.json
node api/dist/scripts/generate-public-openapi.js
```

Validate a deployment serves the public copy:

```sh
export SHIP_URL=https://ship.demos.kevinferretti.com
curl -fsS "$SHIP_URL/api/v1/openapi.json" -o /tmp/ship-public-openapi.json
node -e "const fs=require('fs'); const d=JSON.parse(fs.readFileSync('/tmp/ship-public-openapi.json','utf8')); if (d.openapi !== '3.1.0') throw new Error('expected OpenAPI 3.1.0'); for (const p of ['/openapi.json','/me','/documents','/documents/{id}']) if (!d.paths[p]) throw new Error('missing '+p);"
```

The deployment smoke job also writes a retained public evidence bundle:

```sh
SHIP_URL=https://ship.demos.kevinferretti.com \
SHIP_EXPECTED_COMMIT="$(git rev-parse HEAD)" \
pnpm plugforge:live-evidence -- --public-only
```

Artifacts:

- `artifacts/plugforge-live-evidence.json`
- `artifacts/plugforge-public-openapi.json`
- `artifacts/plugforge-live-latency.json`
- `artifacts/plugforge-live-bundle.json`

## Grader OAuth App

The reviewer app is read-only. Its default scope is:

```text
documents:read
```

The reviewer redirect URI must be supplied by the reviewer or by the grading
tool. Use the exact HTTPS callback URL they provide. For local-only verifier
tools in development or test environments, localhost HTTP redirect URIs are
accepted by the app registration validator.

Prepare or rotate the deployment grader app from an operator shell with database
access:

```sh
export GRADER_OAUTH_REDIRECT_URI=https://grader.example.com/oauth/callback
export GRADER_OAUTH_WORKSPACE_ID="<deployment workspace UUID>"
export GRADER_OAUTH_OWNER_EMAIL=dev@ship.local
export GRADER_OAUTH_OUTPUT_PATH=/tmp/ship-grader-oauth.json
pnpm plugforge:grader-app
stat -c '%a %n' "$GRADER_OAUTH_OUTPUT_PATH"
```

The command creates `Plugforge Grader Read-Only` if missing, or rotates its
secret if it already exists. `GRADER_OAUTH_OUTPUT_PATH` is required because the
output JSON contains the only display of the raw client secret. The command
prints only non-secret metadata to stdout and forces the credential file to mode
`0600`.

Use `GRADER_OAUTH_WORKSPACE_ID` for deployment preparation. The fallback
`GRADER_OAUTH_WORKSPACE_NAME` exists only for controlled single-workspace
environments; the script fails closed if more than one workspace has that name.

Send the following fields to the reviewer through the approved secret channel:

- `client_id`
- `client_secret`
- `redirect_uris`
- `requested_scopes`
- `SHIP_URL`

Never paste the secret into an MR, issue, commit, or audit artifact.

## OAuth And SDK Smoke

The deployed OAuth smoke must use the reviewer app credentials from the safe
handoff. A browser flow is required because the consent screen and third-party
redirect behavior are part of the hard gate.

Minimum manual smoke:

1. Open `/oauth/authorize` with `response_type=code`, the grader `client_id`,
   the registered `redirect_uri`, scope `documents:read`, a random state, and an
   S256 PKCE challenge.
2. Log in to Ship if redirected to `/login`.
3. Approve the consent screen.
4. Exchange the returned authorization code at `/oauth/token` with the grader
   `client_id`, `client_secret`, original `redirect_uri`, and PKCE verifier.
5. Call `GET /api/v1/me` with the returned bearer token.
6. Call SDK `me()` against the same deployment and token.
7. Call `GET /api/v1/documents` and confirm it succeeds with
   `documents:read`.
8. Call `POST /api/v1/documents` and confirm it returns 403 with missing
   `documents:write`; this proves the grader app is read-only.

After the browser flow has produced a reviewer token through the approved secret
channel, run the full evidence collector. It records only redacted identities and
must never receive raw credential JSON:

```sh
pnpm build:sdk
SHIP_URL=https://ship.demos.kevinferretti.com \
SHIP_EXPECTED_COMMIT="$(git rev-parse HEAD)" \
SHIP_GRADER_OAUTH_FLOW_EVIDENCE=authorization-code-pkce \
SHIP_GRADER_OAUTH_ACCESS_TOKEN="<token from approved secret channel>" \
SHIP_GRADER_OAUTH_CLIENT_ID="<grader client id>" \
SHIP_GRADER_OAUTH_REDIRECT_URI="https://grader.example.com/oauth/callback" \
SHIP_GRADER_OAUTH_WORKSPACE_ID="<deployment workspace UUID>" \
SHIP_QUERY_COUNT_EVIDENCE_PATH="audit/artifacts/baseline/latest-database.json" \
SHIP_AUDIT_TEST_EVIDENCE_PATH="audit/artifacts/baseline/latest-tests.json" \
SHIP_TTFE_PUBLIC_EVIDENCE_PATH="artifacts/ttfe-drill.json" \
pnpm plugforge:live-evidence -- \
  --require-auth \
  --require-grader-metadata \
  --require-regression-artifacts
```

The same full command is available in GitLab as `smoke:plugforge_live_evidence`
when `PLUGFORGE_LIVE_EVIDENCE_ENABLED=true`. Required CI variables are the
grader OAuth token, client id, redirect URI, and workspace id. The job downloads
`verify:prd_performance` and `verify:ttfe` artifacts, then validates that
query-count, audit-test, and TTFE evidence is complete and measured for
`CI_COMMIT_SHA`.

## Regression Evidence

Record hard-gate evidence with the existing baseline and audit harness commands:

```sh
pnpm --filter @ship/api test
pnpm build:shared
pnpm --filter @ship/api build
pnpm --filter @ship/web build
pnpm audit:seed
pnpm audit:api
pnpm audit:bundle
pnpm audit:db
pnpm audit:tests
```

Deployment evidence:

```sh
export SHIP_URL=https://ship.demos.kevinferretti.com
curl -fsS "$SHIP_URL/health"
curl -fsS "$SHIP_URL/api/v1/openapi.json"
```

For OVH deployments, also run the FleetGraph deployment evidence command in
[deploy/ovh/README.md](../deploy/ovh/README.md). Store generated JSON artifacts
under `artifacts/`, attach them to the MR, or append their redacted paths and
summary results to [docs/plugforge-mvp-evidence.md](./plugforge-mvp-evidence.md).
Tokens and OAuth secrets must not be written to those artifacts.

No proof-loop or final/core-PRD work should be used to mark this hard gate as
passing. If a hard-gate command fails, record the failure and fix the deployed
path before presenting evidence.

The MR must not be treated as satisfying the Plugforge MVP hard gate until
[docs/plugforge-mvp-evidence.md](./plugforge-mvp-evidence.md) contains passing
live-deployment entries for public OpenAPI fetch, grader OAuth app preparation,
OAuth Authorization Code + PKCE smoke, SDK `me()`, latency, bundle size, query
count, and audit test evidence.
