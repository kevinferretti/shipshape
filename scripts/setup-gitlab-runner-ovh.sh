#!/usr/bin/env bash
set -euo pipefail

if [ "$(id -u)" -ne 0 ]; then
  exec sudo -E bash "$0" "$@"
fi

: "${GITLAB_RUNNER_TOKEN:?Set GITLAB_RUNNER_TOKEN to the GitLab runner authentication token.}"

GITLAB_URL="${GITLAB_URL:-https://labs.gauntletai.com/}"
RUNNER_NAME="${RUNNER_NAME:-shipshape-codex-auth-runner-ovh}"
RUNNER_DOCKER_IMAGE="${RUNNER_DOCKER_IMAGE:-node:20-bookworm}"
RUNNER_DOCKER_PRIVILEGED="${RUNNER_DOCKER_PRIVILEGED:-true}"
RUNNER_PULL_POLICY="${RUNNER_PULL_POLICY:-if-not-present}"
RUNNER_CONCURRENT="${RUNNER_CONCURRENT:-1}"
RUNNER_TAG_LIST="${RUNNER_TAG_LIST:-shipshape-codex-auth}"
RUNNER_RUN_UNTAGGED="${RUNNER_RUN_UNTAGGED:-false}"
RUNNER_LOCKED="${RUNNER_LOCKED:-true}"
RUNNER_ACCESS_LEVEL="${RUNNER_ACCESS_LEVEL:-not_protected}"
CODEX_AUTH_POOL_HOST_DIR="${CODEX_AUTH_POOL_HOST_DIR:-/var/lib/shipshape-codex-auth-pool}"
CODEX_AUTH_POOL_CONTAINER_DIR="${CODEX_AUTH_POOL_CONTAINER_DIR:-/codex-auth-pool}"
CODEX_AUTH_POOL_SIZE="${CODEX_AUTH_POOL_SIZE:-3}"

install_prereqs() {
  apt-get update
  apt-get install -y ca-certificates curl gnupg lsb-release
}

install_docker() {
  if command -v docker >/dev/null 2>&1; then
    systemctl enable --now docker
    return
  fi

  apt-get install -y docker.io
  systemctl enable --now docker
}

install_gitlab_runner() {
  if command -v gitlab-runner >/dev/null 2>&1; then
    systemctl enable --now gitlab-runner
    return
  fi

  curl -fsSL https://packages.gitlab.com/install/repositories/runner/gitlab-runner/script.deb.sh | bash
  apt-get install -y gitlab-runner
  systemctl enable --now gitlab-runner
}

setup_codex_auth_pool() {
  if ! [[ "$CODEX_AUTH_POOL_SIZE" =~ ^[1-9][0-9]*$ ]]; then
    echo "CODEX_AUTH_POOL_SIZE must be a positive integer." >&2
    exit 1
  fi

  if [ -z "$RUNNER_TAG_LIST" ]; then
    echo "RUNNER_TAG_LIST must name a dedicated Codex runner tag." >&2
    exit 1
  fi

  if [ "$RUNNER_RUN_UNTAGGED" != "false" ]; then
    echo "RUNNER_RUN_UNTAGGED must remain false because the Codex auth pool is mounted as a runner-wide Docker volume." >&2
    exit 1
  fi

  case ",${RUNNER_TAG_LIST}," in
    *,shipshape-audit,*)
      echo "RUNNER_TAG_LIST must not reuse shipshape-audit; use a dedicated Codex auth tag." >&2
      exit 1
      ;;
  esac

  case "$RUNNER_ACCESS_LEVEL" in
    not_protected | ref_protected) ;;
    *)
      echo "RUNNER_ACCESS_LEVEL must be not_protected or ref_protected." >&2
      exit 1
      ;;
  esac

  mkdir -p "$CODEX_AUTH_POOL_HOST_DIR"
  chmod 700 "$CODEX_AUTH_POOL_HOST_DIR"

  for slot_index in $(seq 1 "$CODEX_AUTH_POOL_SIZE"); do
    mkdir -p "${CODEX_AUTH_POOL_HOST_DIR}/slot-${slot_index}"
    chmod 700 "${CODEX_AUTH_POOL_HOST_DIR}/slot-${slot_index}"
  done
}

register_runner() {
  gitlab-runner unregister --name "$RUNNER_NAME" || true

  local register_args=(
    --non-interactive
    --url "$GITLAB_URL" \
    --token "$GITLAB_RUNNER_TOKEN" \
    --name "$RUNNER_NAME" \
    --executor docker \
    --docker-image "$RUNNER_DOCKER_IMAGE" \
    --docker-privileged="$RUNNER_DOCKER_PRIVILEGED" \
    --docker-volumes "/cache" \
    --docker-volumes "${CODEX_AUTH_POOL_HOST_DIR}:${CODEX_AUTH_POOL_CONTAINER_DIR}" \
    --docker-pull-policy "$RUNNER_PULL_POLICY"
  )

  if [[ "$GITLAB_RUNNER_TOKEN" != glrt-* ]]; then
    register_args+=(
      --tag-list "$RUNNER_TAG_LIST"
      --run-untagged="$RUNNER_RUN_UNTAGGED"
      --locked="$RUNNER_LOCKED"
      --access-level "$RUNNER_ACCESS_LEVEL"
    )
    gitlab-runner register "${register_args[@]}"
  else
    echo "Registering with a GitLab runner authentication token; tags, locked, run_untagged, and access_level are managed server-side."
    env \
      -u RUNNER_TAG_LIST \
      -u RUNNER_RUN_UNTAGGED \
      -u RUNNER_LOCKED \
      -u RUNNER_ACCESS_LEVEL \
      -u REGISTER_TAG_LIST \
      -u REGISTER_RUN_UNTAGGED \
      -u REGISTER_LOCKED \
      -u REGISTER_ACCESS_LEVEL \
      -u REGISTER_MAXIMUM_TIMEOUT \
      -u REGISTER_PAUSED \
      -u REGISTER_MAINTENANCE_NOTE \
      gitlab-runner register "${register_args[@]}"
  fi

  sed -i -E "s/^concurrent = .*/concurrent = ${RUNNER_CONCURRENT}/" /etc/gitlab-runner/config.toml
  systemctl restart gitlab-runner
}

verify_runner() {
  gitlab-runner verify
  gitlab-runner --version
  docker --version
  systemctl --no-pager --full status gitlab-runner
}

install_prereqs
install_docker
install_gitlab_runner
setup_codex_auth_pool
register_runner
verify_runner
