#!/usr/bin/env bash
# `pnpm demo:reset --yes`: deletes the local demo stack's data and starts
# clean: stops everything, removes the containers and ALL local data volumes
# (`pnpm dev:reset`), and clears the local ids that belonged to the old data
# (the OpenFGA stores, the identity jobs' Keycloak secret, the reference-data
# marker). Then run `pnpm demo:up` and `pnpm seed:demo` again.
set -euo pipefail
# shellcheck source=scripts/local-demo/lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

[[ "${1:-}" == "--yes" ]] || demo_fail "this deletes all local data; run: pnpm demo:reset --yes"
[[ -f "$ENV_FILE" ]] || demo_fail "missing .env: nothing to reset"
bash "$ROOT/scripts/local-demo/down.sh"
bash "$ROOT/scripts/dev-stack.sh" reset --yes
for key in OPENFGA_ACCESS_CONTROL_STORE_ID OPENFGA_ACCESS_CONTROL_MODEL_ID OPENFGA_STORE_ID \
  OPENFGA_AUTHORIZATION_MODEL_ID; do
  set_file_value "$ENV_FILE" "$key" ""
done
rm -f "$ROOT/.env.identity-jobs" "$RUN_DIR/refdata.sha"
demo_say "local data removed; next: pnpm demo:up && pnpm seed:demo"
