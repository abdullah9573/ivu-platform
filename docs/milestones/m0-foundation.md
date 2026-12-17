# Milestone 0: Foundation

**Status:** Approved on 2026-12-14
**Milestone:** Phase 0, Foundation (`docs/architecture/01-tech-stack-and-architecture.md`, section 10)
**Done when:**
- A thin, working slice runs end to end locally (staging moved to Milestone 1, Q-2): a signed-in HQ staff user creates a child tenant (for example a country under a region; franchise and centre tenants also need an approved application or centre request, built with the franchise module) through `POST /v1/tenants`, with the permission check, row-level security, audit entry, outbox event and idempotency all working.
- Automated cross-tenant negative tests pass for every endpoint and table built in this milestone (TEN-01, TEN-02).
- The audit hash chain is verified by a test and by a scheduled check (SEC-07).
- CI turns red on failing tests, type errors, critical security findings or committed secrets (SEC-13, NFR-07). Branch protection is deferred (decided 2026-12-17), so until it is on, "blocked" means the check is red and the agent does not merge.
- The threat model and the core data model are written and reviewed.

## Answer first

- **16 tasks in 4 waves.** No product features yet. This milestone builds the base that every later module stands on: repository, CI, local stack, database with tenant walls, audit, outbox, sign-in and permissions.
- **Rules before endpoints.** Tenant isolation, audit, outbox, sign-in and permissions (tasks 8–13) are built and tested before the first real endpoint (task 14).
- **Two tasks need outside access:** a GitHub repository (for CI and pull requests) and an AWS account (for staging). Without AWS, tasks 15 and 16 move to the next milestone; everything else runs locally.
- **Five questions** at the end. The first two block parts of this milestone.

## Tool choices

All main tools come from the approved architecture. This milestone adds only small libraries and tooling inside it:

| Need | Choice | Why | Alternative |
|---|---|---|---|
| Zod validation + OpenAPI docs in NestJS | **nestjs-zod** with `@nestjs/swagger` | One Zod schema gives runtime validation, types and OpenAPI (architecture: "Zod schemas → OpenAPI"). Supports Zod v4 through `z.toJSONSchema`. Actively maintained. | `@asteasolutions/zod-to-openapi` with hand-written pipes |
| OpenFGA client | **@openfga/sdk** (official JS SDK) | Official, typed, supports conditional tuples (needed for time-bound grants, FMS-09, TEN-05). | Calling the HTTP API directly |
| Token verification | **jose** | Standard JWT/JWKS library, no framework lock-in, works with Keycloak's JWKS endpoint. | `passport-jwt` |
| Logging | **pino** (via `nestjs-pino`) | Fast structured JSON logs, redaction of secret fields (NFR-10). | Winston |
| Tracing | **OpenTelemetry Node SDK** | Approved in architecture; carries correlation IDs. | — |
| Integration tests with a real database | **Testcontainers** | Required by `.claude/rules/tests.md` (no mocks of our own database code). | Docker Compose in CI |
| Test transform for NestJS | **SWC** (`@swc/core` + `unplugin-swc`) | NestJS dependency injection needs decorator metadata; esbuild (Vitest's default) does not emit it. Recommended by the NestJS docs. | ts-jest / Jest |
| Module boundaries | **eslint-plugin-boundaries** + **eslint-import-resolver-typescript** | Enforces "import a module only through its index.ts" and "modules never import the app shell" in CI. | dependency-cruiser |
| Runtime and package manager | **Node.js 24 LTS**, **pnpm 12.23.0** with exact versions and supply-chain settings in `pnpm-workspace.yaml` | Current LTS; reproducible installs; blocks freshly published versions. | npm / Yarn |
| Secret scanning in CI | **gitleaks** | Server-side secret scan recommended in `AGENTS.md` section 9. | GitHub push protection (use both if available) |

## Tasks

| # | Task | Branch | Delivers | Needs | Done when |
|---|---|---|---|---|---|
| **Wave 1: repository and base** | | | | | |
| 1 | Monorepo skeleton | `chore/repo/monorepo-skeleton` | pnpm workspaces + Turborepo; strict TypeScript config; ESLint (with module-boundary rules via eslint-plugin-boundaries: no deep imports between modules, modules never import the app shell) and Prettier; Vitest with SWC; `check-types` script; `apps/api` NestJS app (Fastify) with `/health`; `packages/` for shared config. | — | `pnpm install`, `pnpm build`, `pnpm test`, `pnpm check-types` all pass locally. |
| 2 | CI pipeline | `ci/repo/pipeline` | GitHub Actions: lint, type check, unit and integration tests, Semgrep CE (SAST; replaces CodeQL, decided 2026-12-17), dependency audit (SCA), gitleaks, SBOM (Syft). Required checks on `main`: deferred (decided 2026-12-17). | 1, Q-1 | A pull request with a failing test, a type error or a fake secret turns the matching check red (proven with throwaway pull requests). |
| 3 | Local development stack | `chore/repo/local-dev-stack` | Docker Compose for local development, split per service (ADR-009): `docker/compose.yaml` only `include`s `docker/<service>/compose.yaml` for PostgreSQL (newest major supported by Aurora, with pgvector, pg_partman 5.2+ and btree_gist, built from `docker/postgres/Dockerfile`), Valkey, Keycloak, OpenFGA and LocalStack (S3, SNS, SQS), each with its own config and init files. One command to start. `.env.example` updated. Ports on `127.0.0.1` only; no secrets in `docker/` (values from a git-ignored `.env`); images pinned by digest; PostgreSQL init creates only extensions, databases and the migrator login (application roles come from task 7 migrations). | 1 | `pnpm dev:up` starts all services; health checks pass. |
| 4 | Threat model | `docs/security/threat-model` | STRIDE threat model for the foundation (identity, tenancy, audit, AI gateway boundary placeholder); data classification levels. | — | Reviewed by the user; top threats mapped to tasks or later milestones. |
| 5 | Core data model | `docs/data/core-data-model` | Conceptual data model for SRS §16 and §27 entities: which module owns each table, global vs tenant-owned, IDs, history rules. | — | Reviewed by the user; every later table in this milestone follows it. |
| **Wave 2: platform core** | | | | | |
| 6 | Config, logging, tracing | `feat/platform/observability-base` | Typed environment config (Zod, fail fast on bad config); pino logs with secret redaction; OpenTelemetry traces; correlation ID on every request and job (NFR-10). Shared technical code in `apps/api/src/platform/` (ADR-009), with a lint rule that `platform/` never imports `modules/`. | 1 | A request's correlation ID appears in its logs and trace; missing config stops startup. A probe import from `platform/` into `modules/` fails lint. |
| 7 | Database and migrations | `feat/db/drizzle-migrations` | Drizzle ORM setup for typed queries; **SQL-first migrations** (drizzle-kit output is a reviewed draft) with a pre-deploy / post-deploy split, `lock_timeout` with retry, `NOT VALID` then `VALIDATE`; CI applies all migrations to a fresh database and diffs `pg_dump --schema-only` against a committed snapshot; Squawk on the SQL. Separate DB roles: migration owner, and one login role and pool per service (`app_api`, `app_api_hq`, `app_worker`, `app_outbox_relay`, `app_audit_sealer`, …) with writer and reader clients (role table in D17); none owns tables or has `BYPASSRLS`, checked for **every** login role; `app_migrator` never used at runtime. `app.uuidv7()` wrapper, or shim on an older major. RLS manifest check (every table listed with its D2 kind; RLS, `FORCE` and per-command policies, no `FOR ALL`; no write grants on scope-defining tables except their function owner; `SECURITY DEFINER` rules: `NOLOGIN` owner, fixed `search_path`, no `PUBLIC` execute; no grants on child partitions plus the scheduled grant check; `security_invoker` views). Test-time guard that fails on a statement or transaction touching two module schemas, **except** an `INSERT INTO audit.events`. The one helper that sets the transaction context, with its UUID-validation test. Phase 0 checks: pg_partman 5.2+ and `uuidv7()` on the chosen Aurora version. Testcontainers harness; add `"passThroughEnv": ["DOCKER_HOST", "TESTCONTAINERS_*"]` to the Turborepo `test` task and give integration tests their own CI step and timeout. (Database design v2: D1, D3, D9, D17, D20, D21.) | 1, 3 | Migrations run up on a fresh database in tests; schema snapshot matches; no login role can bypass RLS; a test proves the table owner is also blocked by RLS (FORCE); the cross-module guard fails a sample cross-schema query and passes a business write plus an audit insert. |
| 8 | Tenant hierarchy and row-level security | `feat/tenancy/rls-foundation` | `ref.countries`/`currencies`; `core.tenants` (immutable ID, type: HQ / region / country / master franchise / franchise / centre, jurisdiction, time zone, effective dates, `home_cell`) with **HQ as a real tenant row** and `app.hq_tenant_id()`; effective-dated `tenant_parents` and `tenant_closure`, written only by `core.create_tenant()` and `core.reparent_tenant()` (app roles have `SELECT` only); cycle and invalid-parent prevention under an advisory lock (FMS-01); `PRIMARY KEY (tenant_id, id)` and composite-FK template; per-command RLS policy template with `(SELECT …)` wrappers, `TO <role>` and `app_api_hq` write policies; `scope_all` set only under the D3 rules; `app` context functions; per-transaction tenant context (`SET LOCAL` or `set_config(…, true)`); pooler tests: pinning of both forms, and no context leak after rollback or error; the academic RLS policy (`student_id IN (SELECT … FROM app.scope_students)`) prototyped on fixture tables with recorded `EXPLAIN` plans; reusable cross-tenant negative test kit. (D3, D4, D13, D21.) | 5, 7 | Tests prove: a tenant cannot read or write another tenant's rows; no app role can write `core.tenants`, `tenant_parents` or `tenant_closure` directly; cycles (including two concurrent re-parents) and unauthorized child types are rejected; the context never survives a rolled-back transaction. |
| 9 | Append-only audit log | `feat/audit/hash-chain-log` | **Two-stage seal:** `audit.events` (partitioned by id, insert-only, OCSF-style fields: outcome incl. denied, session, auth method, on-behalf-of, request id, encrypted source IP and user agent; no raw personal data) written inside the business transaction without hashes (the guard's one allowed cross-schema write; `id`, `writer_xid` and `recorded_at` set only by defaults; plain `details` only for actions in `audit.detail_schemas`; a self-scope insert policy for student events on the HQ stream); one `audit` schema and sealer per database cluster; a sealer job that reads committed events below the `xid8` horizon, assigns a gap-free sequence per stream in `audit.chain_entries`, hashes a canonical serialization and writes signed, chained `audit.seals` (local fake signer), including empty-period seals; verifier job and alerts on a break and on any event unsealed after 10 minutes (SEC-07). S3 Object Lock anchors stay for later. (D12.) | 5, 7 | Test: changing or deleting an event or a seal is refused; an insert with a forged `writer_xid` or a back-dated `id` is refused; a tampered or deleted event is detected by the verifier; a rolled-back transaction leaves no sequence gap. |
| 10 | Transactional outbox and idempotency | `feat/platform/outbox-idempotency` | Per-module `outbox` (starting with `core.outbox`, partitioned by id, append-only, IDs-only payloads, `actor_id`, `id` and `writer_xid` set only by defaults) written in the same transaction as business data; relay that publishes in commit order using the `xid8` horizon and a stored cursor, to SNS/SQS (LocalStack locally); partition drop only when the cursor is past it; per-module `idempotency_keys` scoped by `(tenant_id, principal_id, key)` with a request hash and no response body, with self-scope policies for student rows under the HQ tenant (HQ is never in a student's tenant scope), plus the NestJS interceptor (SRS §19); `status_history` table pattern. (D13.) | 6, 7 | Test: a replayed request with the same key returns the first result and creates nothing new; the same key with a different body returns 422; an event from a transaction that commits late is still published once. |
| **Wave 3: identity and permissions** | | | | | |
| 11 | Sign-in with Keycloak | `feat/identity/oidc-auth` | Keycloak realm configuration as code (clients, roles, MFA required for privileged roles); NestJS guard verifying tokens via JWKS (jose); session revocation check (SEC-01). | 3, 6 | Tests: invalid, expired or revoked tokens get 401; privileged role without MFA is refused. |
| 12 | Persons, accounts and memberships | `feat/identity/memberships` | Global `persons` (keyed `identity_hmac`), encrypted `person_pii` with blind indexes behind a key-store interface (fake provider locally), and `accounts (idp_issuer, idp_subject)`; `person_tenant_links` for staff, written only by `core.apply_person_link()`; the RBAC catalog (`roles` with object scope, `permissions`, `role_permissions`, `role_grantability`, `role_conflicts`; kind `R`, loaded through `app_refdata_sync` as control-plane reference data) seeded with the starter roles (`docs/architecture/03-data-model.md` 4.5); **staff-only** memberships, created only by `core.accept_invitation()` (with `core.invitations`, accepted in the invitee's own session) or `core.create_staff_person()`, and `role_grants` with effective dates, `status`, approval and revocation fields, approval checks that fail on NULL, an approver ≠ grantee trigger and distinct break-glass approvers; `roles.allows_global_scope`; race-safe, scope-aware separation-of-duties check; `service_principals`; tenant scope resolved server-side from memberships, never from headers (TEN-01, TEN-04). (D14, D16.) | 8, 11 | Tests: forged tenant header is ignored; an expired membership loses access even with a live session; two concurrent conflicting grants cannot both succeed; a conflict through an inherited scope is refused; a grantee cannot approve their own grant; an approved grant without an approver is refused; a franchise admin cannot make another franchise's student visible to their tenant (direct membership insert, direct link call, accepting an invitation for someone else, or a forged source event are all refused, and `person_pii` stays hidden). |
| 13 | Authorization model and policy guard | `feat/authz/openfga-model` | OpenFGA model for the tenant hierarchy, roles, object-scoped grants and time-bound delegations (conditions), with tuples generated from `role_grants` and `role_permissions` through the outbox; hourly drift-check job with repair, recorded in `core.authz_sync_runs`; auth-context cache that expires at `min(60 s, earliest valid_to)`; denied checks written to the audit log; model tests in CI; deny-by-default NestJS guard used on every route (SEC-02, FMS-09, TEN-05). (D16.) | 12 | Model tests pass; a route without an explicit permission rule fails a CI check; horizontal and vertical escalation tests are denied; a revoked grant is denied within 60 seconds; injected drift is repaired. |
| 14 | API conventions and first slice | `feat/tenancy/tenant-api` | `/v1` routing; nestjs-zod validation and OpenAPI output; standard error shape (400/401/403/404/409/422/429); keyset pagination; rate limits; `POST /v1/tenants` (through `core.create_tenant()`) and `GET /v1/tenants/{id}` using tasks 8–13 together. | 8, 9, 10, 13 | End-to-end test of the "Done when" slice passes, including a sealed audit entry written in the same transaction, a relayed outbox event, idempotent retry (and 422 on a changed body) and cross-tenant denial. |
| **Wave 4: AWS staging** — moved to Milestone 1 (decided on 2026-12-14, Q-2: no AWS account yet). Kept here for reference. | | | | | |
| 15 | AWS accounts and base infrastructure | `build/infra/aws-foundation` | OpenTofu: AWS Organizations layout (security/log, dev, staging, prod, sandbox accounts), remote state, VPC, KMS keys, CloudTrail, GuardDuty, Security Hub. | 1, Q-2, Q-3 | `plan` is clean; accounts and baseline security services are live. |
| 16 | Staging environment and deploy | `build/infra/staging-deploy` | ECS Fargate (API + worker), Aurora PostgreSQL, ElastiCache for Valkey, S3, Secrets Manager, ALB + WAF, Keycloak and OpenFGA on ECS; CI deploys `main` to staging. | 2, 14, 15 | The "Done when" slice works on staging; secrets come only from Secrets Manager. |

**Waves can overlap:** inside a wave, tasks run in parallel. Tasks 4 and 5 can start on day one.

## Rules set in this milestone

- Every tenant-owned table has `tenant_id` (never NULL; HQ is a tenant) as the first column of its primary key, per-command RLS policies and `FORCE ROW LEVEL SECURITY`. No foreign keys across module schemas. **Every login role** (the role table in `docs/architecture/02-database-design.md` D17) never owns tables, never has `BYPASSRLS`, and is never a superuser or a member of `rds_superuser` or a table-owner role; `app_migrator` is never used at runtime. Views over tenant tables use `security_invoker = true`. Scope-defining tables are written only through their `SECURITY DEFINER` functions. A CI test checks all of this, and cross-tenant tests run as each login role.
- The only cross-schema write inside a business transaction is `INSERT INTO audit.events` (one `audit` schema and sealer per database cluster).
- The tenant scope comes only from verified identity and server-side memberships.
- Every route needs an explicit permission rule; no rule means denied.
- Audit events are insert-only and sealed into a signed hash chain by the sealer job; no raw personal data in audit, outbox or idempotency records.
- Every state-changing endpoint accepts an idempotency key scoped to the caller; events go through the module's own outbox, never published directly.
- Every new endpoint and table ships with cross-tenant negative tests.

## Left for later

- S3 Object Lock anchors for audit seals, pgaudit / Database Activity Streams, and a SIEM (with production, Milestone 1 or 2).
- Access review campaigns, the `privacy` schema and the rest of the v2 data model: built by the module tasks that need them (`docs/architecture/03-data-model.md` section 6).
- Rehearsal of moving a module to its own database (Milestone 1, staging).
- Production environment, disaster recovery drill and load tests.
- DAST (OWASP ZAP) against staging: added once staging has real endpoints (Milestone 1).
- Regional cell routing: only the `home_cell` field is added now.
- Frontend (Next.js) app: starts in Milestone 1 with the first portals.
- AI gateway: Milestone for Phase 2.

## Questions

| # | Question | Recommendation |
|---|---|---|
| Q-1 | Where will the GitHub repository live (organization and name)? Needed for CI, pull requests and the merge rule. | A private repository in your company's GitHub organization, for example `ivu-platform`. **Decided on 2026-12-14: a private repository in the user's GitHub organization. Updated on 2026-12-16: private `MuhammadAbdullah95/ivu-platform` on the user's personal account.** |
| Q-2 | Is there an AWS account (or AWS Organization) we can use now? | If yes, start wave 4 in parallel. If not, keep this milestone local and move tasks 15–16 to Milestone 1. **Decided on 2026-12-14: no AWS account yet. This milestone stays local; tasks 15–16 move to Milestone 1.** |
| Q-3 | Which AWS region for staging? (The production region depends on the first launch country, still open.) | Use the region closest to the first planned franchise country, and confirm Bedrock model availability there. If unknown, `eu-central-1` (Frankfurt) for staging only. **Decided on 2026-12-14: decide later, once AWS access exists.** |
| Q-4 | Keycloak in staging: self-host on ECS, or a managed Keycloak service? | Self-host on ECS for staging; decide production hosting in Milestone 1 based on team ops capacity. |
| Q-5 | How many engineers will work on this milestone? | Affects how many waves run in parallel, not the tasks. With 1–2 engineers expect about 8–10 weeks; with 4–6, about 5–6 weeks. |

## Decisions

| # | Decision | Date |
|---|---|---|
| 1 | Milestone 0 task list approved as written. | 2026-12-14 |
| 2 | GitHub: private repository in the user's organization (name to be confirmed). | 2026-12-14 |
| 3 | No AWS account yet: Milestone 0 runs locally; tasks 15–16 (AWS foundation, staging deploy) move to Milestone 1. | 2026-12-14 |
| 4 | Staging AWS region: decide later. | 2026-12-14 |
| 5 | GitHub repository: private `MuhammadAbdullah95/ivu-platform` (personal account). | 2026-12-16 |
| 6 | Stack amended (architecture section 12): Valkey instead of Redis, OpenTofu, newest Aurora PostgreSQL major, `FORCE ROW LEVEL SECURITY`, Drizzle 1.0 API only. | 2026-12-16 |
| 7 | Task 1 toolchain: Node.js 24 LTS, pnpm 12.23.0, exact versions, pnpm supply-chain settings, SWC for tests, eslint-plugin-boundaries. | 2026-12-16 |
| 8 | Tasks 7–14 follow database design v2 (approved). | 2026-12-17 |
| 9 | Folder structure (ADR-009): module first, then feature; `platform/` for shared technical code; local Compose split per service; one Dockerfile per app (the API Dockerfile is built with the staging deploy, task 16, moved to Milestone 1). | 2026-12-17 |

Tasks 3 and 7–14 were updated on 2026-12-17 to follow database design v2 (`docs/architecture/02-database-design.md`), including the fixes from its pre-merge review (`docs/architecture/04-database-review.md` section 4). The owner approved the v2 decisions (DB-1 to DB-21) on 2026-12-17, so they apply now.
