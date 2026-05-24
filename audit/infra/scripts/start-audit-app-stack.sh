#!/usr/bin/env bash
set -euo pipefail

compose_file="${1:-docker-compose.local.yml}"

wait_for_url() {
  local name="$1"
  local url="$2"
  local timeout_seconds="${3:-180}"
  local started_at
  started_at="$(date +%s)"

  while true; do
    if curl -fsS -o /dev/null "$url"; then
      echo "$name is ready at $url"
      return 0
    fi

    local now
    now="$(date +%s)"
    if [ "$((now - started_at))" -gt "$timeout_seconds" ]; then
      echo "Timed out waiting for $name at $url" >&2
      docker compose -f "$compose_file" ps >&2 || true
      docker compose -f "$compose_file" logs --tail=200 >&2 || true
      return 1
    fi
    sleep 5
  done
}

install_docker() {
  if command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1; then
    return 0
  fi

  apt-get update
  apt-get install -y ca-certificates curl gnupg
  install -m 0755 -d /etc/apt/keyrings
  curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
  chmod a+r /etc/apt/keyrings/docker.asc

  . /etc/os-release
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu $VERSION_CODENAME stable" >/etc/apt/sources.list.d/docker.list
  apt-get update
  apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
}

start_docker() {
  if command -v systemctl >/dev/null 2>&1; then
    systemctl enable --now docker
  else
    service docker start
  fi
  docker version >/dev/null
  docker compose version >/dev/null
}

install_docker
start_docker

export COMPOSE_DOCKER_CLI_BUILD=1

docker compose -f "$compose_file" down -v --remove-orphans || true
docker compose -f "$compose_file" up -d --build postgres api web

wait_for_url "API" "http://localhost:3000/health" 300
wait_for_url "web" "http://localhost:5173" 300

docker compose -f "$compose_file" ps
