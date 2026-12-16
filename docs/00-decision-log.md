# Decision log

Every decision, dated, newest at the bottom. Add a line the moment a decision is made.

| Date | Decision |
|---|---|
| 2026-12-14 | Project started with the `dev-workflow` setup. Name: IVU (Imperial Virtual University). Purpose: AI-native university platform (Campus, Learning and Franchise Management) for worldwide franchises. |
| 2026-12-14 | Stack: not decided yet. Phase is Discovery; no product code or dependencies until the stack is approved. Draft proposal stays in `docs/architecture/01-tech-stack-and-architecture.md` as Proposed. |
| 2026-12-14 | Language rule: English-only files; other languages allowed only in `locales/`. |
| 2026-12-14 | Merging: the agent merges its own pull request after both reviewer agents report no open findings and CI passes. |
| 2026-12-14 | Plugin marketplace: `MuhammadAbdullah95/claude-setup`, pinned to tag `v0.2.1`. |
| 2026-12-14 | Architecture approved: `docs/architecture/01-tech-stack-and-architecture.md` with ADR-001 to ADR-008 accepted (AWS, NestJS modular monolith, PostgreSQL + RLS, Keycloak + OpenFGA, AI gateway Bedrock-first, TypeScript AI services). Discovery ends; Phase 0 (Foundation) begins with milestone planning. |
| 2026-12-14 | Milestone 0 (Foundation) task list approved: `docs/milestones/m0-foundation.md`. |
| 2026-12-14 | GitHub: the code goes in a private repository in the user's GitHub organization; the organization and repository name are still to be confirmed. |
| 2026-12-14 | No AWS account yet, so Milestone 0 runs locally only; AWS foundation and staging deploy (tasks 15–16) move to Milestone 1. Staging region is decided later. |
| 2026-12-16 | GitHub repository: private `MuhammadAbdullah95/ivu-platform` (the user's personal account, not an organization; can be transferred to an organization later). The SRS `.docx` is committed as the source of requirement IDs. |
| 2026-12-16 | All 17 stack changes from the research reports accepted (`docs/research/reports/`), recorded in architecture section 12. Reason: late-2026 research on alternatives and market adoption. Key changes: Valkey, OpenTofu, Drizzle 1.0 API only, FORCE RLS rules, Claude Platform on AWS as second Claude path, Next.js thin-layer and security rules. |
| 2026-12-16 | UI kit: shadcn/ui on Base UI + Tailwind CSS replaces MUI + MUI X. Reason: no UI code yet, strongest developer sentiment, no per-app licence, design tokens shareable with React Native. |
| 2026-12-16 | No Urdu translation is needed, so the Urdu RTL spike for the UI kit is dropped. |
| 2026-12-16 | First launch country and AWS region: decide later. |
| 2026-12-16 | Toolchain for Milestone 0 task 1: Node.js 24 LTS as the runtime baseline (`.nvmrc`, `engines`); pnpm 12.23.0; exact dependency versions (`savePrefix: '='`); pnpm supply-chain settings written in `pnpm-workspace.yaml` (`minimumReleaseAge: 1440`, `minimumReleaseAgeStrict: true`, `blockExoticSubdeps: true`, `strictDepBuilds: true`) with no exceptions. Reason: reproducible installs and protection against freshly published malicious versions. |
| 2026-12-16 | Test transform: SWC (`@swc/core` + `unplugin-swc`) for Vitest, because NestJS dependency injection needs decorator metadata and esbuild does not emit it. `@swc/core` is the only package allowed to run install scripts (`allowBuilds`). |
| 2026-12-16 | Module boundaries enforced by `eslint-plugin-boundaries` (with `eslint-import-resolver-typescript`): other code imports a module only through its `index.ts`, and modules never import the app shell. |
| 2026-12-16 | Clarification: dropping the Urdu RTL spike does not drop right-to-left support. It stays an SRS requirement (REG-03) and is checked on shadcn/ui + Base UI when Arabic or another RTL language is added. |
| 2026-12-16 | Security review of the stack changes tightened four accepted rules (architecture section 12): Claude Platform on AWS is a tutoring-only fallback, never for tenants whose residency needs AWS-only or non-US processing, and needs zero data retention plus a data processing agreement first; Langfuse traces are masked, tenant-tagged, regional and access-limited; the Next.js 48-hour patch clock has a defined start and owner; RLS rules also exclude superusers and owner-role members and require `security_invoker` views, checked in CI. |
| 2026-12-17 | Money is stored as `bigint` minor units (the smallest currency unit) plus a currency code; exchange rates are `numeric(20,10)` (database design DB-5). Reason: exact, fast, industry standard. Replaces the earlier `numeric` + decimal-library plan. |
| 2026-12-17 | Node.js 24 minimum is enforced (pnpm `engineStrict: true`), so installs on older Node fail instead of warning. Applied in Milestone 0 task 2. |
| 2026-12-17 | Database design v2 approved (DB-1 to DB-4, DB-6 to DB-21 as recommended in `docs/architecture/02-database-design.md` section 8), after a four-part review recorded in `docs/architecture/04-database-review.md`. |
| 2026-12-17 | After a student transfers, the old franchise has no access to the academic records it delivered once the link closes; it keeps only its own finance records (DM-6). |
| 2026-12-17 | Default franchise royalty basis: net cash received (tuition collected minus refunds), as in the SRS settlement example; an agreement may state another basis. |
| 2026-12-17 | Working exam answers are kept for the appeal window + 30 days, then dropped; the submission package in S3 is the permanent copy (DM-7). |
| 2026-12-17 | Royalty basis clarified: "net cash received" means tuition collected minus refunds and lost chargebacks (disputes lost); taxes collected (VAT, sales tax) are excluded from the base because they are not revenue (SRS example: "before taxes"). `royalty_rules.basis` defaults to `net_receipts`; an agreement may override it. |
| 2026-12-17 | Audit across database clusters: one `audit` schema and one sealer per cluster, one stream per tenant per cluster. `INSERT INTO audit.events` is the single cross-schema write allowed inside a business transaction, and the cross-module guard (Milestone 0 task 7) allows exactly this. |
| 2026-12-17 | The role catalog (`core.roles`, `permissions`, `role_permissions`, `role_grantability`, `role_conflicts`, `sod_rules`) is HQ-defined reference data: authored in the control plane, synced to every cell as kind `R` and written there only by `app_refdata_sync`. Role grants (`core.role_grants`) stay per cell and tenant-owned. |
