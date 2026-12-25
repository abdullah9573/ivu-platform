#!/usr/bin/env bash
# Shared helpers of the local demo stack (scripts/local-demo/up.sh, down.sh).
# Local development only: every value it handles is a fake local placeholder
# from .env.example; nothing here may run against a cloud environment.

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
ENV_FILE="$ROOT/.env"
COMPOSE_FILE="$ROOT/docker/compose.yaml"
# Process ids and logs of the host processes (API, worker, web), git-ignored.
RUN_DIR="$ROOT/.local/demo"

demo_fail() {
  echo "local-demo: $*" >&2
  exit 1
}

demo_say() {
  echo "local-demo: $*"
}

compose() {
  docker compose --env-file "$ENV_FILE" -f "$COMPOSE_FILE" "$@"
}

# The value of a setting in a dotenv file (empty when unset).
file_value() {
  sed -n "s/^$2=//p" "$1" | tail -n 1
}

# The value of a setting in .env (empty when unset).
env_value() {
  file_value "$ENV_FILE" "$1"
}

# Sets KEY=VALUE in a dotenv file, replacing an existing line.
set_file_value() {
  local file="$1" key="$2" value="$3"
  if grep -q "^$key=" "$file"; then
    local tmp
    tmp="$(mktemp)"
    awk -v k="$key" -v v="$value" 'BEGIN { FS = OFS = "=" }
      $1 == k { print k "=" v; next } { print }' "$file" >"$tmp"
    cat "$tmp" >"$file"
    rm -f "$tmp"
  else
    printf '%s=%s\n' "$key" "$value" >>"$file"
  fi
}

# Copies an example file to its local name when the local file is missing.
ensure_from_example() {
  local example="$1" target="$2"
  if [[ ! -f "$target" ]]; then
    cp "$example" "$target"
    chmod 600 "$target"
    demo_say "created $(basename "$target") from $(basename "$example") (local placeholders only)"
  fi
}

# Waits until a URL answers with HTTP 2xx, or fails after the timeout (seconds).
wait_http() {
  local url="$1" timeout="${2:-120}" waited=0
  until curl -fsS -o /dev/null "$url" 2>/dev/null; do
    sleep 2
    waited=$((waited + 2))
    [[ $waited -ge $timeout ]] && return 1
  done
  return 0
}

# Runs SQL in the app database as the superuser, over the container's Unix
# socket (the superuser has no TCP login, docker/README.md).
superuser_sql() {
  compose exec -T postgres psql -v ON_ERROR_STOP=1 -q -U postgres -d "$(env_value IVU_APP_DB)" "$@"
}

# Waits for the host load to fall under the limit before a heavy step, so the
# shared Mac stays responsive (the 1-minute load average, limit 16).
wait_for_low_load() {
  local limit="${DEMO_MAX_LOAD:-16}" load
  while true; do
    load="$(uptime | sed -E 's/.*load averages?: *([0-9.]+).*/\1/')"
    awk -v l="$load" -v m="$limit" 'BEGIN { exit !(l < m) }' && return 0
    demo_say "load $load is above $limit; waiting 30 s"
    sleep 30
  done
}

# The start time of a process, as ps prints it (empty when it is gone).
started_at() {
  ps -o lstart= -p "$1" 2>/dev/null | sed 's/^ *//; s/ *$//'
}

# Writes a pid file: "<pid> <start time>", so a later check never mistakes
# another process that got the same pid (after a crash or a reboot) for ours.
write_pid() {
  printf '%s %s\n' "$2" "$(started_at "$2")" >"$1"
}

# The pid in a pid file.
pid_of() {
  awk '{ print $1 }' "$1"
}

# True when the process in the pid file still runs and is the one we started.
pid_alive() {
  [[ -f "$1" ]] || return 1
  local pid started
  read -r pid started <"$1"
  [[ -n "$pid" && -n "$started" && "$(started_at "$pid")" == "$started" ]]
}
