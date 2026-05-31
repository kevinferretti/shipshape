#!/usr/bin/env bash

codex_auth_pool_enabled() {
  [ -n "${CODEX_AUTH_POOL_DIR:-}" ]
}

codex_auth_validate_chatgpt_json() {
  local auth_file="$1"

  node - "$auth_file" <<'NODE'
const fs = require('node:fs')
const authPath = process.argv[2]
const auth = JSON.parse(fs.readFileSync(authPath, 'utf8'))
if (auth.auth_mode !== 'chatgpt') {
  throw new Error('Codex auth.json must use auth_mode "chatgpt".')
}
if (!auth.tokens?.refresh_token) {
  throw new Error('Codex auth.json is missing tokens.refresh_token.')
}
NODE
}

codex_auth_pool_release() {
  if [ -n "${CODEX_AUTH_POOL_LOCK_FD:-}" ]; then
    flock -u "$CODEX_AUTH_POOL_LOCK_FD" || true
    eval "exec ${CODEX_AUTH_POOL_LOCK_FD}>&-" || true
    CODEX_AUTH_POOL_LOCK_FD=""
  fi
}

codex_auth_pool_acquire() {
  local pool_dir="${CODEX_AUTH_POOL_DIR:?CODEX_AUTH_POOL_DIR is required when auth pool is enabled}"
  local pool_size="${CODEX_AUTH_POOL_SIZE:-3}"
  local wait_seconds="${CODEX_AUTH_POOL_WAIT_SECONDS:-1200}"
  local poll_seconds="${CODEX_AUTH_POOL_POLL_SECONDS:-2}"
  local started="$SECONDS"
  local slot_index
  local slot_dir
  local lock_fd
  local last_unhealthy_reason=""

  if ! command -v flock > /dev/null 2>&1; then
    echo "CODEX_AUTH_POOL_DIR requires the flock command; install util-linux in the CI image." >&2
    return 1
  fi
  if ! [[ "$pool_size" =~ ^[1-9][0-9]*$ ]]; then
    echo "CODEX_AUTH_POOL_SIZE must be a positive integer." >&2
    return 1
  fi
  if ! [[ "$wait_seconds" =~ ^[0-9]+$ ]]; then
    echo "CODEX_AUTH_POOL_WAIT_SECONDS must be a non-negative integer." >&2
    return 1
  fi
  if ! [[ "$poll_seconds" =~ ^[1-9][0-9]*$ ]]; then
    echo "CODEX_AUTH_POOL_POLL_SECONDS must be a positive integer." >&2
    return 1
  fi

  mkdir -p "$pool_dir"
  chmod 700 "$pool_dir" || true

  while true; do
    for slot_index in $(seq 1 "$pool_size"); do
      slot_dir="${pool_dir%/}/slot-${slot_index}"
      mkdir -p "$slot_dir"
      chmod 700 "$slot_dir" || true

      exec {lock_fd}>"${slot_dir}/.lock"
      if flock -n "$lock_fd"; then
        if [ ! -f "${slot_dir}/auth.json" ]; then
          last_unhealthy_reason="Codex auth pool ${slot_dir} is missing auth.json."
          flock -u "$lock_fd" || true
          eval "exec ${lock_fd}>&-" || true
          continue
        fi
        if ! codex_auth_validate_chatgpt_json "${slot_dir}/auth.json"; then
          last_unhealthy_reason="Codex auth pool ${slot_dir} has an invalid auth.json."
          flock -u "$lock_fd" || true
          eval "exec ${lock_fd}>&-" || true
          continue
        fi

        export CODEX_HOME="$slot_dir"
        export CODEX_AUTH_POOL_SLOT="slot-${slot_index}"
        CODEX_AUTH_POOL_LOCK_FD="$lock_fd"
        echo "Using Codex auth pool slot ${CODEX_AUTH_POOL_SLOT}."
        return 0
      fi
      eval "exec ${lock_fd}>&-" || true
    done

    if [ "$((SECONDS - started))" -ge "$wait_seconds" ]; then
      echo "Timed out waiting for a healthy Codex auth pool slot in ${pool_dir}." >&2
      if [ -n "$last_unhealthy_reason" ]; then
        echo "$last_unhealthy_reason" >&2
      fi
      return 1
    fi
    sleep "$poll_seconds"
  done
}

codex_auth_prepare_home() {
  local fallback_home="$1"

  if codex_auth_pool_enabled; then
    codex_auth_pool_acquire
  else
    export CODEX_HOME="$fallback_home"
    mkdir -p "$CODEX_HOME"
    chmod 700 "$CODEX_HOME"
  fi
}
