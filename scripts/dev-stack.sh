#!/usr/bin/env bash
# Local development stack (docker/). Used by the root package.json scripts:
#   pnpm dev:up            start every service and wait until all are healthy
#   pnpm dev:down          stop and remove the containers (data volumes are kept)
#   pnpm dev:reset [--yes] remove the containers AND all local data volumes
#   pnpm dev:logs [svc..]  follow the logs (all services, or the ones named)
#   pnpm dev:openfga-bootstrap
#                          set up OpenFGA's access control (once, and after a
#                          reset): start the bootstrap server, run
#                          authz:bootstrap, stop the bootstrap server again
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

# Stops and removes the bootstrap server (access control off), if present.
stop_openfga_bootstrap() {
  compose --profile openfga-bootstrap rm --stop --force openfga-bootstrap >/dev/null 2>&1 || true
}

# The value of a setting in .env (empty when unset).
env_value() {
  sed -n "s/^$1=//p" "$ENV_FILE" | tail -n 1
}

command="${1:-}"
[[ $# -gt 0 ]] && shift

case "$command" in
  up)
    docker info >/dev/null 2>&1 || fail "the Docker daemon is not running."
    # OpenFGA never runs without its per-method limits (FGA-1): without the
    # access-control ids it would not start, so say what to do instead.
    if [[ -z "$(env_value OPENFGA_ACCESS_CONTROL_STORE_ID)" || -z "$(env_value OPENFGA_ACCESS_CONTROL_MODEL_ID)" ]]; then
      fail "OpenFGA access control is not set up yet: run 'pnpm dev:openfga-bootstrap' and copy the ids it prints into .env (docker/README.md)."
    fi
    # Never run a leftover bootstrap server next to the access-controlled one.
    stop_openfga_bootstrap
    compose up --detach --build --remove-orphans --wait --wait-timeout "${DEV_STACK_WAIT_TIMEOUT:-300}" "$@"
    # The website CMS's database and logins (one-shot, idempotent): run after
    # the wait, because `up --wait` fails on any container that exits.
    compose --profile cms-db-init run --rm cms-db-init >/dev/null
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
  openfga-bootstrap)
    docker info >/dev/null 2>&1 || fail "the Docker daemon is not running."
    # Build first, so the bootstrap server is up only while the command runs.
    (cd "$ROOT" && pnpm --filter @ivu/api build)
    # The bootstrap server runs without access control: remove it on every
    # exit, also after a failed start, Ctrl-C or an error (FGA-1).
    trap 'stop_openfga_bootstrap' EXIT INT TERM
    compose --profile openfga-bootstrap up --detach --wait --wait-timeout "${DEV_STACK_WAIT_TIMEOUT:-300}" openfga-bootstrap
    # Local first setup may create the stores; later runs only restore the grants.
    (cd "$ROOT" && pnpm --filter @ivu/api authz:bootstrap --create-stores)
    ;;
  *)
    fail "usage: dev-stack.sh {up|down|reset [--yes]|logs [service...]|openfga-bootstrap}"
    ;;
esac
