# CI pipeline

GitHub Actions workflow `.github/workflows/ci.yml` (Milestone 0, task 2). It runs on every pull request to `main`, every push to `main`, and nightly on `main` (03:17 UTC). A newer push to the same pull request cancels the older run.

The nightly run happens only in the main repository (`MuhammadAbdullah95/ivu-platform`): every job skips the scheduled run in any other copy, such as the private CI mirror `abdullah9573/ivu-platform`, to save that free plan's Actions minutes (decision 2026-12-22). Pull request and push runs are the same in every repository.

A second workflow, `.github/workflows/pr-title.yml`, checks the pull request title. It runs on pull requests to `main` when they are opened, edited, synchronized or reopened, so editing the title re-runs it without re-running CI.

## What runs

Each job is a separate status check. Its check name is the job name.

| Check | What it does | Fails when |
|---|---|---|
| `check` | Verifies the pnpm supply-chain settings, installs with `pnpm install --frozen-lockfile`, then runs format check, lint, type check, unit tests, integration tests (own step, 15-minute timeout: Testcontainers builds `docker/postgres`, applies every migration to a fresh database, diffs `apps/api/db/schema.snapshot.sql` and runs the role, RLS, guard and context tests), Squawk on the migrations through `scripts/ci/squawk-migrations.sh` (binary pinned by version and SHA-256; a second run with `apps/api/db/.squawk-no-transaction.toml` for no-transaction files, plus a self-test), integration tests without Testcontainers' Ryuk container (`TESTCONTAINERS_RYUK_DISABLED=true`: it is pulled by a movable tag and mounts the Docker socket; the global teardown stops the test container) and build (Turborepo, no remote cache). Also lints and tests the CI scripts, including the commit-msg and pr-title guardrail tests (`scripts/ci/guardrails.test.js`, which need `python3`). | A format or lint error, a type error, a failing test, a schema that differs from the committed snapshot, a Squawk finding, a failed build, a lockfile out of date, or a missing supply-chain setting. |
| `pr-title` | In `pr-title.yml`, pull requests only. Runs `guardrails.py pr-title` on the pull request title, passed through an environment variable (never placed in the script). The checker always comes from the base branch (`origin/<base>`), so a pull request cannot weaken the check it is judged by; there is no fallback to the pull request's copy. Branch commits are not checked in CI: squash merging keeps them off `main`, and the local `commit-msg` hook checks them. Rules: `docs/commit-messages.md`. | The title breaks the commit rules (over 66 characters included; git-made titles other than `Revert "..."` included), or the base branch's `guardrails.py` cannot be read or has no `pr-title` mode (fails closed). |
| `sast` | Semgrep Community Edition (static analysis, SAST) with the `p/default`, `p/typescript` and `p/nodejs` rule sets, in the `semgrep/semgrep` container pinned by digest. Metrics off. Inline `nosemgrep` comments are ignored (`--disable-nosem`). | Any finding. An accepted finding is excluded by rule ID in `ci.yml` (CODEOWNERS-reviewed), with the reason in a comment and the decision log. |
| `secrets` | gitleaks over the full git history. Inline `gitleaks:allow` comments are ignored. | Any secret is found in any commit. |
| `dependencies` | `pnpm audit --audit-level high` against `pnpm-lock.yaml` (SCA). | Any high or critical advisory, or the registry cannot be reached. |
| `accessibility` | Playwright with axe (milestone 1 task 38; approved in milestone 1 Decisions 10, Q-27): installs the Chromium headless shell that matches the locked Playwright version (`playwright install --with-deps --only-shell chromium`), then `pnpm test:e2e`, which starts the web development server with mock data on port 3199 and checks the critical journeys in `apps/web/e2e` against WCAG 2.2 AA on a desktop screen, a phone screen and with reduced motion. One worker, no retries. No backend and no secrets. Outside calls: the package registry, the Playwright browser download, the runner's system packages (`--with-deps`) and Google Fonts (`next/font/google` in the development server). | Any axe violation on a checked screen, a journey that cannot be completed, or the seeded-fault test no longer catching a known fault. |
| `sbom` | Syft writes an SPDX JSON software bill of materials from `pnpm-lock.yaml`. | Syft fails. The SBOM is kept as the workflow artifact `ivu-sbom.spdx.json`. |

Supporting rules:

- **Pinned actions.** Every action is pinned to a full commit SHA with the release in a comment. The gitleaks binary is pinned by version and SHA-256 checksum. To update, take the new release's commit SHA (or checksum) from the publisher and change the version comment too.
- **Least privilege.** The workflow token is read-only; no job gets more.
- **Versions.** Node.js from `.nvmrc`; pnpm from `packageManager` in `package.json`.
- **Supply-chain settings.** `scripts/ci/verify-supply-chain.js` uses an **allowlist**: `pnpm-workspace.yaml` may contain only `packages`, `minimumReleaseAge`, `minimumReleaseAgeStrict`, `blockExoticSubdeps`, `strictDepBuilds`, `engineStrict`, `trustPolicy`, `savePrefix`, `allowBuilds` and `overrides`; any other setting fails, including ones pnpm adds later. It requires `minimumReleaseAge` of at least 1440 minutes, the four booleans set to `true` and `trustPolicy: no-downgrade`; overrides may only pin registry version ranges. It fails closed on any YAML it cannot read (quoted or explicit keys, merge keys, anchors, aliases, tags, flow or block scalars, nested entries, tabs, lone carriage returns and other line-break or byte-order-mark characters). It also fails on a quote that is not closed on the same line, if the root `package.json` has a `pnpm`, `resolutions` or `overrides` field, or if `.pnpmfile.*`, `.npmrc`, `.gitleaks.toml`, `.gitleaksignore` or `.semgrepignore` exists in the repository root. Allowing anything new needs a recorded decision and a change to the script.
- **pnpm itself** is pinned with its SHA-512 hash in `packageManager`.
- **CODEOWNERS** (`.github/CODEOWNERS`) names the owner for CI, supply-chain and guardrail files. It takes effect when branch protection with code-owner review is turned on.
- **Dependabot** (`.github/dependabot.yml`): weekly grouped minor and patch updates for npm (pnpm) and GitHub Actions, with a 1-day cooldown. Its security alerts are the advisory feed for the 48-hour critical-patch target (architecture section 12, change 12).

## Local CI (while GitHub Actions is blocked)

`bash scripts/ci/local-ci.sh [--allow-docker-socket] [--allow-skip-integration] [--base <ref>] [--keep] [git-ref]` mirrors this workflow on a fresh clone of the committed ref (default `HEAD`; uncommitted changes are never included). It needs only Docker. Rules (decision log, 2026-12-18):

- **`ci.yml` is the source of truth.** The script runs exactly the `check` job's steps, in the same order and with the same commands, plus the `sast`, `secrets`, `dependencies` and `sbom` jobs. A `ci-drift` guard fails the run when the `check` steps in `ci.yml` no longer match the script. Local-only extras come on top and never replace a CI step: `ci-drift` and `scanner-config`.
- **Scanners first.** Semgrep, gitleaks and Syft run before any code from the ref, on the untouched clone mounted read-only; each fails if `git status --porcelain --ignored` is not empty. gitleaks scans the ref's history in a bare clone, so a `.gitleaks.toml` or `.gitleaksignore` from the ref is never read; a scan of zero commits fails. `scanner-config` fails when the ref adds or changes any scanner control file (`.gitleaksignore`, `.gitleaks.toml`, `.semgrepignore`, `.semgrep.yml`, `.semgrep/`, `.syft.yaml`) compared with `--base` (default `origin/main`); the owner reviews such a change by hand.
- **Pinned images, by digest:** Node.js 24 (`node:24-bookworm`; every Node step fails if its major version differs from `.nvmrc`), Semgrep 1.189.0 (the `sast` image), gitleaks 8.30.1, Syft 1.57.2 (the version `anchore/sbom-action` v0.24.4 bundles) and Debian bookworm-slim (to fetch Squawk, checked against `SQUAWK_SHA256`; the run fails if `SQUAWK_VERSION` or `SQUAWK_SHA256` is missing). Keep them in step with `ci.yml`.
- **No Docker socket by default.** Every Node step runs as the current user without the Docker socket. Only the integration test step mounts it (Testcontainers needs it), and only with `--allow-docker-socket`; the script prints a warning before that step. **Never use `--allow-docker-socket` on a branch you have not read:** the branch's code gets root power over the host.
- **Accessibility job:** runs after the `check` job (skipped if a check step failed), with the same commands as the `accessibility` job in `ci.yml`, in `NODE_IMG` without the Docker socket. Chromium's system libraries come from the fixed `CHROMIUM_LIBS` list, installed as root from Debian's archive before anything from the ref runs; the tests then run as the current user. `ci-drift` does not cover this job: keep it in step with `ci.yml` by hand.
- **A skipped step is never green.** Without `--allow-docker-socket` the integration tests show as `SKIPPED` and the script exits 3 (incomplete). With `--allow-skip-integration` the result reads "PASS WITH SKIPPED STEPS" and the script exits 4: still not a pass and not a merge gate.
- Exit code 0 only when every job passed and nothing was skipped; 1 means a job failed, 2 a setup error. Logs and the SBOM stay in the printed folder; the clones are removed unless `--keep` is given.

**Merge gate while GitHub Actions is blocked:** the owner or the lead agent reads the change, then reruns the script with `main`'s copy (for example `git show origin/main:scripts/ci/local-ci.sh > <file outside the repository>`, then `bash <that file> --allow-docker-socket <head-sha>` from the repository root) on the exact head commit of the pull request, and merges only on `RESULT: PASS`. The summary prints the full 40-character commit, which must match the pull request head. A summary pasted on the pull request is not evidence.

## Private CI mirror

While Actions is blocked here, the same `ci.yml` and `pr-title.yml` run for free on a private mirror, `abdullah9573/ivu-platform` (decision log, 2026-12-22). The mirror is a copy for running CI only: nothing is merged there, and its results do not replace the merge gate above until the owner decides so.

`.github/workflows/mirror-sync.yml` copies `main` and one branch from this repository into the mirror, then opens or updates a mirror pull request from that branch to `main`, so the normal `pull_request` CI runs. Its job has `if: github.repository == 'abdullah9573/ivu-platform'`, so it is skipped here. It never force-pushes: if the mirror's `main` or branch has commits this repository lacks, the push is refused and the run fails.

Trigger it and read the result (needs a token with access to the mirror):

```bash
GH_TOKEN=<mirror token> gh workflow run mirror-sync.yml -R abdullah9573/ivu-platform -f branch=<branch>
GH_TOKEN=<mirror token> gh run list -R abdullah9573/ivu-platform -L 5
GH_TOKEN=<mirror token> gh run view <run id> -R abdullah9573/ivu-platform --log-failed
```

The branch name must match `^[A-Za-z0-9._/-]+$`, must not be `main` and must not start with `-`. The mirror pull request's title is the branch head's commit subject.

**Workflow changes need the owner's read first.** Any workflow on any mirror branch can read the mirror's secrets, and a same-repository pull request runs without approval. So the sync refuses a branch whose own changes touch `.github/`. The owner reads that `.github/` diff at the branch head, then reruns with `-f allow_workflow_changes=true -f sha=<full commit the owner read>`; the sync refuses the run if the branch head has moved since. `sha` may also be given alone to pin any sync to one commit. Changes outside `.github/` cannot reach the secrets, because `ci.yml` and `pr-title.yml` reference none.

**Mirror results are the merge gate (owner decision, 2026-12-22).** A pull request merges only after the full CI passes on the mirror at its exact head commit. Because the mirror runs the branch's own `ci.yml`, a branch that changes `.github/` is merged only after the lead agent or the owner has read that diff (the sync already refuses such a branch without that read). Local CI stays available as a fallback when the mirror's free minutes run out.

**Secrets in the mirror** (Settings → Secrets and variables → Actions):

- `MAIN_REPO_TOKEN`: a fine-grained token created by the account that owns this repository (`MuhammadAbdullah95`; a fine-grained token reaches only its own account's repositories), for this repository only, with Contents: read and Metadata: read. It fetches `main` and the branch. If the mirror is ever compromised, revoke it at Settings → Developer settings → Fine-grained tokens of that account.
- `MIRROR_PUSH_TOKEN`: a fine-grained token created by `abdullah9573`, for the mirror only (Contents, Pull requests and Workflows: read and write; Metadata: read). It pushes and opens the pull request. The workflow's own `GITHUB_TOKEN` cannot do this: it may not push commits that change `.github/workflows/`, and a push or pull request it makes starts no `push` run and only approval-gated `pull_request` runs. The workflow's `GITHUB_TOKEN` itself is read-only.

Give both tokens a short expiry (for example 30 days) and renew them on purpose. If the mirror's plan ever offers environments for private repositories, move both secrets into an environment that only `main` may use.

**One-time setup:** `workflow_dispatch` works only once the workflow is on the mirror's default branch. After this workflow is merged here, the owner pushes this repository's `main` to the mirror's `main` once (a fast-forward, no force). From then on each sync keeps the mirror's `main` equal to this one.

## Local tests (owner decision 2026-12-24)

GitHub CI stays the final gate: it runs the full suite, with fresh Testcontainers, before merge. Locally (agents and developers) run only what a change touches, so parallel worktrees do not overload the machine:

- **Always:** `pnpm format:check`, `pnpm lint`, `pnpm check-types`.
- **Unit:** `pnpm test:changed`: the `test` task of each package changed since `origin/main` (and its dependents), with Vitest `--changed origin/main` and at most 4 workers.
- **Integration:** `pnpm test:integration:changed` (specs affected by the changes since `origin/main`; a change under `apps/api/db/`, `apps/api/refdata/` or `docker/postgres/` adds the migration, database-check, RLS and reference-data specs; when nothing is affected it says so and runs nothing) or `pnpm test:integration:changed apps/api/src/<path>.int.spec.ts ...` (named specs). It runs `scripts/test-integration-local.sh`, which:
  - waits for the machine-wide lock of `scripts/heavy-test.sh` (`~/.cache/heavy-test.lock`, shared by all projects; a dead owner's lock is taken over), so only one heavy test run is active at a time, under macOS background priority (`taskpolicy -b`, else `nice -n 15`);
  - starts the shared services if needed (`scripts/test-shared.sh up`; also `down` and `status`; `up` and `down` take the same lock): one PostgreSQL (data in memory), one Valkey, one OpenFGA and a fake token issuer from `docker/test-shared/compose.yaml`, on 127.0.0.1 ports 57432, 57379, 57080 and 57090. They stay up for the next run; a change to their files gives a fresh stack at the next `up`;
  - runs Vitest with `IVU_TEST_SHARED=1` and at most 4 workers (files still run one at a time). No container is started for the services: the run builds templates once per migration set and day (`ivu_template_<hash>`), copies its own `ivu_run_<pid>_<rand>` database and each scratch database it uses, uses its own OpenFGA stores, and drops or deletes them all at the end. The next run removes what a crashed run left (databases, test roles, Valkey keys, OpenFGA stores, labelled spec containers). Ryuk stays off, as in CI (review S5).
- **Never** run `pnpm test`, `pnpm test:integration` or the full suite locally; CI does that. Without `IVU_TEST_SHARED` the integration tests behave exactly as in CI.
- Roles are cluster-wide and outlive the run databases. A run stops when the roles changed since its templates were built (a run died mid-test), and a template build stops when the roles differ from `db/schema.snapshot.sql` (another branch's migrations). Then rebuild the server from scratch: `scripts/test-shared.sh down`, then `up`. A branch that changes roles and has not updated its snapshot yet sets `IVU_TEST_SHARED_ACCEPT_ROLES=1` for the run that updates it (`-u`).

## Reproduce locally

From the repository root, with Node.js 24 or newer and pnpm 12.23.0:

```sh
node scripts/ci/verify-supply-chain.js   # supply-chain settings
pnpm install --frozen-lockfile
pnpm format:check
pnpm lint && pnpm lint:scripts
pnpm check-types
pnpm test:unit && pnpm test:scripts
pnpm test:integration                    # needs Docker (Testcontainers)
SQUAWK=/path/to/squawk pnpm lint:sql    # needs squawk 2.75.0
pnpm build
pnpm --filter @ivu/web exec playwright install --only-shell chromium   # once per Playwright version
pnpm test:e2e                            # accessibility journeys (web dev server, mock data)
pnpm audit --audit-level high            # dependency audit
gitleaks git --redact --ignore-gitleaks-allow .   # needs gitleaks 8.30.1
semgrep scan --config p/default --config p/typescript --config p/nodejs \
  --error --metrics=off --exclude node_modules --exclude dist   # SAST
```

Not in CI or local CI: the academic RLS load test (`pnpm --filter @ivu/api test:load`, threat model Q-10, Milestone 1 task 8). It loads about 2 million rows and runs pgbench, so it is run on purpose: after a change to the academic policy, the scope view, the link table or an index of a kind `S` table, and before a release that adds a kind `S` or `M` table. It needs Docker, takes about 5 minutes and rewrites `apps/api/db/explain/academic-rls-load.md`; commit that file with the change.

Run `actionlint` locally on workflow changes if you have it (it is not run in CI). The SBOM upload runs only on GitHub.

## Required checks on `main`

**Not enforced yet** (owner decision, 2026-12-17): branch protection on a private repository needs GitHub Pro or a paid organization. Until then, the agent merges only after every check is green. When enforcement is turned on, set in the repository settings (Settings → Rules → Rulesets, or Branches → branch protection) for `main`:

1. Require a pull request before merging.
2. Require status checks to pass, and require branches to be up to date. Add the checks `check`, `pr-title`, `sast`, `secrets`, `dependencies`, `sbom` and `accessibility` (they appear in the list after the workflow has run once).
3. Require review from Code Owners (so `.github/CODEOWNERS` takes effect).
4. Block force pushes and deletion of `main`.

## Merging

The repository allows **squash merging only** (merge commits and rebase merging are off; set 2026-12-18). The merging agent:

1. Write the exact squash message to a file: the subject is the pull request title plus ` (#NN)`, then a blank line, then the body (why, wrapped at 72, `Refs: <task id>`, and `BREAKING CHANGE: <what breaks>` when the title has `!`).
2. Run `python3 .githooks/guardrails.py commit-msg <file>` on it, and stop if it fails.
3. Only then merge with exactly that message: `gh pr merge <NN> --squash --subject "<title> (#NN)" --body "<body>"`. Never let GitHub fill in the message: its default squash body joins the branch commit messages.

**To add a new required check:** add a job to `ci.yml` with a short, stable `name:`, merge it, let it run once, then add that name to the required checks. Renaming a job renames its check, so update the rule in the same change.

## Known limits

- **`pr-title` bootstrap:** the check reads `guardrails.py` from the base branch and fails closed when that copy has no `pr-title` mode. The pull request that adds the mode (PR #18) is therefore the one pull request it cannot pass; GitHub Actions is blocked by billing today anyway, and the check passes from the next pull request on, once the mode is on `main`. The merging step's local `guardrails.py commit-msg` run covers PR #18.
- **CodeQL** needs GitHub Code Security on private repositories (an organisation on the Team or Enterprise plan). Semgrep CE is used instead (decision 2026-12-17). Move to CodeQL if the repository moves to a paid organization.
- **Branch protection on a private repository** needs GitHub Pro, Team or Enterprise. Until it is on, a red check does not stop a manual merge; the nightly run on `main` catches anything that lands without a green run.
- **GitHub Actions minutes:** private repositories use paid minutes. If billing fails, GitHub does not start the jobs and every check shows as failed within seconds ("recent account payments have failed").
- **Semgrep rule sets are not pinned:** `p/default`, `p/typescript` and `p/nodejs` are fetched from the Semgrep registry on each run, so a new upstream rule can turn `main` red without a code change. Vendor the rules if this becomes noisy.
- **Not updated by Dependabot:** the Semgrep container digest, the gitleaks version and checksum, and the Squawk version and checksum. Review them by hand once a quarter.
