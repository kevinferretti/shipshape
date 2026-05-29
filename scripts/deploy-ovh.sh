#!/usr/bin/env bash
set -euo pipefail

HOST="${OVH_HOST:-ai-workflow-ovh}"
REMOTE_DIR="${OVH_REMOTE_DIR:-/opt/shipshape/src}"
LOCAL_COMMIT="${SHIP_BUILD_SHA:-$(git rev-parse HEAD)}"
BUILD_TIME="${SHIP_BUILD_TIME:-$(date -u +%Y-%m-%dT%H:%M:%SZ)}"
APP_URL="${OVH_APP_URL:-https://ship.demos.kevinferretti.com}"
AUDIT_URL="${OVH_AUDIT_URL:-https://audit.demos.kevinferretti.com}"
APP_URL="${APP_URL%/}"
AUDIT_URL="${AUDIT_URL%/}"
OVH_BIND_ADDRESS="${SHIP_OVH_BIND_ADDRESS:-127.0.0.1}"
OVH_WEB_PORT="${SHIP_OVH_WEB_PORT:-8080}"
OVH_API_PORT="${SHIP_OVH_API_PORT:-8081}"
OVH_AUDIT_API_PORT="${SHIP_OVH_AUDIT_API_PORT:-4178}"
OVH_AUDIT_VIEWER_PORT="${SHIP_OVH_AUDIT_VIEWER_PORT:-8082}"

echo "=== Ship OVH Deploy ==="
echo "Host: $HOST"
echo "Remote dir: $REMOTE_DIR"
echo "Commit: $LOCAL_COMMIT"
echo "Build time: $BUILD_TIME"
echo "App URL: $APP_URL"
echo "Audit URL: $AUDIT_URL"
echo "Loopback bind: $OVH_BIND_ADDRESS"
echo "Loopback ports: web=$OVH_WEB_PORT api=$OVH_API_PORT audit-api=$OVH_AUDIT_API_PORT audit-viewer=$OVH_AUDIT_VIEWER_PORT"

ssh "$HOST" "mkdir -p '$REMOTE_DIR'"

if command -v rsync >/dev/null 2>&1; then
  rsync -az --delete \
    --exclude '.git/' \
    --exclude 'node_modules/' \
    --exclude 'api/node_modules/' \
    --exclude 'web/node_modules/' \
    --exclude 'shared/node_modules/' \
    --exclude 'audit/**/node_modules/' \
    --exclude 'api/.env' \
    --exclude 'api/.env.local' \
    --exclude 'deploy/ovh/*.env' \
    --exclude 'artifacts/' \
    --exclude 'api/dist/' \
    --exclude 'web/dist/' \
    --exclude 'shared/dist/' \
    ./ "$HOST:$REMOTE_DIR/"
else
  echo "rsync not found; falling back to tar over SSH without remote delete."
  tar \
    --exclude='.git' \
    --exclude='node_modules' \
    --exclude='api/node_modules' \
    --exclude='web/node_modules' \
    --exclude='shared/node_modules' \
    --exclude='audit/**/node_modules' \
    --exclude='api/.env' \
    --exclude='api/.env.local' \
    --exclude='deploy/ovh/*.env' \
    --exclude='artifacts' \
    --exclude='api/dist' \
    --exclude='web/dist' \
    --exclude='shared/dist' \
    -czf - . | ssh "$HOST" "tar -xzf - -C '$REMOTE_DIR'"
fi

ssh "$HOST" "
  set -euo pipefail
  cd '$REMOTE_DIR'
  export SHIP_BUILD_SHA='$LOCAL_COMMIT'
  export SHIP_BUILD_TIME='$BUILD_TIME'
  export SHIP_OVH_BIND_ADDRESS='$OVH_BIND_ADDRESS'
  export SHIP_OVH_WEB_PORT='$OVH_WEB_PORT'
  export SHIP_OVH_API_PORT='$OVH_API_PORT'
  export SHIP_OVH_AUDIT_API_PORT='$OVH_AUDIT_API_PORT'
  export SHIP_OVH_AUDIT_VIEWER_PORT='$OVH_AUDIT_VIEWER_PORT'
  docker compose -f deploy/ovh/docker-compose.yml up -d --build --remove-orphans
  curl -fsS 'http://127.0.0.1:$OVH_API_PORT/health'
  curl -fsS 'http://127.0.0.1:$OVH_WEB_PORT/health'
  curl -fsS 'http://127.0.0.1:$OVH_AUDIT_API_PORT/health'
  curl -fsS 'http://127.0.0.1:$OVH_AUDIT_VIEWER_PORT/health'
  curl -fsS '$APP_URL/health'
  curl -fsS '$AUDIT_URL/audit-api/health'
"

echo ""
echo "OVH deploy complete. Run FleetGraph deployment evidence with:"
echo "  SHIP_API_TOKEN=<token> pnpm --filter @ship/api fleetgraph:deployment-evidence -- --url $APP_URL --expected-commit $LOCAL_COMMIT --run-fleetgraph"
