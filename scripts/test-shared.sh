#!/usr/bin/env bash
# Shared local test services (owner decision 2026-12-24; docker/test-shared).
# One PostgreSQL, one Valkey and one OpenFGA for every local integration run
# (IVU_TEST_SHARED=1), so agents in parallel worktrees stop starting their
# own containers. Local only: CI keeps fresh Testcontainers.
#
#   scripts/test-shared.sh up      start the stack once; does nothing when a
#                                  complete stack already runs (idempotent)
#   scripts/test-shared.sh down    stop and remove it (its data is in memory)
#   scripts/test-shared.sh status  show its containers and whether it is ready
#
# `up` and `down` take the machine-wide lock of scripts/heavy-test.sh, so they
# never pull the stack away from a running test.
#
# The state directory (default ~/.cache/ivu-test-shared, mode 0700, outside
# every worktree) holds state.env: the ports and the throwaway test-only
# secrets of the running stack, made fresh on each new stack. The test global
# setup reads it (apps/api/src/platform/db/testing/shared-state.ts).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
COMPOSE_FILE="$ROOT/docker/test-shared/compose.yaml"
PROJECT=ivu-test-shared
STATE_DIR="${IVU_TEST_SHARED_STATE_DIR:-$HOME/.cache/ivu-test-shared}"
STATE="$STATE_DIR/state.env"
FILES="$STATE_DIR/files"
SERVICES=(postgres valkey oidc openfga)

fail() {
  echo "test-shared: $*" >&2
  exit 1
}

compose() {
  docker compose -p "$PROJECT" --env-file "$STATE" -f "$COMPOSE_FILE" "$@"
}

state_value() {
  sed -n "s/^$1=//p" "$STATE" 2>/dev/null | tail -n 1
}

secret() {
  printf 'test-only-%s' "$(od -An -tx1 -N24 /dev/urandom | tr -d ' \n')"
}

# Id and start time of each container: a restarted or recreated container
# (new in-memory data, new issuer key) no longer matches the recorded one.
fingerprint() {
  local service
  for service in "${SERVICES[@]}"; do
    docker inspect -f '{{.Id}}@{{.State.StartedAt}}' "$PROJECT-$service" 2>/dev/null || return 1
  done | shasum -a 256 | cut -c1-16
}

# A hash of the files the stack is built from: when one changes (an image
# pin, an init script, the issuer), the next `up` builds a fresh stack.
files_hash() {
  (cd "$ROOT" && find docker/postgres docker/test-shared docker/valkey/start.sh -type f -print0 |
    LC_ALL=C sort -z | xargs -0 shasum -a 256) | shasum -a 256 | cut -c1-16
}

stack_ready() {
  [[ -f "$STATE" && -n "$(state_value OPENFGA_ACCESS_CONTROL_STORE_ID)" ]] || return 1
  [[ "$(files_hash)" == "$(state_value STACK_FILES_HASH)" ]] || return 1
  # The bootstrap server (access control off) never runs next to a ready stack (FGA-1).
  ! docker inspect "$PROJECT-openfga-bootstrap" >/dev/null 2>&1 || return 1
  local service health
  for service in "${SERVICES[@]}"; do
    health="$(docker inspect -f '{{.State.Health.Status}}' "$PROJECT-$service" 2>/dev/null)" || return 1
    [[ "$health" == healthy ]] || return 1
  done
  [[ "$(fingerprint)" == "$(state_value STACK_FINGERPRINT)" ]]
}

remove_containers() {
  local ids
  ids="$(docker ps -aq --filter "label=com.docker.compose.project=$PROJECT")"
  if [[ -n "$ids" ]]; then
    # shellcheck disable=SC2086
    docker rm -f $ids >/dev/null
  fi
  docker network rm "${PROJECT}_default" >/dev/null 2>&1 || true
}

write_state() {
  umask 077
  cat >"$STATE" <<EOF
IVU_TEST_SHARED_FILES=$FILES
IVU_TEST_PG_PORT=${IVU_TEST_PG_PORT:-57432}
IVU_TEST_VALKEY_PORT=${IVU_TEST_VALKEY_PORT:-57379}
IVU_TEST_OPENFGA_PORT=${IVU_TEST_OPENFGA_PORT:-57080}
IVU_TEST_OPENFGA_BOOTSTRAP_PORT=${IVU_TEST_OPENFGA_BOOTSTRAP_PORT:-57082}
IVU_TEST_OIDC_PORT=${IVU_TEST_OIDC_PORT:-57090}
POSTGRES_SUPERUSER_PASSWORD=$(secret)
APP_MIGRATOR_PASSWORD=$(secret)
KEYCLOAK_DB_PASSWORD=$(secret)
OPENFGA_DB_PASSWORD=$(secret)
TEST_LOGIN_PASSWORD=$(secret)
VALKEY_API_PASSWORD=$(secret)
VALKEY_WORKER_PASSWORD=$(secret)
VALKEY_HEALTH_PASSWORD=$(secret)
OIDC_SECRET_API=$(secret)
OIDC_SECRET_SYNC=$(secret)
OIDC_SECRET_DEPLOY=$(secret)
OIDC_SECRET_ADMIN=$(secret)
EOF
}

# The mounted files live in the state directory, so the containers never
# depend on the worktree that started them.
copy_files() {
  rm -rf "$FILES"
  mkdir -p "$FILES/postgres-init"
  cp "$ROOT"/docker/postgres/init/*.sh "$FILES/postgres-init/"
  cp "$ROOT/docker/valkey/start.sh" "$FILES/valkey-start.sh"
  cp "$ROOT/docker/test-shared/oidc-issuer.mjs" "$FILES/oidc-issuer.mjs"
  chmod -R a+rX "$FILES"
}

stop_bootstrap() {
  docker rm -f "$PROJECT-openfga-bootstrap" >/dev/null 2>&1 || true
}

# As the global setup does for a fresh OpenFGA: the access-control bootstrap
# (the code `authz:bootstrap` runs), then the test-only admin grant, on the
# bootstrap server, which is removed again at once (FGA-1).
bootstrap_openfga() {
  local log="$STATE_DIR/build.log" out
  echo "test-shared: building apps/api for the OpenFGA bootstrap"
  (cd "$ROOT" && nice -n 10 pnpm --filter @ivu/api build >"$log" 2>&1) ||
    fail "the apps/api build failed; see $log"
  compose --profile setup up --detach --wait --wait-timeout 300 openfga-bootstrap
  out="$(env -i PATH="$PATH" HOME="$HOME" NODE_ENV=development \
    OPENFGA_BOOTSTRAP_API_URL="http://127.0.0.1:$(state_value IVU_TEST_OPENFGA_BOOTSTRAP_PORT)" \
    OPENFGA_TOKEN_URL="http://127.0.0.1:$(state_value IVU_TEST_OIDC_PORT)/token" \
    OPENFGA_DEPLOY_CLIENT_SECRET="$(state_value OIDC_SECRET_DEPLOY)" \
    node "$ROOT/apps/api/dist/platform/authz/openfga/bootstrap-cli.js" --create-stores)"
  echo "$out" | grep -E '^OPENFGA_(ACCESS_CONTROL_STORE_ID|ACCESS_CONTROL_MODEL_ID|STORE_ID)=' >>"$STATE"
  env -i PATH="$PATH" \
    TOKEN_URL="http://127.0.0.1:$(state_value IVU_TEST_OIDC_PORT)/token" \
    API_URL="http://127.0.0.1:$(state_value IVU_TEST_OPENFGA_BOOTSTRAP_PORT)" \
    DEPLOY_SECRET="$(state_value OIDC_SECRET_DEPLOY)" \
    STORE_ID="$(state_value OPENFGA_ACCESS_CONTROL_STORE_ID)" \
    MODEL_ID="$(state_value OPENFGA_ACCESS_CONTROL_MODEL_ID)" \
    node "$ROOT/docker/test-shared/grant-test-admin.mjs"
  stop_bootstrap
}

start_stack() {
  if stack_ready; then
    echo "test-shared: already running"
    return 0
  fi
  echo "test-shared: starting a fresh stack (data in memory)"
  remove_containers
  write_state
  copy_files
  compose up --detach --build --wait --wait-timeout 300 postgres valkey oidc
  compose run --rm openfga-migrate >/dev/null
  bootstrap_openfga
  compose up --detach --wait --wait-timeout 300 openfga
  {
    echo "STACK_FILES_HASH=$(files_hash)"
    echo "STACK_FINGERPRINT=$(fingerprint)"
  } >>"$STATE"
  echo "test-shared: ready"
}

command -v docker >/dev/null 2>&1 || fail "Docker is not installed or not on PATH."
command="${1:-}"
if [[ "$command" == up || "$command" == down ]] && [[ "${IVU_HEAVY_TEST_HELD:-}" != "1" ]]; then
  exec bash "$ROOT/scripts/heavy-test.sh" env IVU_HEAVY_TEST_HELD=1 bash "$0" "$@"
fi
case "$command" in
  up)
    docker info >/dev/null 2>&1 || fail "the Docker daemon is not running."
    mkdir -p "$STATE_DIR"
    chmod 700 "$STATE_DIR"
    trap stop_bootstrap EXIT
    start_stack
    ;;
  down)
    remove_containers
    rm -f "$STATE"
    echo "test-shared: stopped and removed"
    ;;
  status)
    docker ps -a --filter "label=com.docker.compose.project=$PROJECT" \
      --format 'table {{.Names}}\t{{.Status}}\t{{.Ports}}'
    if stack_ready; then echo "test-shared: ready"; else echo "test-shared: not ready (run: scripts/test-shared.sh up)"; fi
    ;;
  *)
    fail "usage: test-shared.sh {up|down|status}"
    ;;
esac
