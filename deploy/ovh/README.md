# OVH Container Deployment

This deployment runs Ship, the audit API, and the audit viewer on the OVH host behind Caddy.

Required files on the host:

- `deploy/ovh/postgres.env`
- `deploy/ovh/audit-postgres.env`
- `deploy/ovh/api.env`
- `deploy/ovh/audit.env`

Create them from the `*.env.example` files and keep the real files out of git.

Start or update the stack:

```sh
docker compose -f deploy/ovh/docker-compose.yml up -d --build
```

Health checks:

```sh
curl -fsS https://ship.demos.kevinferretti.com/health
curl -fsS https://audit.demos.kevinferretti.com/audit-api/health
```

The compose file intentionally uses local Postgres and local file storage. AWS SSM loading is disabled with `LOAD_SECRETS_FROM_SSM=false`, Postgres TLS is disabled with `PGSSLMODE=disable`, and app uploads are written to the `ship_uploads` Docker volume.
