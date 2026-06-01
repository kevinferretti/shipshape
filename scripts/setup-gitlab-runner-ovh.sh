#!/usr/bin/env bash
set -euo pipefail

if [ "$(id -u)" -ne 0 ]; then
  exec sudo -E bash "$0" "$@"
fi

: "${GITLAB_RUNNER_TOKEN:?Set GITLAB_RUNNER_TOKEN to the GitLab runner authentication token.}"

GITLAB_URL="${GITLAB_URL:-https://labs.gauntletai.com/}"
RUNNER_NAME="${RUNNER_NAME:-shipshape-audit-runner-ovh}"
RUNNER_DOCKER_IMAGE="${RUNNER_DOCKER_IMAGE:-node:20-bookworm}"
RUNNER_DOCKER_PRIVILEGED="${RUNNER_DOCKER_PRIVILEGED:-true}"
RUNNER_PULL_POLICY="${RUNNER_PULL_POLICY:-if-not-present}"
RUNNER_CONCURRENT="${RUNNER_CONCURRENT:-1}"
RUNNER_TAG_LIST="${RUNNER_TAG_LIST:-shipshape-audit}"
RUNNER_RUN_UNTAGGED="${RUNNER_RUN_UNTAGGED:-true}"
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

  mkdir -p "$CODEX_AUTH_POOL_HOST_DIR"
  chmod 700 "$CODEX_AUTH_POOL_HOST_DIR"

  for slot_index in $(seq 1 "$CODEX_AUTH_POOL_SIZE"); do
    mkdir -p "${CODEX_AUTH_POOL_HOST_DIR}/slot-${slot_index}"
    chmod 700 "${CODEX_AUTH_POOL_HOST_DIR}/slot-${slot_index}"
  done
}

register_runner() {
  gitlab-runner unregister --name "$RUNNER_NAME" || true

  gitlab-runner register --non-interactive \
    --url "$GITLAB_URL" \
    --token "$GITLAB_RUNNER_TOKEN" \
    --name "$RUNNER_NAME" \
    --executor docker \
    --docker-image "$RUNNER_DOCKER_IMAGE" \
    --docker-privileged="$RUNNER_DOCKER_PRIVILEGED" \
    --docker-volumes "/cache" \
    --docker-volumes "${CODEX_AUTH_POOL_HOST_DIR}:${CODEX_AUTH_POOL_CONTAINER_DIR}" \
    --docker-pull-policy "$RUNNER_PULL_POLICY" \
    --tag-list "$RUNNER_TAG_LIST" \
    --run-untagged="$RUNNER_RUN_UNTAGGED"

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
