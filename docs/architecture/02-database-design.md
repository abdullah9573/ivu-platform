# IVU Database Design and Scaling Plan

**Status:** Approved v2 (2026-12-17) · **Date:** 2026-12-17 · **Milestone:** M0, task 5 (core data model)
**Builds on:** `docs/architecture/01-tech-stack-and-architecture.md` (ADR-002, section 12) and SRS §16 and §27.
**Companion documents:** `03-data-model.md` (tables, columns, ERDs) and `04-database-review.md` (every review finding and what happened to it).

This document holds the **rules and the scaling plan**. Table and column details live only in 03.

---

## Answer first

- **The direction of v1 stays:** UUIDv7 keys, one schema per module, money as whole minor units, append-only facts, files out of rows, partitioned big tables, HQ owns the academic record, Keycloak holds credentials.
- **v2 fixes what a four-part review found** (`docs/research/research_notes/IVU database design review/`). The biggest changes:
  1. **Partitioned tables are partitioned by their UUIDv7 `id`**, so `PRIMARY KEY (id)` is legal. No foreign key ever points into a partitioned table (D10).
  2. **Tenant-owned tables use `PRIMARY KEY (tenant_id, id)`.** HQ is a real tenant row. `tenant_id` is never NULL (D1, D2).
  3. **No foreign keys across schemas at all**, `core` included. Cross-module joins and cross-module transactions are blocked by a test guard. Every module has its own outbox (D9).
  4. **Academic access comes from one table, `sis.student_tenant_links`.** `delivering_tenant_id` is an immutable historical fact and is never updated (D4).
  5. **Audit is sealed in two stages:** cheap inserts in the business transaction, then one sealer job builds a signed hash chain. No lock in the write path, no personal data in the log (D12).
  6. **A real ledger:** accounts per currency, per-currency balance, explicit FX, accounting periods, deferred tuition revenue, refunds, credit notes and reconciliation (D6).
  7. **New `privacy` schema:** consent, data-subject requests, retention, legal holds, keyed hashes and a key store outside the main database backups (D14).
  8. **The academic record layer the standards expect:** course results, grade schemes, sections, typed sessions, holds, degree-audit rules, LTI (03 §2).
- **Growth still follows a step-by-step path** (section 2). Step 5 is now honest: a siloed franchise takes its own operational data; the HQ academic record stays in the cell.
- **Two data streams never go into the main database:** raw learning-activity events and long-term AI history.
- **All decisions are approved** (section 8): DB-1 to DB-21 on 2026-12-17, plus DM-6, DM-7, the royalty default and its clarification, and the per-cluster audit rule (Decisions table at the end).
- **A pre-merge review (PR #3) tightened the write paths:** per-command policies, protected scope tables, `SECURITY DEFINER` rules, named roles for every writer, and the audit exception to the cross-module guard. Every fix is traced in `04-database-review.md` section 4.

---

## 1. How big will the data get?

Assumptions: year 3 has about 100 franchises and 200,000 active students. These are planning estimates, not commitments.

| Data | Rough volume per year | Where it lives | Why |
|---|---|---|---|
| Students, staff, franchises, programs, courses, sections | Thousands to a few hundred thousand rows | Main database | Small, relational, needs strong consistency |
| Enrollments and section memberships | ~2 million each | Main database | Core academic record |
| Course result revisions | ~3 million | Main database, permanent | Source of transcripts and GPA |
| Submissions and grade revisions | ~20M submissions, ~40M revisions | Main database (rows), permanent; files in S3 | Exact, append-only, auditable |
| Grade criterion scores | ~150 million | Main database, narrow table, permanent | Rubric evidence per revision |
| Grading evidence (AI grading metadata) | ~20 million | Main database, **permanent**; payloads in S3 with Object Lock | AI-ASSESS-08 reconstruction, years later |
| Ledger lines | ~15 million (5M entries) | Main database, **never partitioned** | Money: exact and double-entry |
| Security audit events | ~100–300 million | Main database, partitioned by month; sealed; archived to S3 Object Lock | Tamper-evident, kept for years |
| Business status history | ~20 million | Main database, one table per module | Timelines and effective dates |
| Outbox events (all modules) | ~50–100 million, kept for days | One outbox per module, partitioned by day | Dropped once fully published |
| AI calls (AgentRun) | **~1 billion** | Metadata row, partitioned by month, **13 months hot**; payloads in S3; older history in the analytics store | The largest table by far |
| Exam answers (working state) | ~250 million rows; peak ~133 writes/s | Latest answer per item, partitioned by month of the attempt; dropped **appeal window + 30 days** after the attempt month (DM-7), once the drop conditions in D10 hold; the submission package in S3 is the permanent copy | Must never be lost during the exam (NFR-05) |
| Learning progress (resume position) | ~100 million live rows | Hash-partitioned by student | The Open edX lesson: per-student state becomes huge |
| Learning-activity events (xAPI) | **~5–10 billion** | **Not in the main database.** Analytics store | Analytics, not transactions |

**What this means:** the main database stays in the low terabytes for years. That is comfortable for one Aurora cluster per cell.

---

## 2. The scaling path

Each step is taken only when its trigger appears. The design rules in section 3 keep each step cheap.

| Step | What we do | Trigger | Why it is cheap when we get there |
|---|---|---|---|
| **0. Launch** | One Aurora cluster per cell: one writer, one reader, Multi-AZ, a connection pooler. Big tables partitioned. Analytics through change data capture (CDC). | — | — |
| **1. Read replicas** | Route reports, dashboards and the catalog to readers. Writes and read-your-own-write screens stay on the writer. | Writer CPU above ~60% at peak, or slow reports | The app has `writer` and `reader` clients from day one (D21) |
| **2. Bigger instance** | Scale the writer up. | Writer still busy after step 1 | Minutes of failover; no code change |
| **3. Move a module out** | Give a heavy module its own cluster. Candidates: `ai` first, then `classroom` and `assessment`. | One module causes most of the load or storage | No cross-schema foreign keys, no cross-module joins or transactions, an outbox and idempotency table per module (D9). The move uses logical replication with a rehearsed runbook (D20). The scope tables that its policies read (D4: `sis.student_tenant_links`, `core.person_tenant_links`, and for `classroom` also `sis.section_memberships` and `sis.section_staff`) are replicated read-only into the new cluster. The new cluster gets its **own `audit` schema and sealer** (one stream per tenant per cluster, D12), so audit inserts stay in the same transaction as the business write |
| **4. New regional cell** | A full copy of the stack in another region, for residency or size. | Data residency law, or one cell too big | `home_cell` on every tenant; no cross-cell joins; globally unique IDs; reference data pushed from the control plane (D23) |
| **5. Move a big franchise out (silo)** | A large master franchise gets its own cluster for its **tenant-owned modules**: franchise operations, leads, its finance books, services, notifications. **The academic record stays in the HQ cell.** The siloed franchise reads academic data through the academic API, scoped by `sis.student_tenant_links`, as today. | One tenant over ~20–30% of a cell's load, or a contract requiring dedicated storage | Every tenant-owned row has `PRIMARY KEY (tenant_id, id)`, so its data exports by key. Academic data is keyed by student, not tenant, and HQ owns it; splitting it per franchise would break transfers (OPS-06). If the contract requires the academic record in a dedicated place, use step 4 instead: a new cell, where the cell-transfer job moves each student's **whole** record (D23) |
| **6. Sharding (not planned)** | Spread one module across many writers. | Only if one writer is maxed out after steps 1–5 | Shard keys are known: `tenant_id` for tenant-owned data, `student_id` for academic data. Placement must use a **hash** of the key, because UUIDv7 is time-ordered and range placement would send every new row to one shard. Known cost: franchise screens over academic data ("all students of franchise X") become scatter-gather queries, so they must move to the warehouse or a per-tenant projection first. Module schemas do not help sharding; they are a different split. Aurora Limitless still has blockers (no triggers, no Global Database, no cross-shard uniqueness) |

**What the case studies say:** Figma, GitLab, Notion, Shopify and Slack all split by module or table group first, then by tenant or key, with pods or cells for isolation. Every one of them had to block cross-group joins and transactions with tooling, not only drop foreign keys. Details and links: `04-database-review.md` section 3.

---

## 3. Design rules (the decisions)

### D1. IDs and primary keys
- **Every surrogate key is a UUIDv7:** 128 bits, globally unique, time-ordered. Every default is written as `DEFAULT app.uuidv7()`, never the built-in name directly. On PostgreSQL 18 or later, `app.uuidv7()` is a thin SQL wrapper around the built-in `uuidv7()`; on an older major it is a PL/pgSQL shim that builds the same RFC 9562 layout (48-bit Unix milliseconds, version 7, random bits). The local PostgreSQL major is **pinned to the chosen Aurora major** (M0 task 3), so local and cloud run the same function. A test checks the version nibble and the time order of 10,000 generated ids.
- **Why:** no clashes between cells or after a tenant moves; no central sequence; inserts go to the end of the index like a sequence. **Caution:** a UUIDv7 reveals its creation time to the millisecond. IDs that leave the system where that matters (applications, attempts, credentials) use separate public codes, such as `verification_code`.
- **Primary key forms.** One rule per kind of table (kinds are defined in D2):

| Table kind | Primary key | Foreign keys from children |
|---|---|---|
| Global reference and HQ-operational (`R`, `G`) | `PRIMARY KEY (id)` (or a natural code such as `currency`) | `REFERENCES parent (id)` |
| Tenant-owned (`T`) | **`PRIMARY KEY (tenant_id, id)`** | Composite `(tenant_id, parent_id) REFERENCES parent (tenant_id, id)`. No extra `UNIQUE (tenant_id, id)` is needed |
| Student-keyed academic (`S`) | `PRIMARY KEY (id)` plus `UNIQUE (student_id, id)` on parents that children reference | Composite `(student_id, parent_id) REFERENCES parent (student_id, id)`. The unique index also serves "by student" reads, so it is not an extra cost |
| Partitioned | `PRIMARY KEY (id)`, or `(tenant_id, id)` if tenant-owned. The partition key is `id` (D10) | **None.** No foreign key may point into a partitioned table |
| Narrow, very large child tables | A natural composite key, no surrogate `id`. Example: `grade_criterion_scores (grade_revision_id, rubric_criterion_id)` | — |

- **Human-readable numbers are separate columns:**
  - **Student number:** one HQ series per cell, from a native sequence plus a check digit, for example `IVU-27-4F7K2Q`. It never encodes a franchise, because a student can transfer. Gaps are allowed.
  - **Invoice and credit-note numbers:** gap-free, per issuing tenant, per document type and per year. Allocated **at issue time only**, never at draft (D13).
  - **Application numbers:** a sequence; gaps allowed.
- **Rejected:** `bigint` sequences (clash across cells, leak volumes) and UUIDv4 (slower inserts, bigger indexes).

### D2. Three kinds of data, each with a clear owner and key

| Kind | Code | Examples | Owner | Isolation key |
|---|---|---|---|---|
| **Tenant-owned operational data** | `T` | Leads, centres, rooms, staff memberships, finance books, settlements, tickets, campaigns | The tenant (a franchise, a centre, or HQ itself) | `tenant_id`, part of the primary key |
| **HQ-owned academic data** | `S` | Student, enrollment, attempt, submission, grade revision, course result, award | HQ, the awarding institution (FMS-09, OPS-06, HEF-04) | `student_id`; access through `sis.student_tenant_links` (D4) |
| **Global data** | `R` / `G` | `R`: countries, currencies, curriculum versions, tax codes, privacy purposes. `G`: HQ-operational rows with no personal data and no exam content, such as course offerings, sections and assessment definitions | HQ | None. No tenant column and no RLS. `R` tables are read-only for app roles. `G` tables are controlled by table grants |

**RLS manifest kinds.** Every table in a module schema has exactly one kind in the CI manifest (D3). The three kinds above cover most tables; the rest need their own kind because their checks differ. 03 uses only these codes.

| Code | Kind | Examples | Required checks (CI fails otherwise) |
|---|---|---|---|
| `R` | Global reference | `ref.*`, `curriculum.*`, the role catalog (`core.roles`, `permissions`, `role_permissions`, `role_grantability`, `role_conflicts`, `sod_rules`), `credentials.achievements`, `compliance.country_policies`, `compliance.program_authorizations`, `franchise.territories`, `finance.exchange_rates` | No RLS needed. App roles have `SELECT` only. The **only** writer is `app_refdata_sync` (see below); no other role has `INSERT`, `UPDATE`, `DELETE` or `TRUNCATE` |
| `G` | Global HQ-operational, no personal data, no exam content | `sis.course_offerings`, `sis.sections`, `assessment.assessments`, `ai.agent_configs` | No column classified `pii`, `sensitive` or `exam_content` (D18). Write grants only to the roles named in the manifest |
| `Gr` | Global registry with RLS | `core.tenants` | RLS and `FORCE`; app roles have `SELECT` policies only; writes only through the `SECURITY DEFINER` functions named in the manifest (D3, D13) |
| `Gx` | Restricted exam content | `assessment.items`, `item_versions`, `delivery_items`, `assessment_secure.item_keys` | No grant at all to `app_api`, `app_ai_tutor`, `app_reporting` or `app_worker`. Read only by the roles in the manifest (`app_api_hq` for authors, `app_scoring`, `app_ai_grader` for keys). Students get items only through `assessment.serve_attempt_items()` (03 §2.19). A CI test connects as each excluded role and expects `permission denied` |
| `C` | Section-scoped shared data | `classroom.posts`, `classroom.recordings` | RLS and `FORCE`; policies through `app.scope_sections` (D4); no `FOR ALL` policy; an index leads with `section_id`. Template: `apps/api/db/templates/section-scoped-table.sql` (Milestone 2 task 13) |
| `T` | Tenant-owned | Leads, invoices, tickets | D3 rules: `tenant_id` first in PK and indexes (one exception, below), RLS, `FORCE`, per-command policies |
| `S` | Student-keyed academic | Attempts, grade revisions, course results | RLS, `FORCE`, the academic policy (D4), an index leading with `student_id` |
| `H` | HQ-owned with a handling tenant | `admissions.applications` and its children | RLS, `FORCE`; policies for self, `handling_tenant_id = ANY(...)`, and `app_api_hq`; children use `IN (parent)` policies |
| `M` | Mixed tenant and student | `ai.agent_runs`, `ai.conversations`, `ai.agent_run_citations`, `ai.tool_calls` | RLS, `FORCE`; the DM-6 policy form `(student_id IS NULL AND tenant_id = ANY(...)) OR student_id = ANY ((SELECT array_agg(…) FROM app.scope_students …)::uuid[])` (D4). A policy that grants access on `tenant_id` alone for a row with a `student_id` fails the check |
| `Pn` | Person-keyed | `core.person_pii`, `core.person_identifiers`, `notifications.preferences` | RLS, `FORCE`; self, `app_api_hq`, or `core.person_tenant_links` |

The manifest also carries a **`scope_defining`** flag for the four tables that decide what other policies let through: `sis.student_tenant_links`, `core.person_tenant_links`, `core.tenant_parents` and `core.tenant_closure`. For these, CI asserts that no role except their function owner role (D3, "Protected write paths") has `INSERT`, `UPDATE`, `DELETE` or `TRUNCATE`.

- **Who writes `R` tables.** HQ edits curriculum, achievements, country policies, program authorizations, territories and exchange rates, but never through the cell's app roles. These are authored in the **control plane** (D23): curriculum and achievements in its authoring service, with review and approval there; rates by its rates job. The control plane pushes approved, immutable rows into every cell through one login role, **`app_refdata_sync`**, which has write grants on `R` tables only and no grant on any `G`, `T`, `S`, `H`, `M`, `C` or `Pn` table. It is subject to the same role checks as every login role (D17). This must be in place before the curriculum module is built.
- **HQ is a real tenant row** (`core.tenants.type = 'hq'`). HQ's own books, files, audit stream and content use the HQ tenant's id.
- **`tenant_id` is never NULL anywhere.** "Shared with all tenants" is an explicit column, for example `content_chunks.visibility = 'all_tenants'`, never a NULL.
- **Person-keyed data** (`core.person_pii`, identifiers, notification preferences) is scoped by person through `core.person_tenant_links` (D14).

### D3. Tenant walls inside the database
- **Every tenant-owned table:** `tenant_id NOT NULL`, first column of the primary key, RLS enabled **and forced**, at least one policy, and every index leads with `tenant_id`. The only exception is the relay index `(writer_xid, id)` of each module's outbox: the relay is its only reader, across tenants, in exactly that order, and app roles have no `SELECT` on the outbox (decision log 2026-12-19; the RLS manifest lists it in `tenantKeyExceptions`, and a unit test allows it only there: a new module's outbox adds its entry to that test with a decision-log row).
- **The database refuses cross-tenant pointers** through composite foreign keys (D1), even if application code has a bug. One recorded exception (decision log 2026-12-21, Milestone 1 task 18): finance invoices, invoice lines and student awards name their fee version by `(fee_tenant_id, id)`, because the HQ book bills a franchise's approved local tuition (DM-2, M1 Q-8); a guard trigger allows only the book's own fees, or a franchise's from the HQ book.
- **Policy template.** Context values are read once per statement through `(SELECT …)` wrappers, so PostgreSQL evaluates them as an InitPlan and can use the index (Supabase measured 170 ms → under 0.1 ms with the index, and up to 170,000 ms → 16 ms with the wrapper). Every policy names its role with `TO`. **Policies are per command** (`FOR SELECT`, `FOR INSERT`, `FOR UPDATE`, `FOR DELETE`); `FOR ALL` is not used, so a read rule can never become a write rule by accident. A table gets a `DELETE` policy only if the manifest says it allows deletes (almost none do, D8).

```sql
-- Context functions (schema app): read transaction-local settings, never client input.
CREATE FUNCTION app.tenant_ids() RETURNS uuid[] LANGUAGE sql STABLE
  AS $$ SELECT coalesce(nullif(current_setting('app.tenant_ids', true), ''), '{}')::uuid[] $$;
CREATE FUNCTION app.person_id() RETURNS uuid LANGUAGE sql STABLE
  AS $$ SELECT nullif(current_setting('app.person_id', true), '')::uuid $$;
-- As built in M0 task 8: true only in an app_api_hq session, so a hand-set
-- value in any other role's session gives no all-tenant scope.
CREATE FUNCTION app.scope_all() RETURNS boolean LANGUAGE sql STABLE PARALLEL SAFE
  RETURN coalesce(pg_catalog.current_setting('app.scope_all', true), '') = 'on'
         AND SESSION_USER = 'app_api_hq'::name;
-- The cell's HQ tenant id. Created by the cell's first migration with the id as a literal;
-- the HQ row never changes id, so the function is IMMUTABLE and usable in CHECK constraints.
CREATE FUNCTION app.hq_tenant_id() RETURNS uuid LANGUAGE sql IMMUTABLE
  AS $$ SELECT '<cell HQ tenant uuid>'::uuid $$;

-- Tenant-owned table
ALTER TABLE admissions.leads ENABLE ROW LEVEL SECURITY;
ALTER TABLE admissions.leads FORCE ROW LEVEL SECURITY;
CREATE POLICY t_select ON admissions.leads FOR SELECT TO app_api
  USING      (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY t_insert ON admissions.leads FOR INSERT TO app_api
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY t_update ON admissions.leads FOR UPDATE TO app_api
  USING      (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]))
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
-- HQ scope: the same commands for app_api_hq, gated by scope_all (a one-time filter, no per-row cost)
CREATE POLICY hq_select ON admissions.leads FOR SELECT TO app_api_hq
  USING      ((SELECT app.scope_all()));
CREATE POLICY hq_insert ON admissions.leads FOR INSERT TO app_api_hq
  WITH CHECK ((SELECT app.scope_all()));
CREATE POLICY hq_update ON admissions.leads FOR UPDATE TO app_api_hq
  USING      ((SELECT app.scope_all()))
  WITH CHECK ((SELECT app.scope_all()));
GRANT SELECT, INSERT, UPDATE ON admissions.leads TO app_api, app_api_hq;   -- no DELETE, no TRUNCATE
```

  The composite tenant foreign keys (D1) still stop an `app_api_hq` write from pointing a child at another tenant's parent. A table that HQ only reads gets the `hq_select` policy alone.

- **HQ scope without giant arrays.** A caller whose effective scope is every tenant runs on a separate login role and pool, `app_api_hq`, with `app.scope_all = 'on'`. Everyone else runs on `app_api` with an explicit `uuid[]` of tenant IDs (their subtree from `core.tenant_closure`). RLS is the coarse wall; OpenFGA still decides each action, including purpose-bound HQ access to franchise data (TEN-05).
- **When `scope_all` may be set.** The data layer sets `app.scope_all = 'on'` (and so uses the `app_api_hq` pool) only when **all** of these hold, and writes an audit event each time:
  1. the route's permission is marked `requires_global_scope` in code (most routes are not);
  2. the caller holds an active, approved grant on the **HQ tenant** with **no object scope** (`scope_object_id IS NULL`), on a role with `inherits_down = true` **and** `allows_global_scope = true` (a new flag on `core.roles`, false by default);
  3. the grant is not `kind = 'break_glass'` and the role is not `platform_admin`. Break-glass access is always a narrow `uuid[]` scope on `app_api`, never all tenants: a break-glass grant covers only its own tenant, is never on an HQ role that inherits down, and lasts at most 24 hours; HQ emergency access to a franchise is a break-glass grant of a franchise-level role on a temporary membership in that franchise (decision log 2026-12-19, flagged for owner review).

  Every other caller, including HQ staff with object-scoped roles, runs on `app_api` with an explicit array.
- **Application queries also filter explicitly** (`WHERE tenant_id = $1` or `= ANY($1)`) through one Drizzle helper. Supabase measured this separately; it lets the planner use the index even if the policy is not pushed down.
- **Partitions:** app roles get no privileges on child partitions (pg_partman `inherit_privileges = false`), because RLS on a parent does not apply when a child is queried directly. No `ALTER DEFAULT PRIVILEGES` statement may grant anything to an app role in a schema that holds partitioned tables (CI greps the migrations). A scheduled job (hourly, and after every pg_partman maintenance run) lists every grant on every child partition from `information_schema.role_table_grants` and alerts if any grantee is not the owner.
- **Cross-tenant jobs** (settlement across a master franchise, consistency checks, outbox relays, the audit sealer, reports) run as **named roles with explicit `TO <role>` policies** (the role table in D17). No role ever gets `BYPASSRLS`.
- **Protected write paths for scope-defining tables.** `sis.student_tenant_links`, `core.person_tenant_links`, `core.tenant_parents`, `core.tenant_closure` (and `core.tenants` and `core.memberships`, which feed them) decide what every other policy lets through, so a bug in ordinary write code must not be able to change them:
  - every app role has `SELECT` only (through RLS where the table has it);
  - writes happen only inside `SECURITY DEFINER` functions owned by a dedicated `NOLOGIN` role per table family (`fn_core_tenancy` for the tenant tree and `core.tenants`; `fn_core_memberships` for `memberships` and `invitations`; `fn_core_person_links` for `person_tenant_links`; `fn_sis_links` for `student_tenant_links`). Only that owner role has `INSERT`/`UPDATE` grants and named write policies `TO <owner role>`;
  - each function checks its source before writing:
    - `core.create_tenant()` and `core.reparent_tenant()` check the caller's scope and the allowed parent types under the tree advisory lock (D13). A `franchise` or `master_franchise` tenant needs an **approved `franchise.applications` row** and a `centre` an **approved `franchise.centre_requests` row** as its source; each source can create one tenant only (D13);
    - a staff membership needs **proof that the person agreed**: it is created only by `core.accept_invitation()`, run in the invitee's own session (`app.person_id()` is the invitee, the invitation token hash and email blind index match, `accepted_at` is set), or by `core.create_staff_person()`, which creates the person in the same call. `app_api` cannot insert `memberships` directly, so a franchise admin cannot attach another tenant's student to their own tenant;
    - `core.apply_person_link()`: for `staff`, an active membership created by one of those two paths; for `student` / `applicant`, it **reads the source outbox row** (`p_source_event_id`) and checks its `event_type`, its tenant and its person against the parameters; idempotent on that id;
    - `sis.open_student_link()` / `sis.close_student_link()` require a `source_type` and `source_id` that point to an existing active `sis.program_enrollments` row or an approved `sis.transfers` row, or (for `teach_out_plan`, HQ only) a `franchise.teach_out_plans` row that exists, is `approved` or `active`, and names this tenant as successor;
  - each function writes an `audit.events` row in the same transaction;
  - the CI manifest asserts that no other role has write privileges on these tables (D2, `scope_defining`).
  The full function list and their grants are in 03 §2.19.
- **Source reads across schemas inside definer functions.** A source check may read the named source row in another schema of the **same cluster**: `core` functions read `franchise.applications`, `franchise.centre_requests` and the `sis` / `admissions` outboxes; `sis.open_student_link()` reads `franchise.teach_out_plans`; the lifecycle trigger on `core.tenant_status_changes` asks the franchise definer `franchise.lifecycle_blockers()` (owner `fn_franchise_onboarding`, codes only) whether contracting or activation may go ahead, and the franchise onboarding triggers and the `franchise.staff_checks` read policy ask the core definer `core.caller_holds_franchise_permission()` (owner `fn_core_identity`, the caller's own two fixed codes, a boolean) (Milestone 1 task 21). Each owner role has `SELECT` with a policy `TO fn_…` on exactly those tables, and the D9 guard allowlists exactly these reads. These modules are not step-3 candidates; if one of them ever moves out, its source rows reach the checking function as signed inbound events instead (a migration task of that move).
- **`SECURITY DEFINER` rules.** Under `FORCE ROW LEVEL SECURITY`, a definer function is not a way around RLS; it is a narrow, reviewed write or read path. Every such function must:
  1. be owned by a dedicated `NOLOGIN` role (`fn_<module>_<purpose>`), never by `app_migrator`, a superuser or a table owner; the owner has no `BYPASSRLS` and only the grants and named policies (`TO fn_…`) the function needs;
  2. set `SET search_path = pg_catalog, pg_temp` in its definition and use schema-qualified names for everything else;
  3. have `REVOKE EXECUTE … FROM PUBLIC` and `GRANT EXECUTE` only to the roles named in the manifest;
  4. read the caller's scope from `app.tenant_ids()`, `app.person_id()` and `app.scope_all()` inside the function, **never from a parameter**;
  5. write an audit event when it writes data or reads `sensitive` data.

  Example: `admissions.check_duplicate_lead(p_lead_id uuid)` takes only the caller's **own** lead id, loads that lead under the caller's tenant scope (it fails if the lead is not in `app.tenant_ids()`), compares its blind indexes across tenants, returns only `{duplicate, dispute_id}`, records the call in `admissions.duplicate_checks`, and refuses more than 20 calls per tenant per minute and more than 3 per lead per day. CI checks rules 1–3 from `pg_proc` (`prosecdef`, `proconfig`, `proacl`, owner attributes) for every definer function in the database.
- **CI manifest check** (extends 01 §12 #14). Every table in a module schema is listed in a reviewed manifest with its kind (the codes in D2), scope columns, allowed commands per role, and the `scope_defining` flag. CI fails if:
  - a table with a kind other than `R`, `G` or `Gx` lacks RLS, `FORCE`, or at least one policy, or any table has a `FOR ALL` policy;
  - a `Gx` table has a grant to a role its manifest entry does not list;
  - a table has a grant or policy for a role or command that its manifest entry does not list;
  - an `R` table has a write grant to any role other than `app_refdata_sync` (and `app_migrator` for seeds);
  - a `scope_defining` table has a write grant to any role other than its function owner role;
  - an app role has a grant on a child partition;
  - a view over an RLS table lacks `security_invoker = true`;
  - a `SECURITY DEFINER` function breaks the rules above;
  - any login role (D17) is a superuser, has `BYPASSRLS`, is a member of `rds_superuser`, or is a member of a table-owner role.
- **Search on RLS tables.** `ILIKE`, `jsonb @>`, full-text and trigram operators are not leakproof, so they cannot run ahead of RLS conditions as index conditions. Lead, ticket and forum search must go through the explicit tenant filter plus a composite index, or a reviewed `SECURITY DEFINER` search function that applies the tenant predicate itself. Each search path gets an `EXPLAIN` test.

### D4. Academic access: one link table, immutable history
- **`delivering_tenant_id` is an immutable historical fact:** "this course enrollment, attempt or session was delivered by tenant X at that time". It is set at insert and never updated. HEF-10 (verified delivery location) and HEF-11 (comparison by centre) depend on it.
- **Current franchise access to a student's academic data comes from one table:** `sis.student_tenant_links (student_id, tenant_id, reason, valid_from, valid_to)` (columns in 03 §2.7). A transfer closes one link and opens another (OPS-06). **No academic row changes.**
- **Staff memberships are not student links.** `core.memberships` is for staff, contractors and owners only. A student's access to their own data comes from "self" scope (`student_id = app.person_id()`), because `student_id` is the student's `person_id`. This removes the v1 duplicate where a student membership and `delivering_tenant_id` both said "this student belongs to franchise X".
- **The policy.** The in-scope students come from one shared scope view, built once per statement as an array (an InitPlan), and the row test is `student_id = ANY (array)`, which PostgreSQL uses as an index condition on the `student_id` index. A read therefore costs what is in scope, not the size of the table. **Changed on 2026-12-21 after the Q-10 load test (Milestone 1 task 8):** the first form, `student_id IN (SELECT student_id FROM app.scope_students)`, stays a hashed SubPlan inside a policy (row-level security quals are not pulled up into a join), so a read without a key scans the whole table: a student's own list took 0.6 to 1.0 s at 2 million attempts in the recorded run (up to 6.6 s in an earlier run). The template is `apps/api/db/templates/student-keyed-table.sql`; results and plans in `apps/api/db/explain/academic-rls-load.md`.

```sql
CREATE VIEW app.scope_students WITH (security_invoker = true) AS
  SELECT (SELECT app.person_id()) AS student_id          -- the student themselves
  WHERE  (SELECT app.person_id()) IS NOT NULL
  UNION ALL
  SELECT l.student_id                                     -- students linked to my tenants now
  FROM   sis.student_tenant_links l
  WHERE  l.tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
    AND  l.valid_from <= now()
    AND  (l.valid_to IS NULL OR l.valid_to > now());

CREATE POLICY academic_scope ON assessment.attempts
  FOR SELECT TO app_api
  USING (student_id = ANY ((SELECT array_agg(s.student_id) FROM app.scope_students s)::uuid[]));
-- array_agg over no rows is NULL and "= ANY (NULL)" is never true: an empty scope sees nothing.
CREATE POLICY academic_hq ON assessment.attempts
  FOR SELECT TO app_api_hq
  USING ((SELECT app.scope_all()));
-- Index on sis.student_tenant_links (tenant_id, student_id) INCLUDE (valid_from, valid_to).
-- Every S table has an index leading with student_id (its UNIQUE (student_id, id) or PK).
```

- **Why this option.** Rejected alternatives:
  - *A per-row `EXISTS` (correlated subquery):* evaluated per row; slow on lists.
  - *A list of student IDs in a session setting:* thousands of IDs per request, and stale.
  - *Copying the current tenant onto every academic row:* needs UPDATE rights on append-only tables, and rewrites history.
  - *A projection of the links in every module:* adds a revocation delay to the most sensitive wall.
- **The documented cross-schema reads.** RLS policies may read only these tables in another schema: `sis.student_tenant_links` (academic scope), `core.person_tenant_links` (personal-data scope), and `sis.section_memberships` and `sis.section_staff` (section scope, through the `app.scope_sections` view used by `C` tables, 03 §2.19). Application code never joins across schemas (D9). When a module moves out (step 3), the tables its policies read are replicated read-only into its cluster.
- **Write policies: what a student may write.** Self scope (`student_id = app.person_id()`) is a **read** scope by default. A student may write only these tables, each with its own per-command policy and column grants (DDL in 03 §2.19):

| Table | Commands for self scope | Columns a student may set |
|---|---|---|
| `assessment.attempt_responses` | `INSERT`, `UPDATE` while the attempt is `in_progress` and before `deadline_at` | `response`, `content_sha256`, `saved_at` (plus the key columns on insert) |
| `assessment.autosave_history` | `INSERT` (same attempt check) | all except `id` |
| `classroom.progress` | `INSERT`, `UPDATE` | `position_seconds`, `completed_at`, `updated_at` (plus the key columns on insert) |
| `assessment.appeals` | `INSERT` with `status = 'filed'` | `student_id`, `attempt_id`, `grounds` |
| `sis.waitlist_entries` | `INSERT` with `status = 'waiting'`; `UPDATE` to `withdrawn` only | `status` |
| `admissions.applications` (kind `H`) | `INSERT` and `UPDATE` while `status = 'draft'` | `intake_id`, `form_answers` |

  Starting an attempt (writing `attempts` and `attempt_items`), **submitting an attempt**, submitting an application and accepting an offer go through `SECURITY DEFINER` functions that check the rules (delivery window, `max_attempts`, holds) and write the audit event. `assessment.submit_attempt()` inserts the `submissions` row and sets the attempt to `submitted` in one transaction, and is idempotent on `(attempt_id, idempotency_key)`; students have **no direct `INSERT` on `submissions`**. A deadline job (`assessment.close_expired_attempts()`, run by `app_worker`) sets every attempt still `in_progress` after `deadline_at` plus a grace period of 5 minutes to `abandoned`, with an audit event. So every attempt reaches a final status (`submitted`, `abandoned` or `voided`), which the partition drop needs (D10). **Every other `S` or `H` table has no `INSERT`, `UPDATE` or `DELETE` policy for self scope.** Grade, result and award tables (`grade_revisions`, `grade_criterion_scores`, `grade_releases`, `current_grades`, `grading_evidence`, `course_result_revisions`, `course_result_inputs`, `course_result_releases`, `awards`, `award_approvals`, `issued_credentials`, `credential_status_events`) have **no `INSERT` policy for `app_api` at all**: they are written by `app_scoring`, `app_ai_grader` and `app_api_hq` under named policies (D17). Because staff also use `app_api`, a column limit that must not bind staff is enforced by a `BEFORE UPDATE` trigger that applies only when the row is reachable through self scope alone (03 §2.19).
- **Rows a student writes under the HQ tenant.** Idempotency keys, audit events and outbox rows of a self-scope request use `tenant_id = app.hq_tenant_id()` (D13). A student's `app.tenant_ids` is empty, and **the HQ tenant is never added to it**, so these rows need their own self policies: insert and read only where `tenant_id = app.hq_tenant_id()` and the row's `principal_id` (idempotency) or `actor_id` (audit, outbox) equals `(SELECT app.person_id())` (03 §2.19).
- **Phase 0 load test (done 2026-12-21, Milestone 1 task 8).** `pnpm --filter @ivu/api test:load` seeds 200 tenants (one franchise with 20,000 linked students, 199 with 100), 1,000 closed links and about 2 million attempts, and runs the top franchise and student queries as `app_api` with pgbench. With the array policy every gated query (one student, one delivery, one attempt by id, a small franchise's newest attempts, a student's own attempts with and without a filter) has p95 between 0.7 and 10.4 ms; the plans use the link index and the `student_id` (or delivery) index, never a full scan. **Limit:** an unkeyed list over the large franchise ("newest 50 of all my attempts") reads every in-scope row (p95 0.35 to 1 s over runs, where the first form took about 12 ms); app queries on `S` tables are keyed (student, delivery, section or attempt id), and franchise-wide lists belong to reporting. **Owner decision (2026-12-21, PR #49; SRS TEN-02, NFR-02):** this third fallback, the database building the in-scope student list per query from the live links, is approved and supersedes the two options named before (a per-tenant projection of the links, or an explicit in-scope list from the API): there is no revocation delay and no trust in a list from the application. The test is not in CI; re-run it after any change to this policy, the view, the links or an `S` index.

### D5. Money
- Amounts are **`bigint` in minor units** (paisa, cents, fils) plus `currency char(3)`. A `ref.currencies` table holds each currency's decimal places (PKR 2, JOD 3, JPY 0).
- **Exchange rates** are `numeric(20,10)`, stored with the source, the timestamp and the rounding rule (FINF-03).
- **Rejected:** `numeric` for amounts. It is exact, but slower, and it invites mixing currencies.
- **Decided on 2026-12-17** (DB-5).

### D6. The ledger
Industry practice from Modern Treasury, TigerBeetle and Square Books, applied to IVU. Tables are in 03 §2.11.

- **Posted payments only.** A pending card or bank payment lives in `finance.payments`. The ledger gets an entry only when the provider confirms success or settlement. No pending/posted status flips in the ledger.
- **One book per tenant.** `tenant_id` on ledger tables is the book owner (HQ or a franchise). A royalty settlement is **two linked entries in two books** (franchise payable, HQ receivable), joined by `settlement_id` and written by the HQ settlement role.
- **Accounts have one currency.** `ledger_accounts.currency` is fixed. Lines reference `(tenant_id, account_id, currency)` through a composite foreign key, so a line can never post a different currency to an account.
- **Balance per currency.** Every entry must sum to zero **per currency**. A deferred constraint trigger checks it at commit.
- **Entries are sealed.** Lines can be added only in the transaction that created the entry:

```sql
ALTER TABLE finance.journal_entries ADD COLUMN created_xid xid8 NOT NULL DEFAULT pg_current_xact_id();

CREATE FUNCTION finance.lines_same_tx() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (SELECT created_xid FROM finance.journal_entries
      WHERE tenant_id = NEW.tenant_id AND id = NEW.entry_id) <> pg_current_xact_id() THEN
    RAISE EXCEPTION 'journal entry % is sealed', NEW.entry_id;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER lines_same_tx BEFORE INSERT ON finance.journal_lines
  FOR EACH ROW EXECUTE FUNCTION finance.lines_same_tx();

CREATE FUNCTION finance.entry_balanced() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM finance.journal_lines
             WHERE tenant_id = NEW.tenant_id AND entry_id = NEW.entry_id
             GROUP BY currency HAVING sum(amount_minor) <> 0) THEN
    RAISE EXCEPTION 'journal entry % does not balance per currency', NEW.entry_id;
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER entry_balanced AFTER INSERT ON finance.journal_lines
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION finance.entry_balanced();
```

- **FX is explicit.** A conversion posts through an **FX clearing account in each currency**: for example Dr royalty expense / Cr FX clearing (PKR), and Dr FX clearing (USD) / Cr royalty payable (USD). The entry stores the rate, the `exchange_rate_id`, the rounding mode and the rounding residual (in a `fx_conversions` row). Rounding favours the clearing account (TigerBeetle recipe). A later settlement at a different rate books realised FX gain or loss.
- **Two dates.** `effective_on date` is the accounting date; `recorded_at timestamptz` is when we wrote it (Modern Treasury `effective_at` vs `created_at`).
- **Accounting periods.** `finance.accounting_periods` per book: open, closing, closed. A trigger rejects entries whose `effective_on` falls in a closed period. Corrections post in the current open period. Closing a period writes closing balances to `account_balance_snapshots`.
- **Balance rows only where limits are enforced.** Accounts that must not go negative (student credit, refund limits, payout available balance) have `enforce_balance = true` and a row in `finance.account_balances (posted_minor, version)`. The posting function updates it in the same transaction with an optimistic version check (`… WHERE version = $v`), and stores `account_version` on the line. Hot aggregate accounts (HQ royalty income, provider clearing) never get a balance row, because it would serialise all writes (Modern Treasury cites about 100 entries per second per account).
- **Per-student receivables.** Each student has a receivable account per currency in the collecting tenant's book (`holder_type = 'student'`). "What does student X owe" is a ledger question.
- **Deferred tuition revenue.** Tuition invoiced at term start posts Dr receivable / Cr deferred tuition revenue. A revenue recognition schedule then moves it to tuition revenue over the academic session (straight line), as US and IFRS practice expects. Withdrawals reverse the unrecognised part.
- **Royalty basis (decided 2026-12-17, clarified the same day).** The default is **net cash received** (`royalty_rules.basis = 'net_receipts'`, the column default): tuition cash collected in the period, **minus refunds paid and chargebacks lost** (disputes with `status = 'lost'`) in the period. **Taxes collected (VAT, sales tax) are excluded from the base**, because they are not revenue (the SRS settlement example is "before taxes"). Open or won disputes do not reduce the base; a dispute lost after its payment was settled reduces the base of the period in which it is lost. An agreement version may override the basis (`recognised_revenue`, `per_student`, `fixed`); the settlement freezes the rule used in `formula_snapshot` (FINF-02). Columns and the line formula are in 03 §2.11.
- **Documents.** Invoices are locked once issued: no edits, no voiding. Corrections are **credit notes** with their own gap-free numbers. One payment can be allocated to several invoices (`payment_allocations`). Refunds and disputes are their own rows with their own entries, never a status flip on the payment. Tax is a line per tax rate version (FINF-03).
- **Webhooks.** The signature is verified **before** anything is stored, and before any database lookup: with the provider endpoint's signing secret (`PAYMENT_WEBHOOK_SECRET`, one per provider), followed by a rate limit per provider that counts verified requests only (decision log 2026-12-22, Milestone 1 task 31; this replaces "verify with the account's secret after the lookup", so a forged request never reaches the database). The handler then reads the provider's account identifier from the verified payload and looks up the matching `finance.provider_accounts` row through `finance.lookup_provider_account(provider, account_ref)` (a `SECURITY DEFINER` function that returns only the account id, its tenant and its secret reference, which names the account's API secret for outgoing calls). Only then does it set the tenant context to **that account's tenant** and insert the event. The tenant never comes from the URL, a header or any unverified field. An unverified request gets `400`, is not stored, and is audited under the HQ tenant as `finance.webhook.refused`, aggregated per provider, reason and minute with a count (AUD-7); no source IP is kept, because one event stands for many requests.
- **Retries.** Provider webhook events are stored once per `(provider, provider_event_id)`. Journal entries carry `UNIQUE (tenant_id, idempotency_key)` plus a `request_hash`; a retry with a different payload is an error, not a silent success (FINF-04).
- **Reconciliation.** Provider statements and their lines are imported; each line is matched to a payment, refund, dispute or payout. A clearing account per provider and currency must net to zero after each payout (FINF-05).
- **Size.** `journal_lines` is **never partitioned**: about 15 million rows a year is fine for 10+ years, and partitioning a table with a deferred balance trigger is not worth the risk.

### D7. Time and dates
- **Instants** (something happened, or a deadline the system enforces: exam close, add/drop cut-off) are `timestamptz`, stored in UTC and shown in local time (LMS-CLASS-05).
- **Civil dates** (contract dates, invoice due dates, session start and end, birth dates, accounting dates) are `date`, interpreted in a named zone: `core.tenants.timezone` or `sis.academic_sessions.timezone`.
- **Validity periods** use `valid_from` / `valid_to` (`valid_to` NULL = open-ended), with `CHECK (valid_to IS NULL OR valid_to > valid_from)`. Where overlaps are not allowed, an exclusion constraint enforces it (`btree_gist`), for example `EXCLUDE USING gist (tenant_id WITH =, person_id WITH =, kind WITH =, tstzrange(valid_from, valid_to) WITH &&)`.

### D8. History: versions, append-only facts, status history
- **Versioned things** have a version table. A version is immutable once approved: program, course, rubric, item, grade scheme, academic rules, agreement, fee schedule, notice, agent configuration. Lifecycle state that changes after approval (such as an item's embargo) lives in a separate append-only state table, not on the version.
- **Facts are append-only (AO):** grade revisions, course result revisions, releases, ledger entries, consent events, audit events, grading evidence. The app role has `INSERT` and `SELECT` only. A `BEFORE UPDATE OR DELETE` and a `BEFORE TRUNCATE` trigger raise an error, so the table owner and migrations are held to the rule too. A correction is a new row.
- **Business status history is separate from security audit.** Each module has one append-only `<module>.status_history` table (entity, from, to, effective date, reason, actor). It answers "when did this withdrawal take effect" without reading the audit log, and has its own retention. Security-relevant changes also write an audit event (D12).
- **No generic `is_deleted` flag.** Things end through status changes. Old rows leave through retention rules (D14).
- **Optimistic concurrency:** mutable tables have `row_version int NOT NULL DEFAULT 1`; updates use `WHERE id = $1 AND row_version = $2` (SRS §16).

### D9. Module boundaries
- **One schema per module:** `core`, `privacy`, `franchise`, `curriculum`, `admissions`, `sis`, `classroom`, `assessment` (plus `assessment_secure`), `ai`, `finance`, `credentials`, `compliance`, `services`, `notifications`, `integrations`, `audit`. Plus `ref` (global reference data), `sensitive` (special-category data, each table owned by one module) and `app` (context functions and views only).
- **No foreign keys across schemas at all, `core` included.** A reference to another module is a plain `uuid` column, a "loose reference". This is GitLab's loose-foreign-key pattern.
  - The writing module validates the target through the owning module's API on insert.
  - A nightly consistency job per module pair reports orphans. Since we almost never hard-delete, orphans mean a bug.
- **No cross-module joins and no cross-module transactions in application code.** A data-layer guard in the test suite fails when one SQL statement names tables in two module schemas, or one transaction writes to two module schemas. Existing exceptions must be allowlisted with a reason. (GitLab, Figma and GitHub all needed exactly this tooling.)
  - **The one built-in exception: `INSERT INTO audit.events`.** A business transaction may write to its own module schema **and** insert rows into `audit.events`, and nothing else in `audit`. The guard allows exactly this: an `INSERT` (no `UPDATE`, `DELETE`, `SELECT` or `ON CONFLICT`) whose target is `audit.events`. Any other statement on an `audit` table inside a business transaction still fails the guard.
  - **Why this stays safe when a module moves out:** there is **one `audit` schema and one sealer per database cluster** (D12). A module that moves to its own cluster (step 3) takes a new `audit` schema with it, so its audit insert is still local. The guard checks "same cluster", not "same schema", for this one table.
- **Each module has its own** `outbox`, `idempotency_keys` and `status_history` tables, so the business write, the event and the idempotency record commit together even after the module moves out.
- **Why:** this is what makes step 3 a rehearsed move instead of a rewrite. The trade-off is that the database no longer checks cross-module references; the API check and the nightly job take its place.

### D10. Partitioning
- **Partition by the UUIDv7 `id` itself**, by time range, using **pg_partman 5.2+** with its UUIDv7 encoder. Because `id` is the partition key, `PRIMARY KEY (id)` is legal.

```sql
CREATE TABLE ai.agent_runs ( id uuid NOT NULL DEFAULT app.uuidv7(), …, PRIMARY KEY (id) )
  PARTITION BY RANGE (id);
SELECT partman.create_partition(
  p_parent_table := 'ai.agent_runs', p_control := 'id', p_interval := '1 month',
  p_time_encoder := 'partman.uuid7_time_encoder',
  p_time_decoder := 'partman.uuid7_time_decoder',
  p_premake := 4);
```

- **Time filters use ID bounds.** Queries that filter by time use a helper `app.uuidv7_floor(ts)` to turn the time into an ID range, so partition pruning works.
- **Fallback** (if Aurora lacks pg_partman 5.2+; a Phase 0 check): partition by `created_at` with `PRIMARY KEY (id, created_at)`, and partitions created by our own scheduled job. Child tables then carry the parent's `created_at` where they share its partitions.
- **No foreign keys into a partitioned table.** Children carry a plain reference. A child that lives as long as its parent (`agent_run_citations`, `tool_calls`) is partitioned on the same id range, so both drop together.
- **Unique keys** on a partitioned table must include the partition key. Anything that needs global uniqueness moves to a small non-partitioned table, for example `notifications.delivery_keys`.
- **The partitioned tables:**

| Table | Partitioning | Retention |
|---|---|---|
| `audit.events`, `audit.chain_entries` | id range, monthly | Per retention rule; sealed first, archived to S3 |
| `ai.agent_runs`, `ai.agent_run_citations`, `ai.tool_calls` | id range (run id), monthly | 13 months hot |
| `notifications.deliveries` | id range, monthly | 13 months |
| `<module>.outbox` (each module) | id range, daily | Dropped only when fully published |
| `assessment.autosave_history` | **`attempt_id` range, monthly** (same bounds as `attempt_responses`) | Appeal window + 30 days (DM-7); dropped together with the matching `attempt_responses` partition, under the same checks |
| `assessment.attempt_responses` | `attempt_id` range, monthly | **Appeal window + 30 days** after the partition's last attempt month (DM-7), then dropped if the drop conditions below hold |
| `classroom.progress` | **hash of `student_id`, 16 partitions** | Kept; rows end with the enrollment |

- **Hash partitioning for `classroom.progress`:** a permanent, upsert-heavy, per-student table (the Open edX lesson). Sixteen partitions keep each index and each autovacuum run small, and line up with a future `student_id` shard key.
- **Not hash for `attempt_responses`:** its rows are temporary working state. Range on `attempt_id` gives drop-based retention and a small hot partition, which hash partitioning would not.
- **`autosave_history` uses the same `attempt_id` ranges** (v2 first had daily partitions on its own `id`). The drop checks are about attempts, so the unit that is dropped must be a set of attempts: with the same bounds, one check covers both tables and they drop together. Daily partitions on `id` would mix rows of attempts from different months and could not be checked per attempt. Its primary key becomes `(attempt_id, id)`. Writes are at most one row per item per minute, so monthly partitions stay small.
- **Permanent academic tables are not partitioned** (`grade_revisions`, `grade_criterion_scores`, `course_result_revisions`). They are never dropped by time. Trigger to revisit: any of them passes 1 billion rows or vacuum falls behind; then hash by `student_id`, and the foreign keys into it become loose references.
- **Drop rules:** a partition is dropped only if (1) it is past retention, (2) no legal hold covers it (`privacy.legal_holds`), (3) for audit, it is sealed and archived, (4) for an outbox, the relay cursor is past its last row, and (5) for exam working answers (`attempt_responses`, `autosave_history`), the attempt checks below pass. Otherwise the job pages the on-call engineer.
- **Exam working answers (DM-7).** The retention is the longest appeal window of any delivery with attempts in the partition, plus 30 days. Before dropping, the job checks every attempt whose id falls in the partition's `attempt_id` range (all in `assessment`, so no cross-schema read):
  1. **every attempt is in a final status** (`submitted`, `abandoned` or `voided`); an attempt still `in_progress` blocks the drop. Attempts reach a final status only through `assessment.submit_attempt()` or the deadline job (D4);
  2. no `appeals`, `moderation_cases` or `mitigation_claims` row on any of those attempts has an open status;
  3. every attempt with `status = 'submitted'` has a `submissions` row with a `package_sha256`, and the package object exists in S3 with that hash;
  4. **abandoned attempts** (`status = 'abandoned'`, never submitted, so no package) are dropped with the partition. The job writes one audit event per partition listing the count and the ids of the abandoned attempts whose answers were dropped.

  If check 1, 2 or 3 fails, the partition is kept and the job pages the on-call engineer; it is retried daily.
- **Operations:** at least 4 future partitions pre-made; alert at 2 or fewer. A missing future partition makes inserts fail, or land in a default partition that later blocks attaching the real one.
- Exclusion constraints stay on non-partitioned tables. Partitioning one of those later would break them unless the partition key is compared with equality.

### D11. Big content stays out of rows
- Submissions, documents, recordings and signed credentials are stored in **S3** (KMS-encrypted, per-tenant prefixes). The database keeps the object key, a SHA-256 hash, the size and the content type in `core.files`.
- **AI payloads never go into `core.files`.** That would be about 2 billion rows a year in an unpartitioned table. A run stores its S3 keys and hashes directly on the row, with a deterministic key: `ai/{tenant_id}/{yyyy}/{mm}/{run_id}/{input|output}.json.zst`. S3 lifecycle rules replace row deletion. **These objects are encrypted with the per-tenant SSE-KMS key, not under the person's data key**, so crypto-shredding (D14) does **not** cover them. Erasure handles them with its own DSR task (D14).
- **Grading payloads** are copied to a separate prefix under **S3 Object Lock (governance mode)** for the retention of the academic record, and referenced from `assessment.grading_evidence` (D17).

### D12. Audit: two-stage seal
The v1 design (a hash chain per tenant per day, appended inside the business transaction) serialised every audited write of a tenant behind one row lock, and put all HQ academic writes on one stream. v2 follows CloudTrail and verifiable-log practice: append cheaply, then seal.

- **One audit schema and one sealer per database cluster** (decided 2026-12-17). A cell starts with one cluster; a module moved out in step 3 brings its own `audit` schema and sealer. A stream is **one tenant in one cluster**; seals and anchors name their cluster (`cluster_code`). The verifier checks every cluster.
- **Stage 1, in the business transaction:** insert one row into `audit.events`. No hash, no sequence, no shared row. Only an insert, so no lock is held. This insert is the single cross-schema write the module guard allows (D9). The row records `writer_xid xid8 DEFAULT pg_current_xact_id()`.
  - **Callers cannot forge insert-time columns.** App roles get column-level `INSERT` grants that **exclude** `id`, `writer_xid` and `recorded_at`, so the defaults always apply (`app.uuidv7()`, `pg_current_xact_id()`, `now()`). A `BEFORE INSERT` trigger repeats the check for any role with wider grants: it raises an error if `writer_xid <> pg_current_xact_id()` or if the time inside `id` is more than 5 seconds away from `clock_timestamp()`. (The trigger checks rather than overwrites, because a `BEFORE` row trigger may not move a row to another partition.) The same rule applies to every outbox (`id`, `writer_xid`) and to `finance.journal_entries.created_xid`.
  - **`details` is never free-form plaintext.** Plain (unencrypted) `details` is allowed only for an `(action, schema_version)` pair registered in `audit.detail_schemas`, whose allowlisted keys are all IDs, codes or values classified `public` or `internal`. The audit writer library validates `details` against that schema before insert; a `BEFORE INSERT` trigger refuses a row whose `details` is plain (`details_dek_id IS NULL`) and whose pair is not registered; the sealer validates every plain `details` again and raises an alert on a violation. Anything else goes into `details` **encrypted** under the subject's person key.
- **Stage 2, the sealer job** (one active instance per cluster, holding an advisory lock, every 30–60 s):
  1. Read the horizon `h = pg_snapshot_xmin(pg_current_snapshot())`. Every transaction below `h` has finished, so the set of committed events with `writer_xid < h` is complete and will not change.
  2. For each stream (one per tenant, HQ included), take the new events since the last horizon, ordered by `(writer_xid, id)`.
  3. Assign each event the next **gap-free sequence number** in its stream, and compute its hash over a **canonical serialization**, not `jsonb` text: a versioned binary encoding of the typed columns (UUIDs as 16 bytes, timestamps as integer microseconds, text as length-prefixed UTF-8 in NFC), plus `details` stored as RFC 8785 canonical JSON bytes. Write `(event_id, stream, seq, event_hash, seal_no)` to `audit.chain_entries`.
  4. Write a **seal**: the batch's Merkle root, the first and last sequence, the count, the previous seal's hash, and its own hash, **signed with an asymmetric KMS key**. Seals chain continuously across days; the first seal of a day points to the last seal of the day before.
  5. **Seal empty periods too:** every stream gets at least one seal per hour, with `event_count = 0` if nothing happened. "Nothing happened" is then provable (a CloudTrail property).
  6. **Anchor** hourly: a signed manifest of every stream's latest seal hash goes to **S3 Object Lock** in compliance mode.
- **Verifier job** (daily, and on demand): recomputes every event hash, Merkle root and seal link, checks sequence continuity and counts, compares with the S3 anchors, and writes the result to `audit.verifications`. A mismatch raises an alert (SEC-07).
- **Risk window:** an event is unsealed for up to about a minute; database activity logging (pgaudit or Aurora Database Activity Streams, availability checked in Phase 0) covers direct SQL in that window. An alert fires if a long-running transaction holds the horizon back for more than 5 minutes, and the verifier alerts on any event older than 10 minutes that has no `chain_entries` row.
- **What an event records** (OCSF API Activity style): category and action; **outcome** (success / failure / **denied**: denied authorization attempts are logged) and reason code; actor type and id, session id, auth method and MFA level, the role grant used, **on-behalf-of** actor (break-glass, support); for AI actors the agent configuration version and run id; target type, id and owning tenant; acting scope; request id and correlation id; source IP and user agent; schema version; occurred and recorded times. Columns in 03 §2.17.
- **No raw personal data.** Events hold IDs, field names and codes. When a changed value must be kept, `details` holds it encrypted under the **subject's person key**, so crypto-shredding covers it and the hash covers the ciphertext. Source IP and user agent are encrypted under a **monthly security-context key**, destroyed after 13 months, so they expire while the chain stays verifiable.
- **Scope:** SEC-07 events (login, grades, privileges, exports, payments, AI decisions), every denied access, every sensitive read (D15), and every privileged change. Business timelines go to `status_history` (D8).
- **Retention** is set per category in `privacy.retention_rules`. The audit log is the legal record and is kept 7 years (pending legal), longer under legal hold; operational security and access logs outside it are kept 1 year (pilot defaults, owner decision 2026-12-21, M1 Q-33, confirmed with legal per country). Seals and anchors are kept at least as long as the events they cover (anchor period: M1 Q-24).
- **Who reads it:** app roles have `INSERT` only (plus the self policies in D4 and 03 §2.19). Reads go through `app_audit_reader` (D17), used only by the audit read API, whose `SELECT` policies use the same `app.tenant_ids()` / `app.scope_all()` rules as D3.

### D13. Outbox, idempotency and numbering
- **Outbox per module.** Events are written in the same transaction as the business data, as thin events with IDs only, never raw personal data.
- **Commit-order-safe publishing.** UUIDv7 IDs are assigned at insert, not at commit, so a cursor on `id` would skip a transaction that started earlier and committed later. The relay uses the same transaction-ID horizon as the audit sealer:

```sql
-- outbox rows carry writer_xid xid8 NOT NULL DEFAULT pg_current_xact_id()
SELECT * FROM sis.outbox
WHERE (writer_xid, id) > ($last_xid, $last_id)
  AND writer_xid < pg_snapshot_xmin(pg_current_snapshot())
ORDER BY writer_xid, id
LIMIT 500;
-- after the broker confirms the batch: update sis.outbox_relay_state (last_xid, last_id)
```

  The outbox stays append-only: there is no `published_at` update. Each row carries `actor_id` (the person or service principal that caused it); `id` and `writer_xid` are set only by their defaults (D12 rule on insert-time columns). Delivery is at-least-once; consumers deduplicate on the event `id`. The relay runs as `app_outbox_relay` with a policy on its module's outbox only. Backfills commit in small batches so they never hold the horizon.
- **Idempotency keys** live in each module's `idempotency_keys` table, scoped by **`(tenant_id, principal_id, key)`** with the route and a `request_hash`.
  - The same key with a different request hash returns 422.
  - The stored result is the status code and the resource id, never a response body.
  - For self-scope requests (students), `tenant_id` is the HQ tenant (`app.hq_tenant_id()`). The self policies in D4 let a student insert and read only rows where `principal_id = app.person_id()`; HQ is never added to the student's `app.tenant_ids`.
  - Other keys are scoped too: `submissions UNIQUE (attempt_id, idempotency_key)`, `journal_entries UNIQUE (tenant_id, idempotency_key)`.
- **Gap-free numbering** (invoices, credit notes): `finance.document_series (tenant_id, series_code, period_year, next_value)`. The number is allocated **at issue**, as the last statement before commit, with `UPDATE … RETURNING` on that row. The row lock serialises issuing in one series for milliseconds only. A rolled-back transaction leaves no gap.
- **Tenant hierarchy changes are race-safe.** Re-parenting takes `pg_advisory_xact_lock(hashtext('core.tenant_tree'))` before the cycle check, so two concurrent re-parents cannot create a cycle (FMS-01). Re-parenting is rare, so one global lock is fine.
- **Creating a tenant.** No app role can insert into `core.tenants` (kind `Gr`, D2): `app_api` cannot pass a `WITH CHECK` for an id that is not yet in its scope, and `app_api_hq` only reads it. Tenants are created only by `core.create_tenant(p_type, p_parent_id, p_name, p_source_type, p_source_id, …)`, a `SECURITY DEFINER` function (owner `fn_core_tenancy`) that takes the same tree lock, checks that `p_parent_id` is in the caller's scope (`= ANY(app.tenant_ids())` or `app.scope_all()`), checks the allowed parent type, and in one transaction inserts the `tenants`, `tenant_parents` and `tenant_closure` rows, the audit event and the outbox event. **Which caller may create which type:** `region` and `country` only on the HQ pool (`app.scope_all()`), with no source; `franchise` and `master_franchise` only with an approved `franchise.applications` row whose proposed type and parent match; `centre` only with an approved `franchise.centre_requests` row for that parent. `UNIQUE (source_type, source_id)` on `core.tenants` stops one approval creating two tenants. Franchise staff cannot otherwise create tenants that would join their scope. `POST /v1/tenants` (M0 task 14) uses it.

### D14. Personal data and privacy
- **Where personal data may live**, and nowhere else:

| Place | Rule |
|---|---|
| `core.person_pii` | The one record of a person's name, birth date, contacts and address. Encrypted columns (`*_enc bytea`) under the person's data key |
| `admissions.leads` | A franchise's own lead contact data, encrypted, tenant-owned (deliberate copy, 03 §3.2) |
| `finance.invoice_bill_to` | The bill-to details **as issued**: a legal-retention copy kept for the tax retention period, outside the erasure path (deliberate copy, 03 §3.2) |
| `sensitive.*` | Special-category data, envelope-encrypted (D15) |
| S3 objects | Documents, submissions, AI payloads: per-tenant prefixes, retention by lifecycle rules |
| Audit, outbox, idempotency, logs, notifications payloads | **No raw personal data.** IDs only, or values encrypted under the person's key |

- **Keyed hashes, not plain hashes.** `persons.identity_hmac` is HMAC-SHA-256 (32 bytes, `bytea`) under a KMS-protected key, with a key version. A plain hash of a national ID or name plus birth date can be reversed by enumeration.
- **Blind indexes for search on encrypted data:** `email_hmac` and `phone_hmac` (keyed HMAC of the normalised value) let us find a person by email without decrypting anything.
- **Erasure clears every keyed hash too.** An HMAC is not encrypted under the person key, so shredding does not reach it. The erasure job sets to NULL: `persons.identity_hmac`, `person_pii.email_hmac` and `phone_hmac`, `person_identifiers.value_hmac`, and the `email_hmac` / `phone_hmac` of any lead converted from the person. The copy of `identity_hmac` in the **control plane's global student index** (D23) is cleared by its own DSR task (`target = 'control_plane_index'`).
- **Crypto-shredding.** Each person has a data key (DEK), wrapped by a per-cell KMS key. Erasure destroys the DEK, which makes every copy encrypted with it unreadable at once (database columns, audit `details`, `learner_memory`, and S3 objects that were encrypted with it).
  - **What it does not cover: AI payloads in S3.** They are encrypted per tenant, not per person (D11). Erasure therefore has a DSR task `target = 's3_ai_payloads'`: it lists the S3 keys of the person's runs from `ai.agent_runs` (and from the analytics store's run index for runs older than 13 months) and deletes those objects. Grading payloads under Object Lock (D17) are part of the academic record and are kept under legal obligation; the DSR outcome states this.
  - **Where the keys live:** outside the main database, in a small **key store** with short backup retention (recommended: a separate small PostgreSQL database with 7-day backups and no manual snapshots; alternative: DynamoDB with point-in-time recovery). The main database and its 35-day backups hold only ciphertext and `dek_id`.
  - **Honest statement for the privacy impact assessment:** erasure completes when the last key-store backup that holds the key expires (at most 7 days with the recommended store). Whether crypto-shredding legally equals deletion is not settled; the UK ICO's "beyond use" position for backups is the basis.
- **Pseudonymous IDs for analytics.** The warehouse never receives `person_id` or personal data. The CDC pipeline replaces person IDs with a per-purpose pseudonym, `HMAC(k_purpose, person_id)`. Destroying or rotating a purpose key makes old analytics rows unlinkable. OPS-11 small-cohort suppression applies on top.
- **The `privacy` schema** (tables in 03 §2.3):
  - purposes with their legal basis, and versioned notices;
  - **append-only consent events** per person, purpose and notice version, including guardian consent for minors (REG-04, ISO/IEC TS 27560 structure);
  - **data-subject requests** with one task per module and per outside system (Keycloak, OpenFGA, S3 AI payloads, warehouse, Langfuse, key store, control-plane student index), so each confirms completion;
  - **retention rules** as data (category, legal basis, period, trigger event, action);
  - **legal holds**, which erasure jobs and partition drops must check (SEC-08).
- **Design bar: GDPR.** Pakistan's data protection bill is not law as of 2026; country parameters (consent age, residency, retention) come from `compliance.country_policies`.
- **Leads stay with the franchise** (OPS-02). A franchise lead keeps its own encrypted contact data. A global person is created only when an application is submitted. Cross-tenant duplicate detection runs through `admissions.check_duplicate_lead(p_lead_id)`, a `SECURITY DEFINER` function that takes only the caller's own lead, compares blind indexes, returns only `{duplicate, dispute_id}`, never row data, and is rate-limited and audited (D3 rules).
- **Personal data scope for RLS:** `core.person_tenant_links` (a projection of staff memberships, student links and applications) lets franchise staff read the personal data of people they serve. It is written only by `core.apply_person_link()` (D3, protected write paths). Revocation delay is bounded by the outbox SLO (D16).

### D15. Sensitive data
- Counselling, safeguarding, accommodations, identity verification, biometric data and financial-aid evidence (income and hardship documents, CMS-FIN-04; owner decision 2026-12-20, threat model Q-9) sit in the `sensitive` schema. Each table belongs to one module and carries its scope columns (`tenant_id`, `subject_person_id` or `student_id`).
- **Application-level envelope encryption:** each record is encrypted with a data key that is wrapped by a KMS key for that data class (§16). Financial-aid evidence is its own data class with its own KMS key, apart from the counselling and safeguarding key. A database dump reveals nothing.
- **Access:** a separate role, assignment-based RLS (for example `sensitive.case_access` for a designated safeguarding officer, CMS-SVC-02, OPS-09), and every read goes through a `SECURITY DEFINER` function that also writes an audit event.

### D16. Authorization data
- **Roles can be scoped to an object,** not only a tenant: `role_grants.scope_object_type` / `scope_object_id` (a course offering, section, assessment delivery or exam sitting). "Examiner for course X" or "invigilator for this sitting" no longer needs a tenant-wide grant (Moodle's role-in-context lesson).
- **Grants have a lifecycle:** `status` requested → approved, or rejected; approved → revoked (`revoked_at`, `revoked_by`, `revoke_reason`). A grant row is never deleted, so "who had access on date D" is a query. Only `status = 'approved'` rows with `revoked_at IS NULL` give access or produce OpenFGA tuples.
- **Approval rules that cannot pass with NULL** (DDL in 03 §2.19):
  - once `status` is `approved` or `revoked`, `approved_by` and `approved_at` are `NOT NULL` (a `CHECK` written as `status IN ('requested','rejected') OR (approved_by IS NOT NULL AND approved_at IS NOT NULL)`);
  - a trigger refuses an approver who is the **grantee** (the membership's person), for every grant; and an approver who is the requester, when the role has `requires_approval` or `is_privileged`, or the grant is a delegation or break-glass;
  - a break-glass grant needs `purpose`, `valid_to`, and, once approved, a `second_approver_id` that is `NOT NULL` and differs from the requester, the first approver and the grantee.
- **The same pattern on every approval row.** An approval `CHECK` must fail when the approver is NULL: write `status … OR (x IS NOT NULL AND x <> y)`, never a bare `x <> y` (which passes when `x` is NULL). This applies to refunds, payout account versions, data exports and settlements (03 §2.11).
- **Who may grant what** is a junction table, `role_grantability`, not a `uuid[]` array.
- **The role catalog is reference data.** `roles`, `permissions`, `role_permissions`, `role_grantability`, `role_conflicts` and `sod_rules` are HQ-defined, authored and approved (second approver) in the control plane, and synced to every cell as kind `R` by `app_refdata_sync` (D2, D23). `role_grants` stays per cell (`T`).
- **Separation of duties is race-safe and scope-aware.** The grant path takes `pg_advisory_xact_lock(hashtextextended('core.grant:' || person_id, 0))`, then checks `role_conflicts` against every active grant of the person whose scope **overlaps** the new one: same tenant, an ancestor or descendant in `core.tenant_closure`, or the same object. A database trigger repeats the check as a backstop. `role_conflicts` stores each pair once (`CHECK (role_a_id < role_b_id)`).
- **Object-level separation** (approver ≠ requester for refunds, payout changes, grade changes) is checked by the workflow and backed by `CHECK` constraints on the approval rows.
- **Access reviews** are data: campaigns and items with a reviewer decision. Privileged grants with no decision by the due date are revoked automatically.
- **OpenFGA stays a projection** of `core` (ADR-004). A **drift check job** compares the expected tuples with OpenFGA every hour, repairs differences and alerts.
- **Revocation target: at most 60 seconds** from revoke (or expiry) to denial, at p99. The Valkey context cache lives `min(60 s, earliest valid_to of the loaded grants and memberships)`, and an alert fires when the outbox lags more than 30 seconds.

### D17. AI data
- **Two retention classes:**
  - `ai.agent_runs`: every AI call (tutoring, advice, summaries, grading). Partitioned, 13 months hot, then the analytics store.
  - **`assessment.grading_evidence`: permanent, never dropped.** One row per AI grading proposal, with the model, inference profile and geography, the prompt template hash, the rubric version, the retrieval references hash, and the S3 keys and SHA-256 of input and output (payloads under Object Lock). Grade revisions point to it. This keeps AI-ASSESS-08 reconstruction and HEF-14 possible for as long as the academic record exists.
- **Per-service database roles**, each with its own login and pool. Every login role in this table is checked by CI (D3): not a superuser, no `BYPASSRLS`, not a member of `rds_superuser`, not a member of any table-owner role, owns no table. **Cross-tenant tests run as each role in the table**, not only as `app_api`.

| Login role | Used by | What it may do |
|---|---|---|
| `app_api` | The API, for every caller without global scope | Per-command policies on `app.tenant_ids()`, self scope and the academic scope (D3, D4) |
| `app_api_hq` | The API, only when `scope_all` may be set (D3) | Per-command policies gated by `app.scope_all()`; authors of `Gx` item content |
| `app_worker` | Background jobs and event consumers | The same tenant-scoped policies as `app_api`. Every job sets a tenant context per unit of work; it never runs with `scope_all` and never with an empty scope on `T` tables |
| `app_ai_gateway` | AI gateway | Inserts `ai.agent_runs`, `agent_run_citations`, `tool_calls` under the run's tenant and student scope; writes no table outside `ai` (manifest check `ai-write-outside-ai`, Milestone 2 task 17) |
| `app_ai_tutor` | Tutor runtime | Reads `ai.content_chunks` (D3 rule for chunks) and its own conversation data. **No `USAGE` on `assessment` or `assessment_secure`**; its IAM role is denied the S3 prefix that holds item bodies (`assessment/items/`) |
| `app_ai_grader` | AI grading runtime | Reads `assessment_secure.item_keys` and the attempt it grades; inserts `assessment.grading_evidence` and its own `ai.agent_runs` rows (`purpose = 'grading'`, `student_id` required) under its own policy |
| `app_scoring` | Scoring service: deterministic scoring, recording human and AI grade proposals, releases, course results | Reads `assessment_secure.item_keys`; inserts `grade_revisions`, `grade_criterion_scores`, `grade_releases`, `current_grades`, `course_result_*` under named policies. The API calls it after the OpenFGA check of the marker, moderator or registrar |
| `app_ai_ingest` | Retrieval ingestion | The only writer of `ai.content_chunks`, within `app.tenant_ids()` (03 §2.19) |
| `app_outbox_relay` | Outbox relays | `SELECT` on its module's outbox and read/write on its `outbox_relay_state` only |
| `app_audit_sealer` | Audit sealer (one per cluster) | Reads `audit.events`; writes `chain_entries`, `seals`, `anchors`, `sealer_state` |
| `app_audit_reader` | Audit read API (`security_auditor`) | **Read only:** `SELECT` on `audit` tables under the D3 scope rules |
| `app_reporting` | Reports on the reader | **Read only:** `SELECT` on the tables its manifest lists, through `SELECT` policies with the same `app.tenant_ids()` / `app.scope_all()` rules as `app_api`; no `Gx`, no `sensitive` |
| `app_consistency` | Nightly consistency jobs (D9) | **Read only** on business tables: `SELECT` on key and reference columns only (column grants), through `SELECT` policies `TO app_consistency`; it writes nothing in the database (findings go to logs and alerts) |
| `app_refdata_sync` | Control-plane push of `R` data (D2) | Writes `R` tables only |
| `app_migrator` | Migrations only | Owns the tables. **Never used at runtime:** no app service has its credentials; CI fails if a runtime config names it |

  `NOLOGIN` owner roles of `SECURITY DEFINER` functions (`fn_…`, D3) are not login roles and hold only the grants their functions need.
- **Answer keys** live in the `assessment_secure` schema. Only `app_ai_grader` and `app_scoring` have `USAGE` on it. A CI **allowlist test** connects as every login role in the table above and expects `permission denied` on `assessment_secure.item_keys` for all except `app_ai_grader` and `app_scoring` (AI-TEACH-08).
- **Ingestion for retrieval** runs as `app_ai_ingest`, takes only content assets not classified as assessment, and records the embedding model on every chunk.

### D18. Column and type conventions
- **State machines** use `text` with a `CHECK` list. To change a list: add the new constraint `NOT VALID`, then `VALIDATE` it, then drop the old one.
- **Vocabularies that grow or are exchanged with partners** (grading basis, credit type, session type, hold type, achievement type, ticket kind) are **lookup tables** in the owning module, seeded from the standard (OneRoster, Ed-Fi, Open Badges), with an `ext:` prefix for IVU extensions.
- **No PostgreSQL `ENUM` types.**
- **`jsonb`** only for data read whole and never filtered, joined or enforced: application form answers, settings, frozen formula snapshots. Anything security-relevant or queried gets real tables (for example agent tools and retrieval sources).
- **Numbers:** money in minor units (D5); rates in basis points (`*_bp`); scores and credits in hundredths (`*_x100`, so 7.5 ECTS is `750`). No floating point.
- **Data classification on every column:** `COMMENT ON COLUMN … IS 'class=pii'` (or `public`, `internal`, `confidential`, `sensitive`, `exam_content`). A CI check fails on unclassified columns. Log redaction, outbox checks and CDC masking read these tags.
- **Naming:** `snake_case`, plural table names, schema prefix (`sis.course_enrollments`).

### D19. Indexes and query discipline
- Every foreign key and every loose reference that is queried has an index.
- Tenant-owned tables: every index starts with `tenant_id` (except the outbox relay index, D3).
- **Academic tables need two access paths:** by student (`student_id` first) for RLS and student screens, and by the parent (`delivery_id`, `course_offering_id`, `section_id`) for staff lists.
- Partial indexes for active rows (`WHERE status = 'active'`).
- No index without a query that needs it. `pg_stat_statements` is reviewed monthly; queries over 200 ms are logged.
- **Keyset pagination** with composite cursors that end in `id`, for example `(created_at, id)` or `(status, created_at, id)`. Never `OFFSET` on large tables. Every list has a maximum page size.

### D20. Safe schema changes (migrations)
- **SQL migrations are the source of truth.** drizzle-kit output is only a draft, reviewed and edited, because drizzle-kit does not produce partitioning, exclusion constraints, triggers, `FORCE ROW LEVEL SECURITY` or `xid8` defaults. Drizzle table definitions are for typed queries only.
- **CI** applies all migrations to a fresh PostgreSQL and compares `pg_dump --schema-only` with a committed snapshot. Squawk (a migration linter) runs on the SQL.
- **Two phases per release:** *pre-deploy* migrations only add (tables, nullable columns, indexes); *post-deploy* migrations remove, validate and tighten (drop columns, `VALIDATE CONSTRAINT`, `SET NOT NULL` through a validated check).
- **Expand and contract:** add → write to both → backfill in small batches (background jobs, not migrations) → switch reads → remove later.
- **Foreign keys and `CHECK`s** are added `NOT VALID`, then validated in a separate step.
- **Locks:** `lock_timeout` 2–5 s with automatic retry and backoff; `statement_timeout` on every migration. Better to abort a deploy than to block users.
- **Indexes** are built `CONCURRENTLY`. On a partitioned table: build the index concurrently on each partition, then `CREATE INDEX … ON ONLY parent`, then `ALTER INDEX … ATTACH PARTITION`. Squawk allows this pattern.
- **Pooler reconnect** (`RECONNECT` in PgBouncer, or a pool restart) after DDL that changes a result type, to avoid "cached plan must not change result type".
- **Rehearse a module move** (step 3) in staging during Milestone 1: logical replication, index build after the copy, read comparison, LSN check, pause at the pooler, switch, reverse replication for rollback. Practise it before the trigger fires (Figma, Notion).

### D21. Connections, pooler and routing
- A **connection pooler** sits in front of Aurora. Each service role (D17) has its own pool; the API has separate `app_api` and `app_api_hq` pools, each with a writer and a reader client.
- **Tenant context is transaction-local:** `SET LOCAL app.tenant_ids = '…'`, `SET LOCAL app.person_id = '…'`, or `set_config(…, true)`. `SET LOCAL` cannot take bind parameters, so the statement is built as a string. **Only one data-layer helper may build it.** The helper checks every value against the lower-case UUID pattern `^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$` (and `scope_all` against `on` / `off`) and throws before sending anything if one fails. A unit test feeds it quotes, semicolons, comments and over-long arrays and expects a throw; a lint rule fails on `SET LOCAL` or `set_config` anywhere else in the code.
- **Phase 0 test (kept):** AWS documents that RDS Proxy does not pin on `SET LOCAL` but lists `set_config` among pinning causes. Test both through RDS Proxy (pinning metric, cross-tenant test). Also test that the context never survives a rolled-back transaction or an error mid-transaction. If RDS Proxy pins, use **PgBouncer in transaction mode** with `max_prepared_statements` enabled.
- **Writer and reader:** every write, money and grade flow, and read-your-own-write screen uses the writer. Reports, dashboards, catalog and search use the reader. A lag guard sends reads back to the writer if the replica is more than a few seconds behind.

### D22. Analytics never runs on the main database
- Reporting is fed by **CDC** into a warehouse (Aurora zero-ETL to Redshift, or logical replication to ClickHouse; chosen in Phase 2, with the quality dashboards). Learning-activity events go straight there.
- CDC applies the column classification tags (D18): personal data is dropped, person IDs become per-purpose pseudonyms (D14).
- Franchise dashboards read the warehouse, with small-cohort suppression (OPS-11). Franchise-wide academic lists at scale also go there (step 6 note).

### D23. Cells and the control plane
- **The global control plane** (small) holds: the tenant and territory registry, `tenant_domains` (routing), country policies, the global student index (`student_id → home cell`, plus the identity HMAC for duplicate detection), and the credential verification index.
- **Reference data** (`ref`, curriculum versions, the role catalog: `core.roles`, `permissions`, `role_permissions`, `role_grantability`, `role_conflicts` and `sod_rules`, privacy purposes, tax codes) is authored in the control plane and pushed to every cell as versioned, immutable rows **with the same UUIDs**. Cells treat it as read-only: it is kind `R` and written only by `app_refdata_sync` (D2). Grants of those roles (`core.role_grants`) stay per cell and tenant-owned (`T`) (decided 2026-12-17).
- **Course offerings and everything under them are per cell** (`course_offerings.cell_code`). A centrally taught course with students in two cells runs as one offering per cell, so forums and live sessions never mix residency-bound data (TEN-06).
- **A student's academic record lives in the cell of their current delivering tenant.** Moving a student or a tenant between cells is an explicit, audited transfer job (OPS-06, TEN-06). The global student index is cached and highly available, because cross-cell calls depend on it.

### D24. Backup and restore
- **Point-in-time recovery** window: 35 days. Snapshot copies go only to regions on the cell's residency allow-list (TEN-06). The key store (D14) has its own 7-day retention.
- **Tenant-aware restore** (TEN-08): restore the cluster to a side cluster at the chosen time, then copy one tenant's rows by `tenant_id` (and, for academic data, by the set of students linked to it in `sis.student_tenant_links`) into `restore_*` staging schemas, check, then merge through the owning module. Restored audit events are never re-chained; the restore writes its own audit record.
  - **Privacy after a restore.** Before the merge, the runbook re-applies every erasure completed and every legal-hold change made in the live cluster **after the restore point** (from `privacy.dsr_requests`, `dsr_tasks` and `legal_holds`), so restored rows never bring back erased data or drop a hold. A restored DEK that was destroyed after the restore point is not restored: the key store is separate (D14).
  - **`restore_*` schemas** get no grants to any app role (only `app_migrator` and the restore operator), and are dropped as soon as the merge is checked, at most 7 days after the restore. A daily job alerts on any `restore_*` schema older than 7 days.
- **Quarterly restore drill** that measures the recovery time at the year-3 database size against RTO ≤ 4 h (NFR-05).

---

## 4. Entity map

Columns and ERDs are in `03-data-model.md`. This map fixes ownership, keys and partitioning.

| Schema | Main tables | Kind (D2) | Isolation key | Partitioned |
|---|---|---|---|---|
| `ref` | countries, currencies, languages | R | — | — |
| `core` | tenants, tenant_parents, tenant_closure, tenant_domains, persons, person_pii, person_identifiers, person_tenant_links, guardianships, accounts, service_principals, memberships, roles, permissions, role_permissions, role_grantability, role_conflicts, role_grants, invitations, access reviews, files | Gr (tenants); R (role catalog); G; T (memberships, invitations, role_grants, files); Pn; tenant tree and person links scope-defining | `tenant_id`; person scope for PII | — |
| `privacy` | purposes, notices, notice_versions, consent_events, dsr_requests, dsr_tasks, retention_rules, legal_holds, pseudonym_keys | R; G (pseudonym_keys); T | `tenant_id` | — |
| `franchise` | applications, owners, due diligence, agreements and versions, territories (admin-area tree), territory rights, centres, rooms, bookings, staff checks | T (territories R) | `tenant_id` | — |
| `curriculum` | programs, courses and versions, requirements, prerequisites, equivalencies, outcomes, units, content assets, grade schemes, academic rules, credit types | R | — | — |
| `admissions` | leads, lead disputes, duplicate checks, catalog entries, applications, documents, eligibility decisions, offers, offer conditions, decision appeals, credit transfer requests | T (leads, catalog); H (applications and children) | `tenant_id` / `handling_tenant_id` / self | — |
| `sis` | calendars, sessions, session dates, intakes, students, **student_tenant_links**, program enrollments, offerings, sections, memberships, section staff, course enrollments, waitlists, course result revisions and releases, standings, holds, external credits, requirement exceptions, degree audits, transfers, clearances | S (calendar, offerings, sections G) | `student_id` | — |
| `classroom` | sessions, recordings, attendance, progress, forums, posts | S, G and C (posts, recordings) | `student_id`; `section_id` for C | progress (hash) |
| `assessment` | assessments, groups, blueprints, rubrics, items, deliveries, sittings, attempts, attempt items, responses, autosave history, submissions, overrides, exemptions, grade revisions, criterion scores, releases, current grades, grading evidence, calibrations, moderation, appeals, integrity, incidents | S, G and Gx (items, item versions, delivery items) | `student_id` | attempt_responses, autosave_history |
| `assessment_secure` | item_keys | Gx (`app_ai_grader` and `app_scoring` only) | — | — |
| `ai` | agent configs and versions, tools, sources, evaluations, kill switches, conversations, agent runs, citations, tool calls, escalations, content chunks, learner memory | G, T, S and M (conversations, runs, citations, tool calls) | `tenant_id` / `student_id` | agent_runs, citations, tool_calls |
| `finance` | exchange rates, tax codes and rates, fee schedules, invoices, credit notes, payments, allocations, refunds, disputes, provider events, ledger accounts, balances, periods, journal entries and lines, revenue schedules, settlements, payouts, statements, reconciliation | T (rates and tax R) | `tenant_id` | — (never) |
| `credentials` | achievements, awards, award approvals, issued credentials, status events | R and S | `student_id` | — |
| `compliance` | country policies, program authorizations, partnerships, audits, findings, corrective actions, teach-out plans | R and T | `tenant_id` | — |
| `services` / `sensitive` | tickets; case notes, case access, accommodations, identity verifications | T and S | `tenant_id` / subject | — |
| `notifications` | templates, preferences, deliveries, delivery keys | G, Pn, T | `tenant_id` / person | deliveries |
| `integrations` | LTI registrations, deployments, contexts, resource links, line items, score receipts; roster changes | G, T, S | `tenant_id` / `student_id` | — |
| `audit` (one per cluster) | events, chain_entries, seals, sealer_state, anchors, verifications, detail_schemas | T (events, chain_entries, seals, sealer_state; stream = tenant in this cluster); G (anchors, verifications, detail_schemas) | `tenant_id` | events, chain_entries |
| every module | outbox, outbox_relay_state, idempotency_keys, status_history | T | `tenant_id` | outbox |

---

## 5. Effect on Milestone 0 tasks

The task list in `docs/milestones/m0-foundation.md` is updated to match.

| Task | What changes in v2 |
|---|---|
| 3 (local stack) | PostgreSQL pinned to the **same major as the chosen Aurora version**, with `pgvector`, `pg_partman` 5.2+ and `btree_gist` (D1) |
| 7 (database and migrations) | SQL-first migrations, schema-snapshot diff and Squawk in CI (D20); per-service login roles and pools from the D17 table, with the role-attribute checks run for **every** login role and `app_migrator` never used at runtime; `app.uuidv7()` wrapper or shim (D1); the cross-module statement and transaction guard, allowing exactly `INSERT INTO audit.events` (D9); RLS manifest check with the D2 kinds, per-command policies, the `scope_defining` write check and the `SECURITY DEFINER` checks (D3); child-partition grant job (D3); the context helper with its UUID validation test (D21); Phase 0 checks for pg_partman 5.2+ and `uuidv7()` |
| 8 (tenants and RLS) | HQ tenant row and `app.hq_tenant_id()`; `PRIMARY KEY (tenant_id, id)` template; `tenant_parents` + `tenant_closure` written only by `core.create_tenant()` and `core.reparent_tenant()` under the advisory lock, with the per-type source rule (`region` / `country` by HQ only; franchise and centre types need an approved source row, built with the franchise module) (D13); per-command policy template with InitPlan wrappers, `TO` roles and `app_api_hq` write policies (D3); `scope_all` activation rules (D3); pooler test for `SET LOCAL` vs `set_config` plus the leak-after-rollback test (D21); the academic policy prototyped on fixture tables with recorded `EXPLAIN` plans (D4) |
| 9 (audit log) | Two-stage seal: insert-only events, sealer, chain entries, signed seals, empty-period seals, verifier; one `audit` schema and sealer per cluster; forced insert-time columns; `audit.detail_schemas` and the plain-`details` trigger; self-scope insert policy for HQ-stream events; unsealed-event alert; OCSF fields; no raw personal data (D12) |
| 10 (outbox and idempotency) | Outbox per module with `actor_id`, forced `id` and `writer_xid`, the `xid8` horizon relay and drop-only-when-published (D13); idempotency scoped by `(tenant_id, principal_id, key)` with request hash, and the self-scope policies for HQ-tenant rows (D4) |
| 12 (memberships) | `persons.identity_hmac`, encrypted `person_pii` with blind indexes and a key-store interface with a fake provider (D14); memberships for staff only (D4), created only by `core.accept_invitation()` (invitee's own session) or `core.create_staff_person()`, with `core.invitations`; `person_tenant_links` written only by `core.apply_person_link()`, which checks the membership path or reads the source outbox row (D3); the role catalog loaded as `R` data through `app_refdata_sync` (D16); `role_grants` with object scope, `status`, approval checks that fail on NULL, approver ≠ grantee trigger, and break-glass second-approver rules (D16); `roles.allows_global_scope`; `role_grantability`; race-safe, scope-aware separation of duties (D16) |
| 13 (authorization) | Object-scoped roles in the OpenFGA model; drift check job writing `core.authz_sync_runs`; revocation-delay test (≤ 60 s) and cache expiry at the earliest `valid_to` (D16) |
| 14 (first slice) | `POST /v1/tenants` calls `core.create_tenant()`; the slice shows a sealed audit event written in the same transaction (the guard's one exception), a relayed outbox event and a 422 on a reused idempotency key with a different body |

---

## 6. Risks

| Risk | Mitigation |
|---|---|
| Aurora lacks pg_partman 5.2+ or `uuidv7()` | Phase 0 check. Fallbacks: `PRIMARY KEY (id, created_at)` with our own partition job (D10); app-generated UUIDv7 |
| The academic RLS policy is slow for large franchises | Phase 0 load test with fixed targets (D4), done 2026-12-21: array policy, keyed queries; projection not needed |
| Loose references let orphans in | Owning-module API check on insert; nightly consistency job; almost no hard deletes |
| A long transaction holds back the audit and outbox horizon | Alert at 5 minutes; backfills commit in small batches; `idle_in_transaction_session_timeout` |
| RDS Proxy pins on transaction-local settings | Phase 0 test; PgBouncer in transaction mode as fallback |
| Composite tenant keys add friction to ORM code | One data-layer helper; Drizzle supports composite keys |
| Erasure is not complete until key-store backups expire | Short key-store retention (7 days), stated in the privacy impact assessment |
| AI history grows faster than planned | Metadata-only rows, monthly partitions, 13 months hot; grading evidence separate; quotas per tenant |
| Hot tenant ("noisy neighbour") | Rate limits and quotas (TEN-08); step 5 |
| OpenFGA drifts from `core` | Hourly drift job with repair; revocation SLO alert |
| More tables to build than v1 | Tables are built in the module task that needs them; M0 builds only `core`, `audit`, the outbox and idempotency (03 §6 lists the rest) |

---

## 7. Sources for the scaling facts

The full list of case-study sources, with what each taught us, is in `04-database-review.md` section 3. The facts this document relies on directly:

- PostgreSQL partitioning rules (unique keys must include the partition key): [PostgreSQL docs](https://www.postgresql.org/docs/current/ddl-partitioning.html)
- pg_partman UUIDv7 partitioning (`p_time_encoder`, `partman.uuid7_time_encoder`): [pg_partman docs](https://github.com/pgpartman/pg_partman/blob/development/doc/pg_partman.md), [5.2.4 release](https://www.postgresql.org/about/news/pg_partman-524-released-2995)
- RLS performance (InitPlan wrappers, indexes, `IN (subquery)` rewrite): [Supabase](https://supabase.com/docs/guides/troubleshooting/rls-performance-and-best-practices-Z5Jjwv)
- RDS Proxy pinning rules: [AWS docs](https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/rds-proxy-pinning.html)
- Loose foreign keys and cross-database guards: [GitLab docs](https://docs.gitlab.com/development/database/loose_foreign_keys/), [GitLab multiple databases](https://docs.gitlab.com/development/database/multiple_databases/)
- Ledger patterns: [Modern Treasury](https://docs.moderntreasury.com/ledgers/docs/lock-on-account-balance-or-version), [TigerBeetle currency exchange](https://docs.tigerbeetle.com/coding/recipes/currency-exchange/), [Square Books](https://developer.squareup.com/blog/books-an-immutable-double-entry-accounting-database-service/)
- Audit sealing: [AWS CloudTrail log file integrity](https://docs.aws.amazon.com/awscloudtrail/latest/userguide/cloudtrail-log-file-validation-intro.html), [transparency.dev](https://transparency.dev/verifiable-data-structures/), [OCSF API Activity](https://schema.ocsf.io/1.3.0/classes/api_activity)
- Aurora Limitless limits: [AWS docs](https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/limitless-reqs-limits.html)
- PostgreSQL 18 `uuidv7()` on Aurora: [AWS Database Blog](https://aws.amazon.com/blogs/database/postgresql-18-on-amazon-aurora-and-amazon-rds-security-monitoring-and-developer-enhancements/)

---

## 8. Decisions (approved on 2026-12-17)

DB-1 to DB-8 are the v1 decisions, updated for v2. DB-9 to DB-21 are new. The owner approved all of them on 2026-12-17 as written below. Later rulings that refine them are in the Decisions table that follows.

| # | Decision | What was approved |
|---|---|---|
| DB-1 | IDs and primary keys | UUIDv7 everywhere; `PRIMARY KEY (tenant_id, id)` on tenant-owned tables; `UNIQUE (student_id, id)` on academic parents; student numbers one HQ series per cell (D1) |
| DB-2 | Data ownership | Three kinds of data; HQ is a real tenant row; `tenant_id` never NULL; academic records owned by HQ and keyed by student (D2) |
| DB-3 | Tenant walls in the database | Composite tenant keys, RLS with `FORCE`, the policy template, a separate `app_api_hq` role for all-tenant scope, and the CI manifest check (D3) |
| DB-4 | Module boundaries | No foreign keys across schemas, `core` included; loose references checked by API and a nightly job; a test guard against cross-module joins and transactions; outbox and idempotency per module (D9) |
| DB-5 | Money | **Decided on 2026-12-17:** `bigint` minor units plus currency code; exchange rates `numeric(20,10)` (D5) |
| DB-6 | Partitioning and big data | Partition by UUIDv7 `id` with pg_partman 5.2+ (fallback `PRIMARY KEY (id, created_at)`); no foreign keys into partitioned tables; AI content and learning events out of the main database (D10, D11) |
| DB-7 | Scaling path | Replicas → bigger instance → module out → new cell → franchise out (operational data only; academic record stays in the cell) → no sharding planned (§2) |
| DB-8 | Pooler | Test `SET LOCAL` and `set_config` pinning on RDS Proxy in Phase 0, plus the leak-after-rollback test; PgBouncer as fallback (D21) |
| DB-9 | Academic access | `delivering_tenant_id` immutable; access only through `sis.student_tenant_links` with the array policy (`student_id = ANY (in-scope array)`); memberships for staff only; Phase 0 load test (D4) |
| DB-10 | Audit design | Two-stage seal with signed, chained seals, empty-period seals, hourly S3 anchors and a verifier; OCSF fields; no raw personal data; business status history in module tables (D12, D8) |
| DB-11 | Ledger model | Posted-only ledger; accounts per currency; per-currency balance; explicit FX; accounting periods; deferred tuition revenue; credit notes instead of voids; allocations, refunds, disputes, reconciliation; `journal_lines` never partitioned (D6) |
| DB-12 | Privacy and key store | `privacy` schema; keyed HMACs and blind indexes; per-purpose analytics pseudonyms; person keys in a separate store with 7-day backups (recommended: small separate PostgreSQL; alternative: DynamoDB). Needs a privacy impact assessment statement on erasure timing (D14) |
| DB-13 | Franchise leads | Leads keep their own encrypted contact data; a global person is created only at application; duplicate check returns no data (D14, OPS-02) |
| DB-14 | Authorization data | Object-scoped grants; grant lifecycle with approval and revocation; `role_grantability` junction; race-safe, scope-aware separation of duties; access reviews; hourly OpenFGA drift job; revocation within 60 s (D16) |
| DB-15 | Academic record layer | Course result revisions as the transcript and GPA source; versioned grade schemes; `credits_x100` + credit type; typed nested sessions; sections and section staff; holds; waitlists; degree-audit rules; external credits; achievements / awards / issued credentials; LTI and OneRoster tables (03 §2.5–§2.7, §2.12, §2.16) |
| DB-16 | AI data retention | `agent_runs` 13 months; `assessment.grading_evidence` permanent with S3 Object Lock; AI payloads never in `core.files` (D11, D17) |
| DB-17 | Database roles | One login role and pool per service; answer keys in `assessment_secure`, readable only by grading; CI test that the tutor role is denied (D17) |
| DB-18 | Hash partitioning | `classroom.progress` hash-partitioned by `student_id` (16); `attempt_responses` range-partitioned by `attempt_id` instead of hash (D10) |
| DB-19 | Territories | An admin-area hierarchy (ISO 3166-2 and below) with a closure table and an overlap check by ancestry under an advisory lock; PostGIS only when address-in-territory queries are needed. Replaces v1 DM-3 (03 §2.4) |
| DB-20 | Migrations | SQL-first migrations; pre/post-deploy split; `NOT VALID` then `VALIDATE`; lock timeout with retry; per-partition index procedure; schema-snapshot diff in CI; module-move rehearsal in Milestone 1 (D20) |
| DB-21 | Cells and backup | Control plane authors reference data with stable UUIDs; offerings per cell; academic record in the current delivering tenant's cell; tenant-aware restore runbook and quarterly drill (D23, D24) |

## Decisions

| # | Decision | Date |
|---|---|---|
| 1 | DB-5: money stored as `bigint` minor units plus `currency char(3)`; exchange rates `numeric(20,10)`. | 2026-12-17 |
| 2 | DB-1 to DB-4 and DB-6 to DB-21 approved as recommended in section 8. | 2026-12-17 |
| 3 | Default royalty basis is **net cash received** (tuition collected minus refunds), as in the SRS settlement example; a franchise agreement may state another basis. | 2026-12-17 |
| 4 | DM-6: after a transfer, the old franchise has no access to the academic records it delivered once the link closes; it keeps only its own finance records (D4). | 2026-12-17 |
| 5 | DM-7: working exam answers are kept for the appeal window + 30 days, then dropped with their partition; the submission package in S3 is the permanent copy (D10). | 2026-12-17 |
| 6 | Royalty basis clarified: "net cash received" = tuition collected minus refunds and lost chargebacks; taxes collected (VAT, sales tax) are excluded from the base because they are not revenue. `royalty_rules.basis` defaults to `net_receipts`; an agreement may override it (D6). | 2026-12-17 |
| 7 | Audit across clusters: one `audit` schema and one sealer per database cluster, one stream per tenant per cluster. `INSERT INTO audit.events` is the single cross-schema write allowed inside a business transaction; the cross-module guard allows exactly this (D9, D12). | 2026-12-17 |
| 8 | The role catalog (`core.roles`, `permissions`, `role_permissions`, `role_grantability`, `role_conflicts`, `sod_rules`) is HQ-defined reference data, authored in the control plane and synced to cells as kind `R`, written only by `app_refdata_sync`. `core.role_grants` stays per cell (`T`) (D16, D23). | 2026-12-17 |
