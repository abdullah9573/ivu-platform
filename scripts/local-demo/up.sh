#!/usr/bin/env bash
# One command for the whole local stack with real data (docs/runbooks/local-demo.md):
#   pnpm demo:up     containers, migrations, login passwords, OpenFGA model,
#                    reference data, then the API, the worker and the web app
#                    in real-API mode (no mock data)
#   pnpm seed:demo   (afterwards) the fake demo data, through the API
#   pnpm demo:down   stop the host processes and the containers (data kept)
# Every step is safe to run again. Local development only.
set -euo pipefail
# shellcheck source=scripts/local-demo/lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

command -v docker >/dev/null 2>&1 || demo_fail "Docker is not installed or not on PATH."
docker info >/dev/null 2>&1 || demo_fail "the Docker daemon is not running."
command -v pnpm >/dev/null 2>&1 || demo_fail "pnpm is not on PATH (corepack enable)."
mkdir -p "$RUN_DIR"
cd "$ROOT"

# 1. Local settings files, from their examples (fake local values only).
ensure_from_example "$ROOT/.env.example" "$ENV_FILE"
ensure_from_example "$ROOT/migrator.env.example" "$ROOT/.env.migrator"
ensure_from_example "$ROOT/refdata-sync.env.example" "$ROOT/.env.refdata-sync"
[[ "$(env_value NODE_ENV)" == "development" ]] || demo_fail "NODE_ENV in .env must be development."
# The machine's random salt of the demo people's second factors, once
# (seed/factors.js); never a value in the source.
if [[ -z "$(env_value LOCAL_DEMO_FACTOR_SALT)" ]]; then
  set_file_value "$ENV_FILE" LOCAL_DEMO_FACTOR_SALT "$(openssl rand -hex 24)"
fi
# Every database, sign-in and API address in the settings files must be on
# this machine: the steps below migrate, write and start processes on them.
node "$ROOT/scripts/local-demo/check-settings.js" || demo_fail "the settings files must point at the local stack only."

# 2. Build the API and its packages (the CLIs below run from dist/).
wait_for_low_load
demo_say "building the API and the contracts"
nice pnpm exec turbo run build --filter=@ivu/api --output-logs=errors-only

# 3. OpenFGA access control, once per data volume (docker/README.md, OpenFGA).
if [[ -z "$(env_value OPENFGA_ACCESS_CONTROL_STORE_ID)" ]]; then
  demo_say "setting up OpenFGA access control (first run)"
  out="$(bash "$ROOT/scripts/dev-stack.sh" openfga-bootstrap | tee /dev/stderr)"
  for key in OPENFGA_ACCESS_CONTROL_STORE_ID OPENFGA_ACCESS_CONTROL_MODEL_ID OPENFGA_STORE_ID; do
    value="$(printf '%s\n' "$out" | sed -n "s/^$key=//p" | tail -n 1)"
    [[ -n "$value" ]] || demo_fail "the OpenFGA bootstrap printed no $key"
    set_file_value "$ENV_FILE" "$key" "$value"
  done
fi

# 4. The containers.
wait_for_low_load
bash "$ROOT/scripts/dev-stack.sh" up >/dev/null
demo_say "containers are healthy"

# 5. Migrations (applies only the new ones) and the database checks.
pnpm --filter @ivu/api --silent db:migrate --phase all >"$RUN_DIR/migrate.log" 2>&1 ||
  demo_fail "migrations failed; see .local/demo/migrate.log"
demo_say "migrations applied"

# 6. Local passwords of the login roles (migrations create them without one).
sync_url="$(file_value "$ROOT/.env.refdata-sync" REFDATA_SYNC_DATABASE_URL)"
sync_password="$(printf '%s' "$sync_url" | sed -E 's#^[a-z]+://[^:]+:([^@]*)@.*#\1#')"
set_role_password() {
  [[ -n "$2" ]] || return 0
  superuser_sql -v role="$1" -v pw="$2" <<'SQL'
ALTER ROLE :"role" PASSWORD :'pw';
SQL
}
set_role_password app_api "$(env_value DATABASE_API_PASSWORD)"
set_role_password app_api_hq "$(env_value DATABASE_API_HQ_PASSWORD)"
set_role_password app_audit_reader "$(env_value DATABASE_AUDIT_READER_PASSWORD)"
set_role_password app_worker "$(env_value DATABASE_WORKER_PASSWORD)"
set_role_password app_outbox_relay "$(env_value DATABASE_OUTBOX_RELAY_PASSWORD)"
set_role_password app_audit_sealer "$(env_value DATABASE_AUDIT_SEALER_PASSWORD)"
set_role_password app_refdata_sync "$sync_password"
demo_say "login role passwords set"

# 7. The authorization model, once (later model changes: deploy again).
if [[ -z "$(env_value OPENFGA_AUTHORIZATION_MODEL_ID)" ]]; then
  out="$(pnpm --filter @ivu/api --silent authz:deploy-model)"
  model="$(printf '%s\n' "$out" | sed -n 's/^OPENFGA_AUTHORIZATION_MODEL_ID=//p' | tail -n 1)"
  [[ -n "$model" ]] || demo_fail "authz:deploy-model printed no model id"
  set_file_value "$ENV_FILE" OPENFGA_AUTHORIZATION_MODEL_ID "$model"
  demo_say "authorization model deployed"
fi

# 8. Reference data with the fake fixture rows (development only), only when
#    the files changed since the last apply: after `pnpm seed:demo` the
#    database also holds the demo country XD, which the sync refuses as
#    "missing from the files" (reference rows are never removed).
checksum="$(pnpm --filter @ivu/api --silent refdata:apply --check --fixtures 2>/dev/null |
  sed -n 's/^Reference data is valid; checksum \([0-9a-f]*\)\.$/\1/p')"
[[ -n "$checksum" ]] || demo_fail "the reference data files are invalid; run: pnpm --filter @ivu/api refdata:apply --check --fixtures"
if [[ "$(cat "$RUN_DIR/refdata.sha" 2>/dev/null)" != "$checksum" ]]; then
  if ! pnpm --filter @ivu/api --silent refdata:apply --apply --fixtures >"$RUN_DIR/refdata.log" 2>&1; then
    grep -q '019b2a0d-' "$RUN_DIR/refdata.log" &&
      demo_fail "the reference data files changed after pnpm seed:demo; start again with: pnpm demo:reset --yes && pnpm demo:up && pnpm seed:demo"
    demo_fail "reference data failed; see .local/demo/refdata.log"
  fi
  echo "$checksum" >"$RUN_DIR/refdata.sha"
  demo_say "reference data applied (with the fake fixtures)"
fi

# 9. Local Keycloak settings: the identity jobs' client secret (generated on
#    realm import), so the worker runs MFA enrolment and login-policy sync,
#    and the realm's mail server set to the local Mailpit, so enrolment and
#    setup links arrive at http://localhost:8025 (not in realm-ivu.json,
#    which must not name a local mail sink).
node "$ROOT/scripts/local-demo/keycloak-local-setup.js"

# 10. The host processes, each once.
start_process() {
  local name="$1" dir="$2"
  shift 2
  if pid_alive "$RUN_DIR/$name.pid"; then
    demo_say "$name is already running"
    return 0
  fi
  # Only the process itself goes to the background (nohup and nice exec it,
  # so $! is its pid), detached from this script's output and input.
  (
    cd "$dir" || exit 1
    nohup nice "$@" >"$RUN_DIR/$name.log" 2>&1 </dev/null &
    write_pid "$RUN_DIR/$name.pid" $!
  )
}
api_env=(--env-file-if-exists=../../.env)
start_process api "$ROOT/apps/api" node "${api_env[@]}" \
  --import ./dist/platform/tracing/register.js dist/main.js
# No tracing preload for the worker: register.js parses the API's settings
# and removes the worker's own OpenFGA sync secret (tracing is off locally).
start_process worker "$ROOT/apps/api" node "${api_env[@]}" \
  --env-file-if-exists=../../.env.identity-jobs dist/worker.js
start_process web "$ROOT/apps/web" env \
  NEXT_PUBLIC_USE_MOCKS=false \
  NEXT_PUBLIC_API_BASE_URL="$(env_value NEXT_PUBLIC_API_BASE_URL)" \
  NEXT_PUBLIC_KEYCLOAK_ISSUER="$(env_value NEXT_PUBLIC_KEYCLOAK_ISSUER)" \
  NEXT_PUBLIC_FILES_UPLOAD_URL="$(env_value NEXT_PUBLIC_FILES_UPLOAD_URL)" \
  pnpm exec next dev --port 3100

api_port="$(env_value PORT)"
wait_http "http://127.0.0.1:${api_port:-3000}/health" 120 ||
  demo_fail "the API did not start; see .local/demo/api.log"
wait_http "http://localhost:3100/" 180 || demo_fail "the web app did not start; see .local/demo/web.log"
pid_alive "$RUN_DIR/worker.pid" || demo_fail "the worker stopped; see .local/demo/worker.log"

demo_say "ready: web http://localhost:3100 (real API), API http://localhost:${api_port:-3000},"
demo_say "Keycloak http://localhost:8180, mail http://localhost:8025. Logs: .local/demo/."
demo_say "next: pnpm seed:demo (fake demo data), then docs/runbooks/local-demo.md"
