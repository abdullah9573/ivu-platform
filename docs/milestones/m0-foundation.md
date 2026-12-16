# Milestone 0: Foundation

**Status:** Approved on 2026-12-14
**Milestone:** Phase 0, Foundation (`docs/architecture/01-tech-stack-and-architecture.md`, section 10)
**Done when:**
- A thin, working slice runs end to end locally (staging moved to Milestone 1, Q-2): a signed-in staff user creates a child tenant (for example a franchise under a country) through `POST /v1/tenants`, with the permission check, row-level security, audit entry, outbox event and idempotency all working.
- Automated cross-tenant negative tests pass for every endpoint and table built in this milestone (TEN-01, TEN-02).
- The audit hash chain is verified by a test and by a scheduled check (SEC-07).
- CI blocks merges on failing tests, type errors, critical security findings or committed secrets (SEC-13, NFR-07).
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
| 2 | CI pipeline | `ci/repo/pipeline` | GitHub Actions: lint, type check, unit and integration tests, CodeQL (SAST), dependency audit (SCA), gitleaks, SBOM (Syft). Required checks on `main`. | 1, Q-1 | A pull request with a failing test, a type error or a fake secret is blocked. |
| 3 | Local development stack | `chore/repo/local-dev-stack` | Docker Compose: PostgreSQL (newest major supported by Aurora) + pgvector, Valkey, Keycloak, OpenFGA, LocalStack (S3, SNS, SQS). One command to start. `.env.example` updated. | 1 | `pnpm dev:up` starts all services; health checks pass. |
| 4 | Threat model | `docs/security/threat-model` | STRIDE threat model for the foundation (identity, tenancy, audit, AI gateway boundary placeholder); data classification levels. | — | Reviewed by the user; top threats mapped to tasks or later milestones. |
| 5 | Core data model | `docs/data/core-data-model` | Conceptual data model for SRS §16 and §27 entities: which module owns each table, global vs tenant-owned, IDs, history rules. | — | Reviewed by the user; every later table in this milestone follows it. |
| **Wave 2: platform core** | | | | | |
| 6 | Config, logging, tracing | `feat/platform/observability-base` | Typed environment config (Zod, fail fast on bad config); pino logs with secret redaction; OpenTelemetry traces; correlation ID on every request and job (NFR-10). | 1 | A request's correlation ID appears in its logs and trace; missing config stops startup. |
| 7 | Database and migrations | `feat/db/drizzle-migrations` | Drizzle ORM setup, migration runner, separate DB roles (migration owner vs app role that does not own tables and has no `BYPASSRLS`; tenant tables use `FORCE ROW LEVEL SECURITY`), Testcontainers test harness. | 1, 3 | Migrations run up on a fresh database in tests; app role cannot bypass RLS.; a test proves the table owner is also blocked by RLS (FORCE). |
| 8 | Tenant hierarchy and row-level security | `feat/tenancy/rls-foundation` | `tenants` table (immutable ID, type: HQ / region / country / master franchise / franchise / centre, parent, jurisdiction, effective dates, `home_cell`); cycle and invalid-parent prevention (FMS-01); RLS policy pattern; per-transaction tenant context (`SET LOCAL`); reusable cross-tenant negative test kit. | 5, 7 | Tests prove: a tenant cannot read or write another tenant's rows; cycles and unauthorized child types are rejected. |
| 9 | Append-only audit log | `feat/audit/hash-chain-log` | `audit_events` table (actor, tenant, action, target, correlation ID, previous hash, hash); app role has insert-only rights; chain verification function and scheduled job; alert on break (SEC-07). | 5, 7 | Test: changing or deleting a row is refused; a tampered row is detected by the verifier. |
| 10 | Transactional outbox and idempotency | `feat/platform/outbox-idempotency` | `outbox` table written in the same transaction as business data; BullMQ publisher worker to SNS/SQS (LocalStack locally); idempotency-key table and NestJS interceptor for state-changing requests (SRS §19). | 6, 7 | Test: a replayed request with the same key returns the first result and creates nothing new; an event is published once after commit. |
| **Wave 3: identity and permissions** | | | | | |
| 11 | Sign-in with Keycloak | `feat/identity/oidc-auth` | Keycloak realm configuration as code (clients, roles, MFA required for privileged roles); NestJS guard verifying tokens via JWKS (jose); session revocation check (SEC-01). | 3, 6 | Tests: invalid, expired or revoked tokens get 401; privileged role without MFA is refused. |
| 12 | Persons, accounts and memberships | `feat/identity/memberships` | Global `persons` and `accounts`; tenant memberships with roles and effective dates; tenant scope resolved server-side from memberships, never from headers (TEN-01, TEN-04). | 8, 11 | Tests: forged tenant header is ignored; an expired membership loses access even with a live session. |
| 13 | Authorization model and policy guard | `feat/authz/openfga-model` | OpenFGA model for the tenant hierarchy, roles and time-bound delegations (conditions); model tests in CI; deny-by-default NestJS guard used on every route; tuple sync from memberships (SEC-02, FMS-09, TEN-05). | 12 | Model tests pass; a route without an explicit permission rule fails a CI check; horizontal and vertical escalation tests are denied. |
| 14 | API conventions and first slice | `feat/tenancy/tenant-api` | `/v1` routing; nestjs-zod validation and OpenAPI output; standard error shape (400/401/403/404/409/429); pagination; rate limits; `POST /v1/tenants` and `GET /v1/tenants/{id}` using tasks 8–13 together. | 8, 9, 10, 13 | End-to-end test of the "Done when" slice passes, including audit entry, outbox event, idempotent retry and cross-tenant denial. |
| **Wave 4: AWS staging** — moved to Milestone 1 (decided on 2026-12-14, Q-2: no AWS account yet). Kept here for reference. | | | | | |
| 15 | AWS accounts and base infrastructure | `build/infra/aws-foundation` | OpenTofu: AWS Organizations layout (security/log, dev, staging, prod, sandbox accounts), remote state, VPC, KMS keys, CloudTrail, GuardDuty, Security Hub. | 1, Q-2, Q-3 | `plan` is clean; accounts and baseline security services are live. |
| 16 | Staging environment and deploy | `build/infra/staging-deploy` | ECS Fargate (API + worker), Aurora PostgreSQL, ElastiCache for Valkey, S3, Secrets Manager, ALB + WAF, Keycloak and OpenFGA on ECS; CI deploys `main` to staging. | 2, 14, 15 | The "Done when" slice works on staging; secrets come only from Secrets Manager. |

**Waves can overlap:** inside a wave, tasks run in parallel. Tasks 4 and 5 can start on day one.

## Rules set in this milestone

- Every tenant-owned table has `tenant_id`, an RLS policy and `FORCE ROW LEVEL SECURITY`. The app database role never owns tables, never has `BYPASSRLS`, and is never a superuser or a member of `rds_superuser` or a table-owner role. Views over tenant tables use `security_invoker = true`. A CI test checks all of this.
- The tenant scope comes only from verified identity and server-side memberships.
- Every route needs an explicit permission rule; no rule means denied.
- Audit events are insert-only and hash-chained.
- Every state-changing endpoint accepts an idempotency key; events go through the outbox, never published directly.
- Every new endpoint and table ships with cross-tenant negative tests.

## Left for later

- S3 Object Lock export of the audit log and a SIEM (with production, Milestone 1 or 2).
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
