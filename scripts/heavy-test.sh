#!/usr/bin/env bash
# Runs one heavy test command at a time on this machine, at low priority
# (owner decision 2026-12-24). Every project and worktree shares one lock,
# so agents working in parallel queue up instead of overloading the Mac.
#
#   scripts/heavy-test.sh <command> [args...]
#
# The lock is a directory (mkdir is atomic): ~/.cache/heavy-test.lock, or
# $HEAVY_TEST_LOCK. It holds the owner's PID and start time; a lock whose
# owner is gone (or whose PID now names another process) is taken over.
# While waiting, the script says who holds the lock. The command runs under
# macOS background priority (`taskpolicy -b`), or `nice -n 15` elsewhere,
# and the lock is released when it ends, also on Ctrl-C or an error.
set -euo pipefail

[[ $# -gt 0 ]] || {
  echo "usage: heavy-test.sh <command> [args...]" >&2
  exit 2
}

LOCK="${HEAVY_TEST_LOCK:-$HOME/.cache/heavy-test.lock}"
REAP="$LOCK.reap"
mkdir -p "$(dirname "$LOCK")"

started_at() {
  ps -o lstart= -p "$1" 2>/dev/null | tr -s ' ' || true
}

# True when the recorded owner is still the same live process.
owner_alive() {
  local pid start
  pid="$(sed -n 1p "$LOCK/owner" 2>/dev/null || true)"
  start="$(sed -n 2p "$LOCK/owner" 2>/dev/null || true)"
  [[ -n "$pid" ]] || return 2
  kill -0 "$pid" 2>/dev/null && [[ "$(started_at "$pid")" == "$start" ]]
}

age_seconds() {
  echo $(($(date +%s) - $(stat -f %m "$1" 2>/dev/null || stat -c %Y "$1" 2>/dev/null || date +%s)))
}

# Removes a dead owner's lock. A second lock serializes the check and the
# removal, so two waiters never remove a lock a third one has just taken.
reap_if_stale() {
  if ! mkdir "$REAP" 2>/dev/null; then
    [[ "$(age_seconds "$REAP")" -gt 30 ]] && rm -rf "$REAP"
    return 0
  fi
  local status=0
  owner_alive || status=$?
  # 1: the owner died; 2: no owner file yet, stale only when old.
  if [[ $status -eq 1 ]] || { [[ $status -eq 2 ]] && [[ "$(age_seconds "$LOCK")" -gt 30 ]]; }; then
    echo "heavy-test: removing a stale lock" >&2
    rm -rf "$LOCK"
  fi
  rm -rf "$REAP"
}

held=0
release() {
  [[ $held -eq 1 ]] && rm -rf "$LOCK"
  return 0
}
trap release EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

last_note=0
until mkdir "$LOCK" 2>/dev/null; do
  if [[ -d "$LOCK" ]]; then
    reap_if_stale
    [[ -d "$LOCK" ]] || continue
  fi
  now="$(date +%s)"
  if ((now - last_note >= 60)); then
    echo "heavy-test: waiting for: $(sed -n 3p "$LOCK/owner" 2>/dev/null || echo 'another run')" >&2
    last_note=$now
  fi
  sleep 3
done
held=1
printf '%s\n%s\n%s\n' "$$" "$(started_at $$)" "$PWD: $*" >"$LOCK/owner"

if command -v taskpolicy >/dev/null 2>&1; then
  taskpolicy -b "$@"
else
  nice -n 15 "$@"
fi
