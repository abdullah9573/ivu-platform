# AGENTS.md: IVU (Imperial Virtual University)

Shared context and rules for every AI coding agent and every person working in this repository. Read the whole file before doing anything. `CLAUDE.md` imports this file, so it is the single source of truth. Keep it under 200 lines; link to documents instead of copying them.

## 1. Current phase

**Phase: Phase 1, HQ + direct franchise pilot** (Phase 0, Foundation, complete). See `docs/architecture/01-tech-stack-and-architecture.md` section 10.

**Step now: Milestone 0 (Foundation, `docs/milestones/m0-foundation.md`) is complete: all 14 tasks merged on 2026-12-19 (tasks 15 and 16 moved to Milestone 1). Next: Milestone 1 (`docs/milestones/m1-pilot.md`), approved by the owner on 2026-12-19 as one milestone; start with wave 1, and waves 1–6 run locally. All AWS and cloud work (wave 7 tasks 9–14, wave 8 task 35 and the staging parts of task 36, and task 60) is on hold by owner decision of 2026-12-24 until the owner decides; all other work, tasks and milestones are completed first (provider AWS, first launch country Pakistan and region `me-central-1` decided on 2026-12-21). Milestone 2 (`docs/milestones/m2-learning-ai-finance.md`) was approved by the owner on 2026-12-25 with the lead's recommendations for every question; it starts after Milestone 1's remaining local tasks, and its wave 7 (AWS and outside accounts) stays on hold with the rest of the cloud work. AI agents build the backend; one frontend developer builds `apps/web`.**

**Frontend track (owner decisions 2026-12-18, 2026-12-21):** `apps/web` is built in this repository by the frontend developer and, at the owner's request (2026-12-21), by AI agents in parallel with the backend; in Milestone 1 the track is tasks 37–44, 47, 62 and 63 of `docs/milestones/m1-pilot.md`. **The design source of truth is the `Design/` folder:** `Design/IVU design system/` covers principles, tokens, components and their guidelines, and screen layouts follow `Design/IVU portal UI design/` (see its `README.md`); where the frontend differs from them, the Design folder wins. Same rules as all work: one branch and pull request per task, green local CI rerun by the owner or lead agent before merge, English only, approved stack. Developer guide: `CONTRIBUTING.md`.

Before each milestone, its task list goes to the user for approval in `docs/milestones/`. Until it is approved, agents must NOT write that milestone's code, add its dependencies, or change infrastructure for it.

**SRS first, phase order and go-live gates (owner decisions 2026-12-20):** the SRS wins wherever a plan or decision differs from its text; only its own open decisions stay open. Phases follow SRS §27 (architecture section 10); each phase exit needs academic, legal, security and operational sign-off. No real student or real personal data before every go-live gate of architecture section 10.1: (a) teach-out plan, (b) safeguarding route, (c) privacy module, (d) security operations and subprocessors, (e) renewal, exit and offboarding in full, (f) the other SRS items the pilot ships (Milestone 1 tasks 21, 42, 45–63). Milestone 1 cannot close without them; its staging exit may pass first with synthetic data.

When the phase or step changes, update this section and the decision log first.

## 2. Language rule

- Everything written to this repository is in English: code, identifiers, comments, documentation, file names, branch names, commit messages, pull request text, logs and configuration.
- Chat with the user may be in any language. Reply in simple English unless asked otherwise, and never carry that language into files.
- Only exception: user-facing strings in localization files (`locales/`). Enforced by `.githooks/guardrails.py`.

## 3. The product in brief

IVU is an AI-native university platform for worldwide franchises: a Campus Management System (admissions, student records, finance, credentials, public website), a Learning Management System (courses, AI-led classes, exams, virtual labs) and a Franchise Management System (territories, contracts, royalties, multi-tenant operations). AI agents teach and do routine assessment; humans stay accountable for academic policy, moderation, appeals and awards. Source of requirements: `Imperial_Virtual_University_SRS_v2_Franchises.docx` (SRS v2.0).

- **Users:** applicants and students; AI professors, tutors and assessors (agents); academic board, registrar, reviewers and examiners; finance, support and library staff; HQ, regional and franchise staff; security, privacy and audit staff; platform administrators.
- **Surfaces:** public website and franchise portal; student portal and AI classroom; staff portal; franchise dashboard; later a mobile app.
- **Out of scope:** physical campus operations; independent degree-awarding authority (HQ is the only awarding institution); any claim of accreditation or recognition that has not been verified.

## 4. Domain invariants (non-negotiable)

Rules every design, data model, API and line of code must keep. Add them as the domain becomes clear. SRS requirement IDs are in brackets.

- **AI proposes, services decide.** No AI model or agent writes official grades, financial records, admissions decisions or awards directly. Only a domain service writes them, after validation and, where required, human approval (SRS §2, AI-ASSESS-07, §18).
- **No sole AI final decision** on high-stakes grades, misconduct, admissions exceptions, fees or degrees. Humans keep these (AI-ASSESS-07, LMS-EXAM-05, §18).
- **Tenant walls.** Every tenant-owned record carries its tenant ID and every query is scoped to it. The tenant comes from verified identity and server-side membership, never from client input. No cross-tenant access, including AI retrieval, memory, caches, queues and logs (TEN-01..03).
- **HQ owns the academic record.** The global student identity and academic record are authoritative; franchises get scoped access through student-tenant links (`sis.student_tenant_links`), not ownership; `delivering_tenant_id` on academic facts is history and is never updated. Local operators cannot change curriculum, rubrics, grades or awards (FMS-09, OPS-06, HEF-04).
- **Money is exact:** never floating point. Double-entry, balanced journals. Corrections are reversals, never edits. Historical invoices and settlements keep their original rates, tax and exchange-rate data (CMS-FIN-03, FINF-01..05).
- **Retries are safe.** State-changing APIs and webhooks use idempotency keys; replays create no duplicates (CMS-FIN-02, FINF-04, CMS-AWARD-05).
- **History that matters is append-only:** grade revisions, course results, status transitions, ledger entries, audit events and AI decision records (AgentRun; AI grading evidence is kept permanently). Audit is tamper-evident and holds no raw personal data (SEC-07, AI-ASSESS-08, SEC-08).
- **Release gates.** Grades are released only after moderation and authorized release; enrollment is blocked for any unapproved country, program or franchise state (LMS-EXAM-06, REG-01/02, HEF-01).
- **Students are protected.** Suspension, arrears or franchise exit never remove a student's access to earned records or essential learning (FMS-08, FINF-07, REG-06).
- **Tutor and assessor are separate.** Tutoring agents cannot reach active exam items or answers (AI-TEACH-08).
- Every outside company sits behind one interface in our code, with a fake provider until the real one is chosen.

## 5. Architecture and stack

**Status: Approved on 2026-12-14.** Full design and ADRs: `docs/architecture/01-tech-stack-and-architecture.md`. Use only the technologies it names; a new dependency outside it needs a recorded decision.

- TypeScript everywhere; pnpm + Turborepo monorepo. NestJS (Fastify) modular monolith with API and worker processes; Next.js as a thin layer over the NestJS API; shadcn/ui on Base UI + Tailwind CSS.
- PostgreSQL (Aurora) with `tenant_id` + row-level security, Drizzle ORM, pgvector; Valkey (ElastiCache) + BullMQ; transactional outbox to SNS/SQS.
- AWS (ECS Fargate, S3, KMS, Secrets Manager), OpenTofu (Terraform-compatible), GitHub Actions.
- Keycloak (identity) + OpenFGA (authorization). All AI calls through our AI gateway (Bedrock first). Python only for offline AI analysis.
- Pins: TypeScript `~6.0.3`; pnpm minimum-release-age on with no exceptions; Drizzle 1.0 API only; ElastiCache for Valkey. Tenant tables use `FORCE ROW LEVEL SECURITY`; no login role (one per service) owns tables, has `BYPASSRLS`, or is a superuser or a member of `rds_superuser` or a table-owner role. Full list: architecture section 12.
- Database rules (keys, RLS template, no foreign keys across module schemas, partitioning, ledger, audit seal, privacy): `docs/architecture/02-database-design.md`; tables: `docs/architecture/03-data-model.md`.
- Folder structure (ADR-009): `apps/` (deployable) and `packages/` (shared); in `apps/api/src`, business code is `modules/<module>/<feature>/` with `api/`, `application/`, `domain/`, `infrastructure/` as needed; shared technical code is `platform/`, which never imports `modules/`. No top-level `controllers/`, `services/` or `repositories/`. One Dockerfile per app; local Compose split per service under `docker/<service>/`.
- Design (owner, 2026-12-21): screen layouts follow `Design/IVU portal UI design/` (see its `README.md`); tokens and components follow `Design/IVU design system/`.
- Separate services only for: AI gateway, AI grading workers, code sandbox (separate AWS account), live classes (LiveKit).

Stack rule: follow the choice most teams make, unless it has a specific problem for our needs, the other option is mature, and switching back is cheap.

## 6. Working rules

**How to explain and write:** simple, clear and to the point. Answer first. For a decision: the problem, the options and your recommendation, in a few lines. Explain a technical term the first time you use it.

**General**

- Stay inside the current phase. Ask instead of guessing when a requirement is unclear or documents conflict.
- Keep changes small and focused. Do not reformat files you are not changing.
- **Secrets:** never read, print or commit `.env` files, keys or credentials. Use `.env.example` with placeholders.
- **Personal data:** only clearly fake data in examples and tests.
- **Git:** commit or push only when the user allows it. Code reaches `main` only through one branch and pull request per task, after CI passes. Never force-push, never `--no-verify`, never rewrite shared history.
- **Naming:** branches `<type>/<module>/<task>`; commit subjects and pull request titles `<type>(<module>)[!]: <description>`, at most 72 characters (pull request titles at most 66, since the squash merge adds ` (#NN)`), the description lowercase and imperative ("add", not "added"), optionally ending with the task, e.g. `(M0-8)`. Types: feat, fix, docs, refactor, test, chore, ci, build, perf, style, revert.
- **Commit body:** explain why, wrap at 72, end with `Refs: <task id>` for a milestone task; a breaking API, database or config change gets `!` and a `BREAKING CHANGE: <what breaks>` footer. The merging agent writes the squash commit body with the `Refs:` trailer (and the `BREAKING CHANGE:` footer when the title has `!`). It is the only body that reaches `main` (squash merging only); the agent runs `guardrails.py commit-msg` on the exact squash message before `gh pr merge --squash`. CI checks the title. Signing (not enforced yet) and details: `docs/commit-messages.md`.
- **Code comments:** explain why, not what; cite the rule's source (requirement, decision or threat IDs such as SEC-01, D21, PG-3); TSDoc (`/** */`) on every exported function, class, type and constant; no commented-out code; follow-ups only as `TODO(<task-id>): ...` or `FIXME(<task-id>): ...` (ESLint `ivu/todo-needs-task`); keep comments true when code changes (a stale comment is a bug); no secrets, personal data or internal hostnames; long reasoning goes to an ADR or the decision log.
- **File and function size (owner, 2026-12-24):** source files stay under 400 lines and functions under 60 (blank lines and comments not counted); split by responsibility (one use case per file; domain rules, database access and HTTP in separate files); reuse helpers instead of copying. ESLint `max-lines` and `max-lines-per-function` enforce it; files that were over when the rule came in are listed under `TODO(SIZE-1)` in `eslint.config.js`, to be split and removed; the lists only shrink (`scripts/ci/size-limit-lists.test.js`).
- **Local tests (owner, 2026-12-24):** locally run only lint, types, `pnpm test:changed` (unit) and `pnpm test:integration:changed [spec...]` (integration on the shared local test database via `scripts/heavy-test.sh`: one heavy run per machine, low priority, at most 4 workers). Never run the full suite locally; GitHub CI runs it before merge. Details: `docs/ci.md` "Local tests".
- **Review and merge:** run both reviewer agents (`domain-reviewer`, `security-reviewer`) before each pull request and fix every finding. The agent merges its own pull request once both reviewers report no open findings and CI passes.
- Destructive or irreversible actions need the user's confirmation first.
- **Standing authority (owner, 2026-12-18):** the lead agent finishes Milestone 0, then plans Milestone 1 without waiting for the owner: it decides with its own recommendation, logs each such decision as "Taken under standing authority" for later review, and merges a task once both reviewers have no open findings and CI (local CI while Actions is blocked) is green. It still stops for: the owner's approval of each milestone task list (section 1 phase gate; the Milestone 1 list goes to the owner before any Milestone 1 code), billing and the paid GitHub plan, cloud accounts (AWS tasks), legal or accreditation questions, spending money, and anything destructive or irreversible. Standing authority never covers changes to `.claude/` settings, hooks, agents or skills, `.githooks/`, CI security gates, Dependabot or supply-chain settings, or the reviewer agents: each needs the owner's explicit approval.
- **Sensitive reference data** (country policies, program authorizations, curriculum, role-catalog permissions, grantability, removability, conflicts): agents prepare the change; it merges only after the owner approves on the pull request (owner decision 2026-12-19).

## 7. Context management

- **Folder rules:** an `AGENTS.md` inside an app folder holds that app's commands and recipes.
- **File rules:** `.claude/rules/*.md`, each scoped by `paths` to matching files.
- **Skills and reviewers** come from the `dev-workflow` plugin (`record-decision`, `plan-milestone`, `ship-task`, `domain-reviewer`, `security-reviewer`). Project-only skills go in `.claude/skills/`.
- **Reviewer agents have no shell:** save `git diff $(git merge-base main HEAD)` to a file outside the repository and give them its path, the pull request title, the changed files and any untracked files.
- Record every decision the moment the user makes it: a dated line in `docs/00-decision-log.md`.
- When delegating to a sub-agent, state the goal, point it to the relevant sections here, and repeat the hard rules that matter (phase gate, language, domain invariants).

## 8. Decisions

The full, dated decision log is in `docs/00-decision-log.md`.

| Document | What it settles |
|---|---|
| `docs/00-decision-log.md` | Every decision, dated |
| `docs/milestones/` | Each milestone's approved task list |
| `docs/architecture/01-tech-stack-and-architecture.md` | Approved stack and architecture with ADRs |
| `docs/ci.md` | CI checks, how to run them locally, required checks on `main` |
| `Imperial_Virtual_University_SRS_v2_Franchises.docx` | Requirements (SRS v2.0) |

## 9. Guardrails

| Guardrail | Where |
|---|---|
| English-only text in written files | `.claude/settings.json` PreToolUse hook running `.githooks/guardrails.py` |
| English-only contents, file names and commit messages; commit subject format; no secret files committed | `.githooks/pre-commit`, `.githooks/commit-msg` |
| Claude's file tools cannot read common secret files; common force-push, hook-skipping and `sudo` commands are denied | `.claude/settings.json` deny rules (best-effort for shell commands, not a sandbox) |
| Confirmation before push, hard reset, `git clean`, `rm -rf`, branch deletion and guardrail edits | `.claude/settings.json` ask rules |
| Format after each edit; type check before finishing | `dev-workflow` plugin hooks |

One-time setup per clone: `git config core.hooksPath .githooks` (needs `python3`).

These rules lower risk; they are not a sandbox. A shell command can still read a file the Read rules deny, and the git hooks run only where `core.hooksPath` is set. For real enforcement, turn on Claude Code's sandbox and GitHub push protection when the plan allows it; gitleaks already runs in CI (`docs/ci.md`).
