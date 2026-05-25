#!/usr/bin/env bash
set -euo pipefail

status_uri="${1:?Usage: wait-for-audit-host.sh s3://bucket/key}"
timeout_seconds="${AUDIT_HOST_TIMEOUT_SECONDS:-14400}"
started_at="$(date +%s)"

while true; do
  if aws s3 cp "$status_uri" /tmp/shipshape-audit-status.json >/dev/null 2>&1; then
    status="$(jq -r '.status // "unknown"' /tmp/shipshape-audit-status.json)"
    cat /tmp/shipshape-audit-status.json
    if [ "$status" = "completed" ]; then
      exit 0
    fi
    if [ "$status" = "failed" ]; then
      exit 1
    fi
  fi

  now="$(date +%s)"
  if [ "$((now - started_at))" -gt "$timeout_seconds" ]; then
    echo "Timed out waiting for audit host status at $status_uri" >&2
    exit 1
  fi
  sleep 30
done
