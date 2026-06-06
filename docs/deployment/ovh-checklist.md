# Ship - OVH Deployment Checklist

Quick reference for deploying Ship to the OVH Docker host.

## Initial Setup

- [ ] SSH to the OVH host that serves `https://ship.demos.kevinferretti.com`.
- [ ] Check out or update this repository on the host.
- [ ] Create real env files from `deploy/ovh/*.env.example` and keep them out of git:
  - `deploy/ovh/postgres.env`
  - `deploy/ovh/audit-postgres.env`
  - `deploy/ovh/api.env`
  - `deploy/ovh/audit.env`
- [ ] In `deploy/ovh/api.env`, set `DATABASE_URL`, `SESSION_SECRET`, `OPENAI_API_KEY`, LangSmith config, and FleetGraph scheduler settings.
- [ ] Confirm `LOAD_SECRETS_FROM_SSM=false`, `PGSSLMODE=disable`, and `FILE_STORAGE_BACKEND=local` for the OVH stack.

## Deploy

Run from the repo root on the OVH host:

```bash
export SHIP_BUILD_SHA="$(git rev-parse HEAD)"
export SHIP_BUILD_TIME="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
docker network create edge-proxy || true
docker compose -f deploy/ovh/docker-compose.yml up -d --build --remove-orphans
```

Or deploy from a workstation with SSH access:

```bash
bash scripts/deploy-ovh.sh
```

The API container runs migrations before starting `dist/index.js`.

## Verification

After deployment, verify:

- [ ] API health check: `curl -fsS https://ship.demos.kevinferretti.com/health`
- [ ] Health response includes the expected `build.commit` when `SHIP_BUILD_SHA` was set.
- [ ] Frontend loads: open `https://ship.demos.kevinferretti.com`.
- [ ] WebSocket paths proxy through Caddy: create or open a document and confirm collaboration/events still connect.
- [ ] Database is connected: check `docker compose -f deploy/ovh/docker-compose.yml logs --tail=200 api`.
- [ ] The shared edge proxy is routing `/api/*`, `/collaboration*`, `/events*`, and `/health` to `shipshape-api`.

## FleetGraph Verification

After deploying FleetGraph changes, verify:

- [ ] Database migrations include `041_fleetgraph_action_proposals.sql`.
- [ ] `deploy/ovh/api.env` has `OPENAI_API_KEY`, LangSmith config, `FLEETGRAPH_SCHEDULER_ENABLED=true`, `FLEETGRAPH_POLL_INTERVAL_MS`, and `FLEETGRAPH_SCHEDULER_CONCURRENCY`.
- [ ] `/api/fleetgraph/status` returns recent runs with `trace_url` when called with a Ship API token.
- [ ] Workspace Settings shows polling, scheduler concurrency, and trace sharing status.
- [ ] FleetGraph chat opens inside an issue, weekly plan, retro, project, and program document.
- [ ] A pending FleetGraph assignment proposal can be approved or rejected from the action-item modal.
- [ ] A qualifying unowned urgent issue surfaces within 5 minutes.
- [ ] A qualifying stale assigned issue surfaces within 5 minutes.
- [ ] Public evidence is captured:

```bash
export SHIP_API_TOKEN="<Ship API token for the deployed workspace>"
pnpm --filter @ship/api fleetgraph:deployment-evidence -- --url https://ship.demos.kevinferretti.com --expected-commit "$(git rev-parse HEAD)" --run-fleetgraph
```

## Common Tasks

### View Logs

```bash
docker compose -f deploy/ovh/docker-compose.yml logs --tail=200 api
docker compose -f deploy/ovh/docker-compose.yml logs -f api
```

### Check Status

```bash
docker compose -f deploy/ovh/docker-compose.yml ps
docker compose -f deploy/ovh/docker-compose.yml exec api node -e "fetch('http://127.0.0.1/health').then(async r => console.log(r.status, await r.text()))"
```

### Update Environment Variables

```bash
vim deploy/ovh/api.env
docker compose -f deploy/ovh/docker-compose.yml up -d --build api
```

### Apply Database Migration

Normally the API container runs migrations on startup. To run them manually:

```bash
docker compose -f deploy/ovh/docker-compose.yml exec api node dist/db/migrate.js
```

### Database Backup

```bash
docker compose -f deploy/ovh/docker-compose.yml exec postgres pg_dump -U ship ship > ship-backup-$(date -u +%Y%m%dT%H%M%SZ).sql
```

## Rollback

```bash
git checkout <previous-good-sha>
export SHIP_BUILD_SHA="$(git rev-parse HEAD)"
export SHIP_BUILD_TIME="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
docker network create edge-proxy || true
docker compose -f deploy/ovh/docker-compose.yml up -d --build --remove-orphans
```

If a migration is not backwards-compatible, restore the Postgres volume from a reviewed backup before restarting the stack.

## Monitoring

- Edge proxy access/errors: check the separate `edge-proxy` stack logs.
- API logs: `docker compose -f deploy/ovh/docker-compose.yml logs -f api`
- Database health: `docker compose -f deploy/ovh/docker-compose.yml exec postgres pg_isready -U ship -d ship`
- Disk usage: `docker system df` and `docker volume ls`

## Emergency Notes

1. API not responding: check `api` health and recent logs.
2. Frontend not loading: check `web` container and Caddy routing.
3. WebSocket failing: check Caddy routes for `/collaboration*` and `/events*`.
4. FleetGraph silent: check `OPENAI_API_KEY`, LangSmith config, scheduler settings, and `/api/fleetgraph/status`.
