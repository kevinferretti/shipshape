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

echo "=== Ship OVH Deploy ==="
echo "Host: $HOST"
echo "Remote dir: $REMOTE_DIR"
echo "Commit: $LOCAL_COMMIT"
echo "Build time: $BUILD_TIME"
echo "App URL: $APP_URL"
echo "Audit URL: $AUDIT_URL"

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
  docker network create edge-proxy >/dev/null 2>&1 || true
  docker compose -f deploy/ovh/docker-compose.yml up -d --build --remove-orphans
  docker compose -f deploy/ovh/docker-compose.yml exec -T api node -e \"fetch('http://127.0.0.1/health').then((r)=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))\"
  docker compose -f deploy/ovh/docker-compose.yml exec -T audit-api node -e \"fetch('http://127.0.0.1:4178/health').then((r)=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))\"
  health_json=\"\$(curl -fsS '$APP_URL/health')\"
  printf '%s\n' \"\$health_json\"
  expected_commit='\"commit\":\"$LOCAL_COMMIT\"'
  case \"\$health_json\" in
    *\"\$expected_commit\"*) ;;
    *) echo 'Health response did not include the expected build commit' >&2; exit 1 ;;
  esac
  openapi_json=\"\$(curl -fsS '$APP_URL/api/v1/openapi.json')\"
  case \"\$openapi_json\" in
    *'\"openapi\":\"3.1.0\"'*) ;;
    *) echo 'Public OpenAPI response did not declare OpenAPI 3.1.0' >&2; exit 1 ;;
  esac
  device_verify_html=\"\$(curl -fsS '$APP_URL/oauth/device/verify')\"
  case \"\$device_verify_html\" in
    *'<h1>Device login</h1>'*) ;;
    *) echo 'Device verify page did not render the expected heading' >&2; exit 1 ;;
  esac
  developer_webhooks_status=\"\$(
    curl -sS \
      -o /tmp/ship-developer-webhooks.json \
      -w '%{http_code}' \
      '$APP_URL/api/developer/webhooks'
  )\"
  cat /tmp/ship-developer-webhooks.json
  test \"\$developer_webhooks_status\" = '401'
  grep -F '\"UNAUTHORIZED\"' /tmp/ship-developer-webhooks.json
  curl -fsS '$AUDIT_URL/audit-api/health'
"

echo ""
echo "OVH deploy complete. Run FleetGraph deployment evidence with:"
echo "  SHIP_API_TOKEN=<token> pnpm --filter @ship/api fleetgraph:deployment-evidence -- --url $APP_URL --expected-commit $LOCAL_COMMIT --run-fleetgraph"
