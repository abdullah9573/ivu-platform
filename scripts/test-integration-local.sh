#!/usr/bin/env bash
# Local integration tests (owner decision 2026-12-24): only the specs a
# change touches, on the shared local services, one heavy run at a time.
# The full suite runs only in CI, before merge.
#
#   scripts/test-integration-local.sh                   specs affected by the
#                                                       changes since origin/main
#   scripts/test-integration-local.sh <spec> [spec...]  these specs (paths from
#                                                       the repository root or
#                                                       from apps/api)
#
# It waits for the machine-wide heavy-test lock, starts the shared stack if
# needed (scripts/test-shared.sh up) and runs vitest with IVU_TEST_SHARED=1
# and at most 4 workers, at low priority.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BASE="${IVU_TEST_BASE:-origin/main}"

if [[ "${IVU_HEAVY_TEST_HELD:-}" != "1" ]]; then
  exec bash "$ROOT/scripts/heavy-test.sh" env IVU_HEAVY_TEST_HELD=1 bash "$0" "$@"
fi

# Specs that cover what the import graph cannot see: migrations, reference
# data and the database image are read from disk, so `--changed` alone
# would select nothing for a change to them.
DATABASE_SPECS=(
  src/platform/db/migrations/migrations.int.spec.ts
  src/platform/db/checks/database-checks.int.spec.ts
  src/platform/db/checks/row-level-security.int.spec.ts
  src/platform/refdata/refdata-sync.int.spec.ts
)

changed_files() {
  git -C "$ROOT" diff --name-only "$BASE"
  git -C "$ROOT" ls-files --others --exclude-standard
}

# The specs Vitest's import graph links to the changes, plus DATABASE_SPECS
# when a migration, reference data file or the database image changed.
affected_specs() {
  (cd "$ROOT/apps/api" && IVU_TEST_SHARED=1 pnpm exec vitest list \
    --config vitest.integration.config.ts --changed "$BASE" --filesOnly) || return 1
  if changed_files | grep -qE '^(apps/api/(db|refdata)/|docker/postgres/)'; then
    printf '%s\n' "${DATABASE_SPECS[@]}"
  fi
}

specs=()
for spec in "$@"; do
  [[ "$spec" == "--" ]] && continue
  specs+=("${spec#apps/api/}")
done

bash "$ROOT/scripts/test-shared.sh" up

if [[ ${#specs[@]} -eq 0 ]]; then
  # Captured first, so a failed listing stops the run instead of reading as "nothing".
  listed="$(affected_specs)" || {
    echo "test-integration-local: could not list the affected specs" >&2
    exit 1
  }
  while IFS= read -r spec; do
    [[ "$spec" == *.int.spec.ts ]] && specs+=("$spec")
  done < <(printf '%s\n' "$listed" | sort -u)
  if [[ ${#specs[@]} -eq 0 ]]; then
    echo "test-integration-local: no integration spec is affected by the changes since $BASE; nothing to run." >&2
    echo "test-integration-local: name specs to run them anyway." >&2
    exit 0
  fi
  echo "test-integration-local: running ${#specs[@]} affected spec(s)" >&2
fi

cd "$ROOT/apps/api"
IVU_TEST_SHARED=1 exec pnpm exec vitest run --config vitest.integration.config.ts \
  --maxWorkers=4 "${specs[@]}"
