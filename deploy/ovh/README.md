# OVH Container Deployment

This deployment runs the Ship app containers on the OVH host. It does not own
the public reverse proxy. The host-level proxy should be managed outside this
compose stack so the same OVH box can route multiple unrelated apps.

Required files on the host:

- `deploy/ovh/postgres.env`
- `deploy/ovh/audit-postgres.env`
- `deploy/ovh/api.env`
- `deploy/ovh/audit.env`

Create them from the `*.env.example` files and keep the real files out of git.
The public origins for Ship and the audit viewer live in `api.env` and
`audit.env`; the compose file should not hard-code those domains.

The app services publish loopback-only ports for the host proxy:

| Service | Default host port | Environment override |
| --- | ---: | --- |
| Ship web | `127.0.0.1:8080` | `SHIP_OVH_WEB_PORT` |
| Ship API | `127.0.0.1:8081` | `SHIP_OVH_API_PORT` |
| Audit API | `127.0.0.1:4178` | `SHIP_OVH_AUDIT_API_PORT` |
| Audit viewer | `127.0.0.1:8082` | `SHIP_OVH_AUDIT_VIEWER_PORT` |

`SHIP_OVH_BIND_ADDRESS` defaults to `127.0.0.1`. Keep the loopback default for
the shared OVH host unless there is a specific network-level reason to expose
these ports elsewhere.

Start or update the stack:

```sh
export SHIP_BUILD_SHA="$(git rev-parse HEAD)"
export SHIP_BUILD_TIME="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
docker compose -f deploy/ovh/docker-compose.yml up -d --build --remove-orphans
```

Configure the public reverse proxy separately. For Caddy, merge
`deploy/ovh/host-caddy.example` into the host's global Caddyfile and adapt the
domains/ports if you changed the defaults. Do not run a Ship-specific Caddy
container for this deployment. The `--remove-orphans` flag removes the previous
compose-managed Caddy container on hosts that already ran the old stack.

From a workstation with SSH access to the OVH host, deploy the current tree with:

```sh
bash scripts/deploy-ovh.sh
```

The helper syncs the repo to `/opt/shipshape/src`, preserves `deploy/ovh/*.env`,
rebuilds the app stack, checks loopback service health, then checks the public
URLs through the host-level reverse proxy.

GitLab CI deploys the same stack when `OVH_CD_ENABLED=true` on the default branch. Required project variables:

```text
OVH_CD_ENABLED=true
OVH_SSH_HOST=100.78.38.82
OVH_SSH_USER=ubuntu
OVH_SSH_PORT=22
OVH_REMOTE_DIR=/opt/shipshape/src
OVH_APP_URL=https://ship.demos.kevinferretti.com
OVH_AUDIT_URL=https://audit.demos.kevinferretti.com
SHIP_OVH_WEB_PORT=8080
SHIP_OVH_API_PORT=8081
SHIP_OVH_AUDIT_API_PORT=4178
SHIP_OVH_AUDIT_VIEWER_PORT=8082
OVH_SSH_PRIVATE_KEY_B64=<base64-encoded CI deploy private key>
OVH_SSH_KNOWN_HOSTS=<ssh-keyscan output for OVH_SSH_HOST>
```

The legacy AWS lite deploy jobs are intentionally gated behind `AWS_LITE_CD_ENABLED`; OVH deploys should not use the old ECR, SSM, S3, or CloudFront variables.

Health checks:

```sh
curl -fsS http://127.0.0.1:8081/health
curl -fsS http://127.0.0.1:8080/health
curl -fsS http://127.0.0.1:4178/health
curl -fsS http://127.0.0.1:8082/health
curl -fsS https://ship.demos.kevinferretti.com/health
curl -fsS https://audit.demos.kevinferretti.com/audit-api/health
```

FleetGraph deployment evidence:

```sh
export SHIP_API_TOKEN="<Ship API token for the deployed workspace>"
pnpm --filter @ship/api fleetgraph:deployment-evidence -- --url https://ship.demos.kevinferretti.com --expected-commit "$(git rev-parse HEAD)" --run-fleetgraph
```

The evidence script writes a JSON artifact under `artifacts/` by default. It verifies that the public app and `/health` are reachable, optionally triggers a real FleetGraph run, confirms `/api/fleetgraph/status` is accessible with the token, checks OpenAI and LangSmith configuration, verifies scheduler polling is effective, and requires FleetGraph trace URLs. The token is never written to the artifact.

The compose file intentionally uses local Postgres and local file storage. AWS SSM loading is disabled with `LOAD_SECRETS_FROM_SSM=false`, Postgres TLS is disabled with `PGSSLMODE=disable`, and app uploads are written to the `ship_uploads` Docker volume.
