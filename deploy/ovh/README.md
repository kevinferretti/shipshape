# OVH Container Deployment

This deployment runs the Ship app containers on the OVH host. It does not own
the public reverse proxy. A separate shared `edge-proxy` Docker stack should own
ports 80/443 so the same OVH box can route multiple unrelated apps.

Required files on the host:

- `deploy/ovh/postgres.env`
- `deploy/ovh/audit-postgres.env`
- `deploy/ovh/api.env`
- `deploy/ovh/audit.env`

Create them from the `*.env.example` files and keep the real files out of git.
The public origins for Ship and the audit viewer live in `api.env` and
`audit.env`; the compose file should not hard-code those domains.

`deploy/ovh/api.env` must include `WEBHOOK_SIGNING_SECRET_ENCRYPTION_KEY` in
production. Webhook subscription creation returns the raw signing secret exactly
once and stores only encrypted signing material afterward, so a missing key makes
`POST /api/v1/webhooks` fail. Generate a 32-byte key with:

```sh
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
```

The public-facing app services attach to the external Docker network
`edge-proxy` with stable aliases:

| Service      | Edge proxy alias         |
| ------------ | ------------------------ |
| Ship web     | `shipshape-web`          |
| Ship API     | `shipshape-api`          |
| Audit API    | `shipshape-audit-api`    |
| Audit viewer | `shipshape-audit-viewer` |

Start or update the stack:

```sh
export SHIP_BUILD_SHA="$(git rev-parse HEAD)"
export SHIP_BUILD_TIME="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
docker network create edge-proxy || true
docker compose -f deploy/ovh/docker-compose.yml up -d --build --remove-orphans
```

Configure the public reverse proxy separately. For Caddy, merge
`deploy/ovh/host-caddy.example` into the shared edge-proxy Caddyfile. Do not run
a Ship-specific Caddy container for this deployment. The `--remove-orphans` flag
removes the previous compose-managed Caddy container on hosts that already ran
the old stack.

From a workstation with SSH access to the OVH host, deploy the current tree with:

```sh
bash scripts/deploy-ovh.sh
```

The helper syncs the repo to `/opt/shipshape/src`, preserves `deploy/ovh/*.env`,
rebuilds the app stack, checks container service health, then checks the public
URLs through the shared edge proxy.

GitLab CI deploys the same stack on the default branch by default. Set
`OVH_CD_ENABLED=false` as a project or pipeline variable to pause OVH CD.
Required project variables:

```text
OVH_SSH_HOST=100.78.38.82
OVH_SSH_USER=codex
OVH_SSH_PORT=22
OVH_REMOTE_DIR=/opt/shipshape/src
OVH_APP_URL=https://ship.demos.kevinferretti.com
OVH_AUDIT_URL=https://audit.demos.kevinferretti.com
OVH_SSH_PRIVATE_KEY_B64=<base64-encoded CI deploy private key>
OVH_SSH_KNOWN_HOSTS=<ssh-keyscan output for OVH_SSH_HOST>
```

The legacy AWS lite deploy jobs are intentionally gated behind `AWS_LITE_CD_ENABLED`; OVH deploys should not use the old ECR, SSM, S3, or CloudFront variables.

Health checks:

```sh
docker compose -f deploy/ovh/docker-compose.yml exec -T api node -e "fetch('http://127.0.0.1/health').then((r)=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
docker compose -f deploy/ovh/docker-compose.yml exec -T audit-api node -e "fetch('http://127.0.0.1:4178/health').then((r)=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
curl -fsS https://ship.demos.kevinferretti.com/health
curl -fsS https://ship.demos.kevinferretti.com/api/v1/openapi.json
curl -fsS https://ship.demos.kevinferretti.com/oauth/device/verify
curl -fsS https://audit.demos.kevinferretti.com/audit-api/health
```

Webhook subscription smoke:

```sh
export SHIP_URL=https://ship.demos.kevinferretti.com
export SHIP_WEBHOOK_SMOKE_ACCESS_TOKEN="<OAuth access token with webhooks:manage>"
pnpm plugforge:webhook-smoke
```

The smoke creates a temporary `document.created` webhook subscription against a
public HTTPS target, verifies that the raw signing secret was returned, deletes
the subscription, and writes `artifacts/plugforge-webhook-subscription-smoke.json`
without recording bearer tokens or webhook signing secrets. Set
`SHIP_WEBHOOK_SMOKE_REQUIRED=true` in GitLab CI when the masked
`SHIP_WEBHOOK_SMOKE_ACCESS_TOKEN` variable is available and the OVH smoke job
should fail closed if the token is missing.

Plugforge grader OAuth app:

```sh
export GRADER_OAUTH_REDIRECT_URI=https://grader.example.com/oauth/callback
export GRADER_OAUTH_WORKSPACE_ID="<deployment workspace UUID>"
export GRADER_OAUTH_OWNER_EMAIL=dev@ship.local
export GRADER_OAUTH_OUTPUT_PATH=/tmp/ship-grader-oauth.json
pnpm plugforge:grader-app
stat -c '%a %n' "$GRADER_OAUTH_OUTPUT_PATH"
```

The command creates or rotates the read-only `Plugforge Grader Read-Only` OAuth
app and writes the one-time client secret to the required operator-controlled
output path. Stdout contains only non-secret metadata, and the credential file is
forced to mode `0600`. Use the safe handoff process in
`docs/plugforge-mvp-review.md`; do not copy the secret into logs, commits,
issues, or MR text.

Use the workspace UUID for deployment preparation. Name-based selection is only
for controlled single-workspace environments and fails if duplicate workspace
names exist.

FleetGraph deployment evidence:

```sh
export SHIP_API_TOKEN="<Ship API token for the deployed workspace>"
pnpm --filter @ship/api fleetgraph:deployment-evidence -- --url https://ship.demos.kevinferretti.com --expected-commit "$(git rev-parse HEAD)" --run-fleetgraph
```

The evidence script writes a JSON artifact under `artifacts/` by default. It verifies that the public app and `/health` are reachable, optionally triggers a real FleetGraph run, confirms `/api/fleetgraph/status` is accessible with the token, checks OpenAI and LangSmith configuration, verifies scheduler polling is effective, and requires FleetGraph trace URLs. The token is never written to the artifact.

The compose file intentionally uses local Postgres and local file storage. AWS SSM loading is disabled with `LOAD_SECRETS_FROM_SSM=false`, Postgres TLS is disabled with `PGSSLMODE=disable`, and app uploads are written to the `ship_uploads` Docker volume.
