#!/usr/bin/env bash
# Local development stack (docker/). Used by the root package.json scripts:
#   pnpm dev:up            start every service and wait until all are healthy
#   pnpm dev:down          stop and remove the containers (data volumes are kept)
#   pnpm dev:reset [--yes] remove the containers AND all local data volumes
#   pnpm dev:logs [svc..]  follow the logs (all services, or the ones named)
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ENV_FILE="$ROOT/.env"
COMPOSE_FILE="$ROOT/docker/compose.yaml"

fail() {
  echo "dev-stack: $*" >&2
  exit 1
}

command -v docker >/dev/null 2>&1 || fail "Docker is not installed or not on PATH."
docker compose version >/dev/null 2>&1 || fail "Docker Compose v2 ('docker compose') is required."

if [[ ! -f "$ENV_FILE" ]]; then
  fail "missing .env. Create it with: cp .env.example .env   (local-only values, never commit it)"
fi

compose() {
  docker compose --env-file "$ENV_FILE" -f "$COMPOSE_FILE" "$@"
}

command="${1:-}"
[[ $# -gt 0 ]] && shift

case "$command" in
  up)
    docker info >/dev/null 2>&1 || fail "the Docker daemon is not running."
    compose up --detach --build --remove-orphans --wait --wait-timeout "${DEV_STACK_WAIT_TIMEOUT:-300}" "$@"
    compose ps
    ;;
  down)
    compose down --remove-orphans "$@"
    ;;
  reset)
    project="$(compose config --format json | sed -n 's/^  "name": "\(.*\)",$/\1/p' | head -n 1)"
    if [[ "${1:-}" != "--yes" ]]; then
      if [[ ! -t 0 ]]; then
        fail "reset deletes all local data volumes of Compose project '$project'. Run 'pnpm dev:reset --yes' to confirm."
      fi
      read -r -p "This deletes ALL local data of Compose project '$project' (databases, Valkey, emulated S3/SNS/SQS). Type 'yes' to continue: " answer
      [[ "$answer" == "yes" ]] || fail "reset cancelled."
    fi
    compose down --volumes --remove-orphans
    ;;
  logs)
    compose logs --follow --tail=200 "$@"
    ;;
  *)
    fail "usage: dev-stack.sh {up|down|reset [--yes]|logs [service...]}"
    ;;
esac
