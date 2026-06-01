#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

POOL_DIR="${CODEX_AUTH_POOL_HOST_DIR:-${CODEX_AUTH_POOL_DIR:-/var/lib/shipshape-codex-auth-pool}}"
POOL_SIZE="${CODEX_AUTH_POOL_SIZE:-3}"
RESEED="${CODEX_AUTH_POOL_RESEED:-false}"

if ! [[ "$POOL_SIZE" =~ ^[1-9][0-9]*$ ]]; then
  echo "CODEX_AUTH_POOL_SIZE must be a positive integer." >&2
  exit 1
fi

if ! command -v codex >/dev/null 2>&1; then
  echo "codex CLI is required to seed auth pool slots." >&2
  exit 1
fi
if ! command -v node >/dev/null 2>&1; then
  echo "node is required to validate Codex auth pool slots." >&2
  exit 1
fi

source "${SCRIPT_DIR}/codex-auth-pool.sh"

mkdir_with_owner() {
  local dir="$1"

  if [ "$(id -u)" -eq 0 ]; then
    mkdir -p "$dir"
  else
    sudo mkdir -p "$dir"
    sudo chown "$(id -u):$(id -g)" "$dir"
  fi
  chmod 700 "$dir"
}

mkdir_with_owner "$POOL_DIR"

for slot_index in $(seq 1 "$POOL_SIZE"); do
  slot_dir="${POOL_DIR%/}/slot-${slot_index}"
  mkdir_with_owner "$slot_dir"

  if [ -f "${slot_dir}/auth.json" ] && [ "$RESEED" != "true" ]; then
    echo "slot-${slot_index} already has auth.json; validating."
    codex_auth_validate_chatgpt_json "${slot_dir}/auth.json"
    continue
  fi

  echo "Log in for slot-${slot_index}. Use a separate ChatGPT Codex session for each slot."
  CODEX_HOME="$slot_dir" codex login
  chmod 600 "${slot_dir}/auth.json"
  codex_auth_validate_chatgpt_json "${slot_dir}/auth.json"
done

echo "Codex auth pool seeded at ${POOL_DIR}."
