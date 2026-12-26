#!/usr/bin/env bash
# Stops the local demo stack started by `pnpm demo:up`: the web app, the
# worker and the API on the host, then the containers. Data volumes are kept
# (`pnpm dev:reset` removes them).
set -euo pipefail
# shellcheck source=scripts/local-demo/lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

# Stops a process and everything it started (next dev runs workers of its own).
kill_tree() {
  local child
  for child in $(pgrep -P "$1" 2>/dev/null); do
    kill_tree "$child"
  done
  kill -TERM "$1" 2>/dev/null || true
}

stop_process() {
  local pid_file="$RUN_DIR/$1.pid"
  if pid_alive "$pid_file"; then
    kill_tree "$(pid_of "$pid_file")"
    demo_say "stopped $1"
  fi
  rm -f "$pid_file"
}

for name in web worker api; do
  stop_process "$name"
done
if [[ -f "$ENV_FILE" ]]; then
  compose down --remove-orphans
fi
