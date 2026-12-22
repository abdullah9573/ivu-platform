#!/usr/bin/env bash
# Jobs are functions called through run_job and trap, which ShellCheck cannot see.
# shellcheck disable=SC2329
#
# Local stand-in for .github/workflows/ci.yml while GitHub Actions cannot run
# (decision log 2026-12-17 and 2026-12-18). See docs/ci.md, "Local CI".
#
# Usage: bash scripts/ci/local-ci.sh [options] [git-ref]   (default ref: HEAD)
#
#   --allow-docker-socket     run the integration tests. They need the host
#                             Docker socket (Testcontainers), which gives the
#                             branch code root power over this machine. Use it
#                             only on a branch whose code you have read.
#   --allow-skip-integration  exit 4 instead of 3 when only the integration
#                             tests were skipped (they still show as SKIPPED).
#   --base <ref>              trusted base for the scanner-config guard
#                             (default: origin/main).
#   --keep                    keep the whole work folder, not only the logs.
#
# Order: the scanners (Semgrep, gitleaks, Syft) run first, on an untouched
# clone mounted read-only, before any code from the ref runs. Then the
# dependencies job and the `check` job steps, exactly as ci.yml runs them, in
# pinned containers as the current user and without the Docker socket. Only
# the integration test step gets the socket, and only with
# --allow-docker-socket. Last, the accessibility job (Playwright with axe):
# it installs the fixed CHROMIUM_LIBS Debian packages as root before any code
# from the ref runs, then runs the tests as the current user (setpriv), also
# without the Docker socket. Uncommitted changes are never included.
# Exit codes: 0 every job passed and nothing was skipped; 1 a job failed;
# 2 setup error; 3 integration tests skipped; 4 integration tests skipped and
# accepted with --allow-skip-integration (still not a full CI run).
set -uo pipefail

# Images, pinned by digest. Keep in step with ci.yml.
# Node.js: the major version must match .nvmrc (checked in every Node step).
NODE_IMG=node:24-bookworm@sha256:2eff7bfe375e165896a9398f15ec98647a1882909c9fb31fca16dd3e1dfe3624
# Same image as the ci.yml sast job.
SEMGREP_IMG=semgrep/semgrep:1.189.0@sha256:2408c330d17e5454690bb878ecbe48161ca20dca131c763128f0dc4b01e27d40
# Same version as the ci.yml secrets job (8.30.1, binary there).
GITLEAKS_IMG=ghcr.io/gitleaks/gitleaks:v8.30.1@sha256:c00b6bd0aeb3071cbcb79009cb16a60dd9e0a7c60e2be9ab65d25e6bc8abbb7f
# Syft v1.57.2 is the version anchore/sbom-action v0.24.4 (dfcb83b) bundles
# (src/SyftVersion.ts at that commit). Update both together.
SYFT_IMG=anchore/syft:v1.57.2@sha256:e97e20b6e6d1699c60296b66ab337941724f9bd06ac279d893eda89601fc4b2a
# System libraries of the Chromium headless shell for the accessibility job
# (Debian 12 names, from Playwright's own list for Chromium). They are
# installed as root from Debian's signed archive before any code from the ref
# runs; the tests then run as the current user.
CHROMIUM_LIBS='libnss3 libnspr4 libatk1.0-0 libatk-bridge2.0-0 libcups2 libdrm2
  libxkbcommon0 libxcomposite1 libxdamage1 libxfixes3 libxrandr2 libgbm1
  libasound2 libpango-1.0-0 libcairo2 libatspi2.0-0 libdbus-1-3 fonts-liberation'
# Only downloads and checks the Squawk binary for the migration lint step.
DEBIAN_IMG=debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e

# The `check` job of ci.yml: one entry per step, in its order, with the exact
# `run:` text. "|" marks the multi-line Squawk step, run by squawk_step below.
# The script fails if ci.yml no longer has exactly these steps.
CHECK_STEPS=(
  'supply-chain|node scripts/ci/verify-supply-chain.js'
  'install|pnpm install --frozen-lockfile'
  'format|pnpm format:check'
  'lint|pnpm lint && pnpm lint:scripts'
  'types|pnpm check-types'
  'unit-tests|pnpm test:unit && pnpm test:scripts'
  'integration-tests|pnpm test:integration'
  'squawk||'
  'build|pnpm build'
)
# Scanner control files: a ref that adds or changes one fails, because it
# could switch a scanner off. The owner reviews such a change by hand.
SCANNER_FILES=(':(glob)**/.gitleaksignore' ':(glob)**/.gitleaks.toml'
  ':(glob)**/.semgrepignore' ':(glob)**/.semgrep.yml' ':(glob)**/.semgrep.yaml'
  ':(glob)**/.semgrep/**' ':(glob)**/.syft.yaml' ':(glob)**/.syft/**')

ALLOW_SOCKET=0 ALLOW_SKIP=0 KEEP=0 BASE=origin/main REF=HEAD
while [ $# -gt 0 ]; do
  case "$1" in
    --allow-docker-socket) ALLOW_SOCKET=1 ;;
    --allow-skip-integration) ALLOW_SKIP=1 ;;
    --keep) KEEP=1 ;;
    --base) [ $# -ge 2 ] || { echo "--base needs a ref"; exit 2; }; BASE="$2"; shift ;;
    -*) echo "Unknown option: $1"; exit 2 ;;
    *) REF="$1" ;;
  esac
  shift
done

REPO="$(git rev-parse --show-toplevel)" || exit 2
SHA="$(git -C "$REPO" rev-parse --verify --end-of-options "$REF^{commit}")" || { echo "Unknown ref: $REF"; exit 2; }
BASE_SHA="$(git -C "$REPO" rev-parse --verify --end-of-options "$BASE^{commit}")" || { echo "Unknown base: $BASE"; exit 2; }
WORK="$(mktemp -d "${TMPDIR:-/tmp}/ivu-local-ci.XXXXXX")" || exit 2
LOGS="$WORK/logs"
SUMMARY="$LOGS/summary.txt"
mkdir -p "$LOGS" && : > "$SUMMARY"

cleanup() {
  if [ "$KEEP" = 1 ]; then echo "Work folder kept: $WORK"; return; fi
  # Keep only the logs (and the SBOM); remove the clones and node_modules.
  find "$WORK" -mindepth 1 -maxdepth 1 ! -name logs -exec rm -rf {} + 2>/dev/null
}
trap cleanup EXIT

if ! { git clone -q --no-local "$REPO" "$WORK/src" \
  && git -C "$WORK/src" -c advice.detachedHead=false checkout -q "$SHA" \
  && git clone -q --bare --no-local "$REPO" "$WORK/bare.git"; }; then
  echo "Clone failed"; exit 2
fi
SRC="$WORK/src"
cd "$SRC" || exit 2

say() { echo "$*" | tee -a "$SUMMARY"; }
say "local CI: $REF"
say "commit:   $SHA"
say "base:     $BASE ($BASE_SHA)"
say "started:  $(date -u +%FT%TZ)"

FAILED=0 SKIPPED=0
record() { # record <PASS|FAIL|SKIPPED> <job> [note]
  case "$1" in FAIL) FAILED=1 ;; SKIPPED) SKIPPED=1 ;; esac
  say "$1 $2${3:+ ($3)}"
}
run_job() { # run_job <job> <function> [args]
  local job="$1" log="$LOGS/${1//\//-}.log"; shift
  if ( "$@" ) > "$log" 2>&1; then record PASS "$job"; return 0; fi
  record FAIL "$job" "log: $log"; return 1
}

pristine() {
  local dirty
  dirty="$(git -C "$SRC" status --porcelain --ignored)"
  if [ -n "$dirty" ]; then echo "Clone is not pristine before a scanner:"; echo "$dirty"; return 1; fi
}

# Runs one command in the Node.js container as the current user, without the
# Docker socket. Mode ro mounts the clone read-only.
in_node() { # in_node <rw|ro> <command> [extra docker args...]
  local mode="$1" cmd="$2"; shift 2
  local mount="$SRC:/src"; [ "$mode" = ro ] && mount="$SRC:/src:ro"
  docker run --rm --user "$(id -u):$(id -g)" -v "$WORK/passwd:/etc/passwd:ro" -e HOME=/tmp/home -e CI=true \
    -e TURBO_TELEMETRY_DISABLED=1 -e COREPACK_ENABLE_DOWNLOAD_PROMPT=0 \
    -e npm_config_store_dir=/tmp/home/pnpm-store \
    "$@" -v "$mount" -w /src "$NODE_IMG" bash -ec '
      want="$(tr -d " v\r\n" < .nvmrc | cut -d. -f1)"
      have="$(node -p "process.versions.node.split(\".\")[0]")"
      [ "$want" = "$have" ] || { echo "Node.js $have in the image, .nvmrc wants $want: update NODE_IMG"; exit 1; }
      mkdir -p "$HOME/bin" && corepack enable --install-directory "$HOME/bin" >/dev/null
      export PATH="$HOME/bin:$PATH"
      node -v; eval "$1"' bash "$cmd"
}

# The current user needs a passwd entry in the Node.js container: Node's
# os.userInfo() (used by Testcontainers) fails without one.
node_passwd() {
  docker run --rm "$NODE_IMG" cat /etc/passwd > "$WORK/passwd" || return 1
  grep -q "^[^:]*:[^:]*:$(id -u):" "$WORK/passwd" \
    || echo "ci:x:$(id -u):$(id -g):local CI:/tmp/home:/bin/bash" >> "$WORK/passwd"
}

# --- Guards ------------------------------------------------------------------

ci_drift() {
  local want got
  want="$(for s in "${CHECK_STEPS[@]}"; do printf '%s\n' "${s#*|}"; done)"
  got="$(awk '/^  check:/{f=1;next} /^  [a-z]+:$/{f=0} f && /^ +run: /{sub(/^ +run: /,"");print}' .github/workflows/ci.yml)"
  if [ "$want" != "$got" ]; then
    echo "The check job in ci.yml no longer matches CHECK_STEPS in this script. Update the script."
    diff <(echo "$want") <(echo "$got"); return 1
  fi
  echo "ci.yml check steps match."
}

scanner_config() {
  local changed
  changed="$(git -C "$REPO" diff --name-only "$(git -C "$REPO" merge-base "$BASE_SHA" "$SHA")" "$SHA" -- "${SCANNER_FILES[@]}")"
  if [ -n "$changed" ]; then
    echo "This ref adds or changes scanner control files, which could switch a scanner off:"
    echo "$changed"
    echo "Local CI cannot pass it. The owner reviews such a change by hand."
    return 1
  fi
  echo "No scanner control file changed against $BASE."
}

# --- Scanners: untouched clone, read-only mounts, no branch code runs ----------

sast() {
  pristine || return 1
  docker run --rm -e HOME=/tmp -v "$SRC:/src:ro" -w /src "$SEMGREP_IMG" semgrep scan \
    --config p/default --config p/typescript --config p/nodejs \
    --error --metrics=off --disable-nosem --exclude node_modules --exclude dist \
    --exclude-rule package_managers.pnpm.pnpm-missing-minimum-release-age.pnpm-minimum-release-age \
    --exclude-rule package_managers.dependabot.dependabot-missing-cooldown.dependabot-missing-cooldown
}

# Scans the full history of the commit in a bare clone: there is no working
# tree, so no .gitleaks.toml or .gitleaksignore from the ref is read.
# A scan of zero commits (for example git refusing the repository) fails.
secrets() {
  pristine || return 1
  local out="$WORK/gitleaks.out"
  docker run --rm -e GIT_CONFIG_PARAMETERS="'safe.directory=*'" \
    -v "$WORK/bare.git:/repo:ro" "$GITLEAKS_IMG" \
    git --redact --ignore-gitleaks-allow --no-banner --verbose --exit-code 1 \
    --log-opts="$SHA" /repo > "$out" 2>&1
  local rc=$?
  cat "$out"
  [ "$rc" = 0 ] || return "$rc"
  if ! grep -Eq '[1-9][0-9]* commits scanned' "$out"; then
    echo "gitleaks scanned no commits: failing."; return 1
  fi
}

sbom() {
  pristine || return 1
  docker run --rm -v "$SRC:/src:ro" "$SYFT_IMG" dir:/src -o spdx-json > "$LOGS/ivu-sbom.spdx.json"
}

# --- Jobs that run code from the ref (no Docker socket) ----------------------

dependencies() {
  in_node ro 'node scripts/ci/verify-supply-chain.js && pnpm audit --audit-level high'
}

squawk_step() {
  local v h
  v=$(awk '/SQUAWK_VERSION:/ {print $2}' .github/workflows/ci.yml)
  h=$(awk '/SQUAWK_SHA256:/ {print $2}' .github/workflows/ci.yml)
  if [ -z "$v" ] || [ -z "$h" ]; then
    echo "SQUAWK_VERSION or SQUAWK_SHA256 is missing from ci.yml: cannot lint migrations."; return 1
  fi
  docker run --rm --platform linux/amd64 -e V="$v" -e H="$h" -v "$SRC:/src:ro" -w /src "$DEBIAN_IMG" bash -ec '
    apt-get -qq update >/dev/null && apt-get -qq install -y curl ca-certificates >/dev/null
    curl --proto =https --tlsv1.2 -fsSL --retry 3 -o /usr/local/bin/squawk \
      "https://github.com/sbdchd/squawk/releases/download/v${V}/squawk-linux-x64"
    echo "${H}  /usr/local/bin/squawk" | sha256sum --check --strict
    chmod +x /usr/local/bin/squawk
    /usr/local/bin/squawk --version
    SQUAWK=/usr/local/bin/squawk bash scripts/ci/squawk-migrations.sh'
}

# The only step with the Docker socket: Testcontainers starts PostgreSQL.
integration_step() {
  local sock_gid
  sock_gid="$(docker run --rm -v /var/run/docker.sock:/var/run/docker.sock "$NODE_IMG" stat -c %g /var/run/docker.sock)" || return 1
  in_node rw "$1" --group-add "$sock_gid" -v /var/run/docker.sock:/var/run/docker.sock \
    -e TESTCONTAINERS_RYUK_DISABLED=true -e TESTCONTAINERS_HOST_OVERRIDE=host.docker.internal \
    --add-host=host.docker.internal:host-gateway
}

check_job() {
  local entry name cmd broken=0
  for entry in "${CHECK_STEPS[@]}"; do
    name="check/${entry%%|*}"; cmd="${entry#*|}"
    if [ "$broken" = 1 ]; then record SKIPPED "$name" "an earlier check step failed"; continue; fi
    case "$name" in
      check/squawk) run_job "$name" squawk_step || broken=1 ;;
      check/integration-tests)
        if [ "$ALLOW_SOCKET" = 1 ]; then
          say "WARNING: $name runs code from $SHA with the host Docker socket, which is root power over this machine."
          run_job "$name" integration_step "$cmd" || broken=1
        else
          record SKIPPED "$name" "needs --allow-docker-socket; not a pass"
        fi ;;
      *) run_job "$name" in_node rw "$cmd" || broken=1 ;;
    esac
  done
}

# The accessibility job of ci.yml (milestone 1 task 38): Playwright with axe
# against the development server with mock data. Same commands as ci.yml,
# except that the system libraries come from CHROMIUM_LIBS (ci.yml lets
# Playwright install them on the runner). Runs after the check job, which
# installed the dependencies in the clone. No Docker socket.
accessibility() {
  # Runs as the current user, as every other Node step (the Node.js check of in_node).
  local tests='
    want="$(tr -d " v\r\n" < .nvmrc | cut -d. -f1)"
    have="$(node -p "process.versions.node.split(\".\")[0]")"
    [ "$want" = "$have" ] || { echo "Node.js $have in the image, .nvmrc wants $want: update NODE_IMG"; exit 1; }
    mkdir -p "$HOME/bin" && corepack enable --install-directory "$HOME/bin" >/dev/null
    export PATH="$HOME/bin:$PATH"
    pnpm --filter @ivu/web exec playwright install --only-shell chromium
    pnpm test:e2e'
  docker run --rm --security-opt no-new-privileges -v "$WORK/passwd:/etc/passwd:ro" -e LIBS="$CHROMIUM_LIBS" \
    -e U="$(id -u)" -e G="$(id -g)" -e HOME=/tmp/home -e CI=true \
    -e TURBO_TELEMETRY_DISABLED=1 -e COREPACK_ENABLE_DOWNLOAD_PROMPT=0 \
    -e npm_config_store_dir=/tmp/home/pnpm-store \
    -v "$SRC:/src" -w /src "$NODE_IMG" bash -ec '
      # As root: Debian packages only, before anything from the ref runs.
      apt-get -qq update >/dev/null
      # shellcheck disable=SC2086
      apt-get -qq install -y --no-install-recommends $LIBS >/dev/null
      mkdir -p "$HOME" && chown "$U:$G" "$HOME"
      exec setpriv --reuid="$U" --regid="$G" --clear-groups bash -ec "$1"' bash "$tests"
}

# --- Run ---------------------------------------------------------------------

node_passwd || { echo "Cannot read /etc/passwd from $NODE_IMG"; exit 2; }
run_job ci-drift ci_drift
run_job scanner-config scanner_config
run_job sast sast
run_job secrets secrets
run_job sbom sbom
run_job dependencies dependencies
check_job
if grep -q '^FAIL check/' "$SUMMARY"; then
  record SKIPPED accessibility "the check job failed"
else
  run_job accessibility accessibility
fi

say "finished: $(date -u +%FT%TZ)"
say "commit:   $SHA"
say "Logs: $LOGS"
if [ "$FAILED" = 1 ]; then say "RESULT: FAIL"; exit 1; fi
if [ "$SKIPPED" = 1 ] && [ "$ALLOW_SKIP" = 0 ]; then
  say "RESULT: INCOMPLETE (integration tests skipped; rerun with --allow-docker-socket, or pass --allow-skip-integration to accept)"
  exit 3
fi
if [ "$SKIPPED" = 1 ]; then say "RESULT: PASS WITH SKIPPED STEPS (not a full CI run)"; exit 4; fi
say "RESULT: PASS"
exit 0
