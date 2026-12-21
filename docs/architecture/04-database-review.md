# IVU Database Design Review: Findings and Decisions

**Status:** Approved v2 (2026-12-17) · **Date:** 2026-12-17 · **Milestone:** M0, task 5
**Reviews:** `docs/research/research_notes/IVU database design review/` — `independent_review.md`, `saas_scaling_case_studies.md`, `ledger_audit_rbac_privacy.md`, `edtech_and_standards.md`.
**Result:** `02-database-design.md` v2 (rules) and `03-data-model.md` v2 (tables), both approved on 2026-12-17 (DB-1 to DB-21, DM-6, DM-7, the royalty default). A pre-merge review of the pull request (PR #3) is recorded in section 4.

## Answer first

- **147 findings** from four reviews: **142 fixed** in v2, **2 rejected** with a reason, **3 deferred** with a trigger (plus 4 more deferred items with triggers in 1.5, such as the remaining S16 tables).
- Every must-fix finding is fixed. Where a reviewer's fix was replaced by a different one, the problem is still solved (section 1.6).
- Severity: **Must** = blocks approval or the first build of a module; **Should** = fix before the module that uses it; **Nice** = improves quality.
- "Where fixed" points to 02 rules (`D…`) or 03 sections (`03 §…`).
- **Pre-merge review (PR #3):** 33 findings from a security review and a domain review (2 blockers, 22 should-fix, 9 nits), then 11 more from a verification round (1 blocker, 9 should-fix, 1 nit). **All 44 are fixed** within the approved decisions; none rejected or deferred (section 4).

---

## 1. Finding register

### 1.1 Independent review (`independent_review.md`)

| ID | Finding | Severity | Decision | Where fixed |
|---|---|---|---|---|
| M1 | Partitioned tables: `PRIMARY KEY (id)` invalid with a `created_at` key; FKs into partitions block drops; notification dedupe breaks at month edges; citations lack the partition column | Must | **Fixed**, with a different fix: partition by the UUIDv7 `id` (pg_partman 5.2+) so `PRIMARY KEY (id)` is legal; `(id, created_at)` only as the fallback; no FKs into partitioned tables; children share the run's id range; `delivery_keys` dedupe table | D1, D10; 03 §2.10, §2.15 |
| M2 | Grading AgentRuns dropped after 13 months | Must | **Fixed:** permanent `assessment.grading_evidence`, S3 Object Lock | D17; 03 §2.9 |
| M3 | One `core.files` row per AI call (~2B rows/year) | Must | **Fixed:** S3 keys and hashes on the run; `core.files` for human documents only | D11; 03 §2.10 |
| M4 | `delivering_tenant_id` updated on append-only rows; cross-module composite FK impossible | Must | **Fixed:** immutable fact; access only through `sis.student_tenant_links` (lead decision: in `sis`, not the reviewer's `core.student_access`); API check + nightly job across modules | D4; 03 §2.7, §3.2 |
| M5 | `person_pii` and ~20 student tables have no RLS column | Must | **Fixed:** every `S` table carries `student_id`; `person_pii` policy via `core.person_tenant_links`; admissions children use an `IN (parent)` policy; CI manifest | D3, D4, D14; 03 §2.2, §2.6 |
| M6 | Franchise leads linked to global persons leak PII (OPS-02) | Must | **Fixed:** tenant-owned encrypted lead contacts; person created at application; no-data dedupe function | D14; 03 §2.6, §3.2 |
| M7 | NULL `tenant_id` for HQ breaks RLS and uniqueness | Must | **Fixed:** HQ is a tenant row; `tenant_id` never NULL; `visibility` column for shared content | D2; 03 §2.10 |
| M8 | Audit head row serialises writes; HQ catch-all stream; deadlocks; unverifiable jsonb hash | Must | **Fixed:** two-stage seal with `xid8` horizon, sealer-assigned sequence, canonical bytes, signed seals | D12; 03 §2.17 |
| M9 | PII in audit, outbox and idempotency bodies; key location; no blind index; unkeyed hash; emergency contact jsonb | Must | **Fixed:** no raw PII in payloads; key store outside DB backups; `*_hmac` blind indexes; keyed `identity_hmac bytea`; contact moved to `person_pii` | D12, D13, D14; 03 §2.2 |
| M10 | Outbox relay skips late commits; drops can delete unpublished events; relay RLS | Must | **Fixed:** `xid8` horizon cursor (append-only outbox, no `published_at`); drop only below the cursor; `app_outbox_relay` role | D13; 03 §2.18 |
| M11 | Ledger: no per-currency balance, lines added later, no period close, missing refunds, credit notes, allocations, reconciliation, tax, webhooks; global provider ref; invoices editable; awards without currency; "partition later" | Must | **Fixed** (all eight points); `journal_lines` never partitioned. Reviewer's `functional_amount_minor` replaced by explicit FX clearing accounts (lead decision) | D6; 03 §2.11 |
| M12 | No course result, grading regulations, attempt→enrollment link, served-item record, accommodations, deadlines, duplicate guard | Must | **Fixed:** `course_result_revisions`, grade schemes + academic rules versions, `attempts.course_enrollment_id`, `attempt_items`, `sensitive.accommodations`, `session_dates`, partial unique index | 03 §2.5, §2.7, §2.9, §2.14 |
| M13 | No award authorization, grader calibration or consent records | Must | **Fixed:** `awards` + `award_approvals`, `assessment.grader_calibrations`, `privacy.consent_events` | 03 §2.3, §2.9, §2.12 |
| M14 | Idempotency key scope can replay another user's response | Must | **Fixed:** `(tenant_id, principal_id, key)` + request hash; no body; scoped submission and journal keys | D13; 03 §2.18 |
| M15 | Write-skew races on tenant cycles and SoD; duplicate conflict pairs | Must | **Fixed:** advisory locks; `CHECK (role_a_id < role_b_id)` | D13, D16; 03 §2.2 |
| S1 | FKs to `core` contradict "module moves by connection string" | Should | **Fixed:** no cross-schema FKs at all; scope tables replicated on a move | D9, §2 step 3 |
| S2 | `item_versions` immutable yet holds `exposure_count`, `embargo_until` | Should | **Fixed:** exposure from `attempt_items`; `item_release_states` | 03 §2.9, §3.1 |
| S3 | Item bank and tutor wall depend on app discipline | Should | **Fixed:** per-service roles; `assessment_secure`; CI denial test | D17 |
| S4 | RLS template, leakproof search, partitions, cross-tenant job roles | Should | **Fixed** | D3 |
| S5 | Status history only in the audit log | Should | **Fixed:** `<module>.status_history` | D8; 03 §2.18 |
| S6 | Territory overlap misses nested and cross-tenant cases; no exceptions or agreement link | Should | **Fixed:** admin-area tree + closure, ancestry check under lock, `territory_exceptions`, `agreement_version_id` (DB-19) | 03 §2.4 |
| S7 | Tenant hierarchy has no history and no fast descendants | Should | **Fixed:** `tenant_parents` + `tenant_closure` | 03 §2.2 |
| S8 | Student number per franchise; invoice series scope; lock timing | Should | **Fixed** | D1, D13; 03 §2.11 |
| S9 | `grantable_by_role_ids uuid[]` | Should | **Fixed:** `role_grantability` | D16; 03 §2.2 |
| S10 | jsonb for offer conditions, retrieval scope, tools, blueprint | Should | **Fixed:** real tables | D18; 03 §2.6, §2.9, §2.10 |
| S11 | Dual approval as overwritable columns | Should | **Fixed:** `payout_account_versions`, `settlement_approvals`, refund CHECK | 03 §2.11 |
| S12 | Settlements not reproducible | Should | **Fixed:** `settlement_lines`, `formula_snapshot`, `calc_sha256` | 03 §2.11 |
| S13 | No `date` vs `timestamptz` rule | Should | **Fixed** | D7 |
| S14 | Autosave TOAST churn and doubled writes | Should | **Fixed:** hash skip, history on change, daily partitions, fillfactor, k6 test | D10; 03 §2.9, §5 |
| S15 | Contradictions between 02 and 03 | Should | **Fixed:** all rows resolved (delegations merged, `security_events` merged into audit, catalog entries, awards, templates added; others in 03 §6) | 02 §4; 03 §2, §6 |
| S16 | ~30 SRS requirements without tables | Should | **Fixed** for kill switches, tool calls, conversations, evaluations, identity verification, exam centres/incidents, staff checks, agreement services, tenant domains, onboarding, waitlists, decision appeals, equivalences, partnerships, authorization columns, units, legal holds, exports, integrations; **Deferred** for the rest with milestones (row D-1) | 03 §2, §6 |
| S17 | Cells: source of reference data, offerings across cells | Should | **Fixed** | D23 |
| S18 | Backup, PITR, tenant-aware restore | Should | **Fixed** | D24 |
| S19 | drizzle-kit will not produce this DDL | Should | **Fixed:** SQL-first, schema diff | D20 |
| S20 | Missing uniqueness constraints | Should | **Fixed** (all eight) | 03 §2 |
| S21 | No database backstop for "no sole AI final decision" | Should | **Fixed:** release gate trigger (calibration kept in `assessment` so the check stays in-module) | 03 §2.9 |
| S22 | Chunks lack embedding model; HNSW selectivity; assessment ingestion | Should | **Fixed** | D17; 03 §2.10, §5 |
| S23 | `students.status` duplicates enrollment state | Should | **Fixed:** removed | 03 §2.7, §3.1 |
| S24 | `sensitive` rows cannot be scoped | Should | **Fixed:** scope columns + `case_access` | D15; 03 §2.14 |
| N1 | PK `(tenant_id, id)` | Nice | **Fixed** (lead decision) | D1 |
| N2 | UUIDv7 reveals creation time | Nice | **Fixed:** stated; public codes | D1 |
| N3 | Lookup tables vs CHECK lists | Nice | **Fixed** | D18 |
| N4 | Prerequisite OR-groups, elective groups | Nice | **Fixed** | 03 §2.5 |
| N5 | `credentials.status` duplicates revocations | Nice | **Fixed:** derived | 03 §2.12 |
| N6 | Composite keyset cursors | Nice | **Fixed** | D19 |
| N7 | Column classification catalog | Nice | **Fixed** | D18 |
| N8 | `row_version` | Nice | **Fixed** | D8 |
| N9 | pg_partman premake and alerting | Nice | **Fixed** | D10 |
| N10 | Auth cache TTL vs scheduled expiry | Nice | **Fixed** | D16 |

### 1.2 SaaS scaling case studies (`saas_scaling_case_studies.md`)

| ID | Finding | Severity | Decision | Where fixed |
|---|---|---|---|---|
| SC-1 | Franchise screens over student-keyed data become scatter-gather after sharding | Should | **Fixed:** stated as a known cost; such reads move to the warehouse first | §2 step 6, D22 |
| SC-2 | Step 5 does not work for HQ academic data | Must | **Fixed:** silo covers tenant-owned modules only; whole-record moves use step 4 | §2 step 5 |
| SC-3 | D4 contradicts step 3 (FKs to `core`) | Must | **Fixed** (= S1) | D9 |
| SC-4 | Cross-module joins and transactions must be blocked by tooling | Must | **Fixed:** test-time data-layer guard | D9 |
| SC-5 | Shard placement must hash time-ordered keys | Should | **Fixed** | §2 step 6 |
| SC-6 | Make the tenant key part of the PK (Notion hindsight) | Should | **Fixed** | D1 |
| SC-7 | Module schemas do not help sharding | Nice | **Fixed:** stated | §2 step 6 |
| SC-8 | Correct "IDs reveal no counts"; drop surrogate ids on narrow tables | Should | **Fixed** | D1; 03 §2.9, §2.11 |
| SC-9 | RLS: `(select …)` wrapper, `TO role`, EXPLAIN in CI | Must | **Fixed** | D3 |
| SC-10 | Huge `uuid[]` for HQ roles | Should | **Fixed:** `app_api_hq` with `scope_all` | D3 |
| SC-11 | Academic tables need their own index rule | Should | **Fixed** | D19 |
| SC-12 | Explicit tenant filter in queries as well as RLS | Should | **Fixed** | D3 |
| SC-13 | Loose-FK parent check on insert (GitLab) | Should | **Fixed** | D9 |
| SC-14 | Outbox per module | Must | **Fixed** (lead decision) | D9, D13 |
| SC-15 | Partition by UUIDv7 `id` | Must | **Fixed** (lead decision) | D10 |
| SC-16 | No FKs into partitioned tables | Must | **Fixed** | D10 |
| SC-17 | Unique keys on partitioned tables (deliveries, audit) | Must | **Fixed** | D10, D12 |
| SC-18 | Exclusion constraints break if those tables are partitioned later | Nice | **Fixed:** stated | D10 |
| SC-19 | `CREATE INDEX CONCURRENTLY` on partitioned parents | Should | **Fixed:** per-partition procedure | D20 |
| SC-20 | Do not plan to partition `journal_lines` later | Should | **Fixed:** never partitioned | D6 |
| SC-21 | Daily outbox partitions need fast drops and monitoring | Nice | **Fixed** | D10 |
| SC-22 | Use `SET LOCAL` or prove `set_config` does not pin | Must | **Fixed:** both tested in Phase 0 (lead decision keeps it a Phase 0 item) | D21 |
| SC-23 | Leak test after rollback or error | Should | **Fixed** | D21 |
| SC-24 | PgBouncer `max_prepared_statements`; reconnect after DDL | Should | **Fixed** | D20, D21 |
| SC-25 | Pools per module | Nice | **Fixed:** pools per service role | D21 |
| SC-26 | Pre/post-deploy split, `NOT VALID` then `VALIDATE`, lock timeout with retry | Should | **Fixed** | D20 |
| SC-27 | Write and rehearse the module-move runbook | Should | **Fixed:** rehearsal in Milestone 1 | D20 |

### 1.3 Ledger, audit, RBAC and privacy (`ledger_audit_rbac_privacy.md`)

| ID | Finding | Severity | Decision | Where fixed |
|---|---|---|---|---|
| L-1 | Account currency missing; zero-sum passes across currencies | Must | **Fixed** | D6; 03 §2.11 |
| L-2 | FX needs explicit clearing accounts and stored rounding | Must | **Fixed** | D6 |
| L-3 | Effective date and period close | Must | **Fixed** | D6 |
| L-4 | Pending vs posted must be a written rule | Should | **Fixed:** posted only | D6 |
| L-5 | Balance enforcement under concurrency | Should | **Fixed:** `account_balances` with version for enforced accounts only | D6 |
| L-6 | Per-student receivables | Should | **Fixed** | D6 |
| L-7 | Deferred tuition revenue and royalty basis | Should | **Fixed** | D6; 03 §2.11 |
| L-8 | Allocations, provider ref scope, refunds/disputes as rows, credit notes not voids | Must | **Fixed** | D6 |
| L-9 | Provider reconciliation and clearing accounts | Should | **Fixed** | D6 |
| L-10 | Idempotency scope and request hash | Should | **Fixed** | D6, D13 |
| L-11 | Cross-tenant settlement as two linked entries | Should | **Fixed** | D6 |
| L-12 | Versioned tax rates and tax accounts | Should | **Fixed** | 03 §2.11 |
| L-13 | Size: indexes and snapshots | Nice | **Fixed:** period snapshots | D6 |
| A-1 | Lock contention in the business transaction | Must | **Fixed** (= M8) | D12 |
| A-2 | Two-stage seal, signed, empty periods | Must | **Fixed** | D12 |
| A-3 | Verifier job | Must | **Fixed** | D12 |
| A-4 | Day boundaries linked | Should | **Fixed** | D12 |
| A-5 | OCSF fields, denied outcomes | Should | **Fixed** | D12; 03 §2.17 |
| A-6 | PII in `change jsonb` | Must | **Fixed** | D12 |
| A-7 | Separate business history from security audit | Should | **Fixed** (lead decision) | D8, D12 |
| A-8 | Database-level audit (pgaudit, Database Activity Streams) | Should | **Deferred** to the Milestone 1 AWS foundation task; availability checked in Phase 0 | D12 |
| A-9 | Retention per category | Should | **Fixed** | D12, D14 |
| R-1 | SoD ignores inherited scopes; DB enforcement | Must | **Fixed** | D16 |
| R-2 | Object-level SoD as data | Nice | **Fixed:** `sod_rules` | 03 §2.2 |
| R-3 | `grantable_by_role_ids` array | Should | **Fixed** | D16 |
| R-4 | Grant lifecycle fields; no deletion; exclusion | Should | **Fixed** | 03 §2.2 |
| R-5 | Access review data model | Should | **Fixed** | 03 §2.2 |
| R-6 | OpenFGA sync: reconciliation, read-your-writes, revocation SLO | Should | **Fixed:** drift job, 60 s target; critical checks right after a grant read Postgres | D16 |
| R-7 | Is OpenFGA needed for plain RBAC? | Nice | **Rejected:** ADR-004 is approved and object scopes and hierarchy are relationship checks; the drift job removes the dual-write risk. Revisit if check latency or drift becomes a problem in Phase 1 | — |
| R-8 | Franchise custom roles | Nice | **Deferred:** catalog is HQ-only; add `roles.owner_tenant_id` when a franchise needs local roles | — |
| R-9 | Service principals | Should | **Fixed** | 03 §2.2 |
| P-1 | PII escapes `person_pii` (audit, outbox, invoices, notifications, S3, AI, warehouse) | Must | **Fixed:** placement table and legal-retention invoice copy | D14 |
| P-2 | Unkeyed identity hash | Must | **Fixed** | D14 |
| P-3 | Pseudonymous analytics IDs | Should | **Fixed** | D14, D22 |
| P-4 | Crypto-shredding mechanics and backups | Must | **Fixed:** key store outside DB backups (DB-12) | D14, D24 |
| P-5 | Consent model (ISO/IEC TS 27560) | Must | **Fixed** | 03 §2.3 |
| P-6 | Data-subject-request model | Must | **Fixed** | 03 §2.3 |
| P-7 | Retention schedule as data; credential carve-out | Should | **Fixed** | 03 §2.3 |
| P-8 | GDPR as the design bar | Should | **Fixed** | D14 |

### 1.4 EdTech platforms and standards (`edtech_and_standards.md`)

| ID | Finding | Severity | Decision | Where fixed |
|---|---|---|---|---|
| E-1 | UUIDv7 carries no cell; cross-cell calls depend on the global student index | Should | **Fixed:** the index is cached and highly available | D23 |
| E-2 | Two shard keys make franchise academic screens scatter-gather | Should | **Fixed** (= SC-1) | §2 step 6 |
| E-3 | `classroom.progress` and `attempt_responses` need hash partitioning by student | Should | **Fixed** for `progress` (hash, 16). For `attempt_responses`, a range on `attempt_id` was chosen instead: the rows are temporary, so drop-based retention matters more (DB-18) | D10 |
| E-4 | Stored course total / current grade (Moodle `finalgrade`) | Should | **Fixed:** `current_grades` projection, listed as a deliberate copy; course results stored | 03 §2.9, §3.2 |
| E-5 | Roles only tenant-wide; no course-level roles | Must | **Fixed:** object-scoped grants | D16; 03 §2.2 |
| E-6 | No sections or classes | Must | **Fixed:** `sections`, `section_memberships` | 03 §2.7 |
| E-7 | Flat, untyped terms | Must | **Fixed:** calendars, typed nested sessions, session dates | 03 §2.7 |
| E-8 | No class roles for staff; no instructor of record | Should | **Fixed:** `section_staff`, `instructor_of_record_person_id` | 03 §2.7 |
| E-9 | No grade schemes | Must | **Fixed:** versioned schemes and bands | 03 §2.5 |
| E-10 | No course-level result | Must | **Fixed:** `course_result_revisions` + releases | 03 §2.7 |
| E-11 | Integer credits without type | Must | **Fixed:** `credits_x100` + `credit_type`; conversions | 03 §2.5 |
| E-12 | Transcripts are files; credentials not split | Must | **Fixed:** achievements / awards / issued credentials; transcripts generated from data | 03 §2.12 |
| E-13 | No person identifiers; no deletion tombstones for OneRoster | Should | **Fixed:** `core.person_identifiers`; `integrations.roster_changes` | 03 §2.2, §2.16 |
| E-14 | No LTI tables; external scores have nowhere to land | Must | **Fixed:** `integrations` schema mapped into `grade_revisions` (`source = 'lti'`) | 03 §2.16 |
| E-15 | Grading basis and repeat policy on registration | Should | **Fixed** | 03 §2.5, §2.7 |
| E-16 | Holds | Should | **Fixed** | 03 §2.7 |
| E-17 | Transfer credit not in the academic record | Should | **Fixed:** `external_credits` | 03 §2.7 |
| E-18 | Waitlists | Should | **Fixed** | 03 §2.7 |
| E-19 | Cross-listing and equivalency | Should | **Fixed** | 03 §2.5 |
| E-20 | Prerequisite logic AND-only, raw score threshold | Should | **Fixed:** OR-groups, kinds, scheme-code threshold | 03 §2.5 |
| E-21 | Degree-audit rule tree, exceptions, options | Should | **Fixed** | 03 §2.5, §2.7 |
| E-22 | Accommodations and deadline overrides as records | Must | **Fixed** | 03 §2.9, §2.14 |
| E-23 | Incomplete grades, mitigating circumstances | Should | **Fixed** | 03 §2.7, §2.9 |
| E-24 | Leave and intermission need dates | Should | **Fixed:** `program_enrollment_periods` | 03 §2.7 |
| E-25 | Student membership duplicates `delivering_tenant_id` | Should | **Fixed:** memberships staff-only | D4; 03 §3.1 |
| E-26 | Drop and withdraw must write results through one path (Banner lesson) | Should | **Fixed** | 03 §2.7 |
| E-27 | Keep roster roles apart from permission roles | Should | **Fixed** | 03 §3.4 |
| E-28 | Assessment groups, drop-lowest, excused/exempt | Should | **Fixed** | 03 §2.9 |
| E-29 | Lookup tables seeded from standards with `ext:` | Should | **Fixed** | D18 |
| E-30 | Grade band percentages in `_bp` | Nice | **Fixed** | 03 §2.5 |
| E-31 | Publish a naming crosswalk (IVU ↔ OneRoster, LTI, Ed-Fi, PESC, Open Badges) | Nice | **Deferred** to the first integrations task; the research note's table is the draft and some names still need checking | — |
| E-32 | Reserve a cell code in the readable student number | Nice | **Rejected:** a student number must not change when a student moves cell, so it cannot route; routing uses the cached global student index | D1, D23 |

### 1.5 Deferred items and their triggers

| # | Item | Trigger to pick it up |
|---|---|---|
| D-1 | Remaining SRS tables from S16 (aid, procurement, research, placements, labs, groups, marketing claims, surveys) | The module task that builds that area (list in 03 §6) |
| D-2 | pgaudit / Aurora Database Activity Streams (A-8) | Milestone 1 AWS foundation task |
| D-3 | Franchise custom roles (R-8) | First franchise request for a local role |
| D-4 | Naming crosswalk (E-31) | First OneRoster or LTI integration |
| D-5 | Hash partitioning of permanent academic tables | Any of them passes 1 billion rows, or vacuum falls behind (D10) |
| D-6 | PostGIS for territories | A need for "which territory holds this address" queries (DB-19) |
| D-7 | Per-tenant projection of student links | Not needed: the load test (2026-12-21) met its target with the array policy (D4). Only if a re-run of `test:load` misses it |

### 1.6 Reviewer fixes we replaced with a different fix

The problem is solved in each case; only the method differs.

| Finding | Reviewer's fix | v2 fix | Why |
|---|---|---|---|
| M1 | `PRIMARY KEY (id, created_at)` everywhere | Partition by UUIDv7 `id`; `(id, created_at)` only as fallback | Keeps `PRIMARY KEY (id)` and single-column references (lead decision 1) |
| M4 | `core.student_access` | `sis.student_tenant_links` | The academic module owns the link; one table (lead decision 5) |
| M8 | Seals over xid ranges, no per-event sequence | Same horizon, plus a sealer-assigned gap-free sequence in `chain_entries` | Sequence continuity is easy to verify and explain (lead decision 7) |
| M10 | `published_at` + `FOR UPDATE SKIP LOCKED` | `xid8` horizon cursor; outbox stays append-only | Commit-order safe without updates (lead decision 13) |
| M11 | `functional_amount_minor` per line | FX clearing accounts per currency | Explicit FX legs keep each currency balanced on its own (lead decision 8) |
| M12 | `sis.grading_rule_versions` | `curriculum.grade_scheme_versions` + `academic_rules_versions` | Regulations are versioned with the curriculum they belong to |
| S1 | Replicate `core` and keep FKs to it | No cross-schema FKs at all | Lead decision 4 (GitLab loose-FK pattern) |
| S3 | `SET LOCAL ROLE` per request | Separate login roles and pools | No role switching through the pooler, nothing extra to test for pinning |
| S6 | PostGIS now, or an admin-area tree | Admin-area tree | No new extension until address queries are needed |

---

## 2. Totals

| Source | Findings | Fixed | Rejected | Deferred |
|---|---|---|---|---|
| Independent review | 49 | 49 (S16 partly deferred as D-1) | 0 | 0 |
| SaaS case studies | 27 | 27 | 0 | 0 |
| Ledger, audit, RBAC, privacy | 39 | 36 | 1 (R-7) | 2 (A-8, R-8) |
| EdTech and standards | 32 | 30 | 1 (E-32) | 1 (E-31) |
| **Total** | **147** | **142** | **2** | **3** |

---

## 3. What the case studies taught us

| Source | Lesson | Where it shows in v2 |
|---|---|---|
| **Canvas** (Switchman sharding) — [Switchman README](https://github.com/instructure/switchman), [CD2 user id issue](https://community.canvaslms.com/t5/Known-Issues/CD2-Usage-and-representation-of-user-id/ta-p/580194) | Users replicated across shards cause years of bugs and confusing IDs | One global student, HQ-owned and keyed by student; transfers change a link, never copy records (D4) |
| **Moodle** — [Access API](https://moodledev.io/docs/apis/subsystems/access), [Enrolment](https://moodledev.io/docs/apis/plugintypes/enrol), [Grades](https://docs.moodle.org/dev/Grades) | Enrolment is not a role; roles are assigned in a context; a course total is stored and rebuildable | Object-scoped grants, roster roles apart from permission roles, `current_grades` and course results (D16, 03 §3.2) |
| **Open edX** — [studentmodule refactoring](https://openedx.atlassian.net/wiki/spaces/AC/pages/3927375918/courseware+studentmodule+Table+Refactoring), [CSMHE](https://docs.openedx.org/en/latest/community/release_notes/CSMHE/CSMHE_overview.html) | Per-student state and history tables become the biggest tables and block upgrades | `progress` hash-partitioned; answer history partitioned and dropped; xAPI out of the database (D10) |
| **Notion** — [Sharding Postgres](https://www.notion.com/blog/sharding-postgres-at-notion), [The Great Re-shard](https://www.notion.com/blog/the-great-re-shard) | Put the partition key in the primary key; practise moves before you must | `PRIMARY KEY (tenant_id, id)`; module-move rehearsal in Milestone 1 (D1, D20) |
| **Figma** — [Multiple databases](https://www.figma.com/blog/how-figma-scaled-to-multiple-databases/), [Horizontal sharding](https://www.figma.com/blog/how-figmas-databases-team-lived-to-tell-the-scale/) | Split by table group first; validators to find cross-group queries; hash time-ordered keys | Module-out before sharding; the cross-module guard; hash placement (§2, D9) |
| **GitLab** — [Multiple databases](https://docs.gitlab.com/development/database/multiple_databases/), [Loose foreign keys](https://docs.gitlab.com/development/database/loose_foreign_keys/) | Loose foreign keys; cross-database joins and transactions fail in tests | No cross-schema FKs, API check plus nightly job, test guard (D9) |
| **Shopify** — [Pods](https://shopify.engineering/a-pods-architecture-to-allow-shopify-to-scale) | No request may reach across pods; isolation restores resilience | Cells with no cross-cell joins (D23) |
| **Slack** — [Vitess](https://slack.engineering/scaling-datastores-at-slack-with-vitess/) | One tenant per shard breaks for shared spaces and big customers; per-table keys | Two key groups (tenant and student), stated scatter-gather cost (§2 step 6) |
| **Modern Treasury** — [Lock on balance or version](https://docs.moderntreasury.com/ledgers/docs/lock-on-account-balance-or-version), [Scaling a ledger IV](https://www.moderntreasury.com/journal/how-to-scale-a-ledger-part-iv) | Version checks for balance limits; hot accounts serialise; effective vs recorded time | `account_balances` only for enforced accounts; `effective_on` + `recorded_at` (D6) |
| **TigerBeetle** — [Account](https://docs.tigerbeetle.com/reference/account/), [Currency exchange](https://docs.tigerbeetle.com/coding/recipes/currency-exchange/) | One currency per ledger; FX through liquidity accounts with rounding in their favour | Per-currency accounts, FX clearing accounts, stored residual (D6) |
| **Square Books** — [Immutable double-entry](https://developer.squareup.com/blog/books-an-immutable-double-entry-accounting-database-service/) | Append-only entries; corrections by offsetting entries; one mutable balance table | Sealed entries, reversals, `account_balances` as the only mutable ledger table (D6) |
| **AWS CloudTrail** — [Log file integrity](https://docs.aws.amazon.com/awscloudtrail/latest/userguide/cloudtrail-log-file-validation-intro.html) | Hourly signed digests chained to the previous digest; prove that nothing happened | Signed chained seals, empty-period seals, hourly anchors (D12) |
| **Supabase** — [RLS performance](https://supabase.com/docs/guides/troubleshooting/rls-performance-and-best-practices-Z5Jjwv) | Index the policy column; wrap functions in `(select …)`; `IN (subquery)` instead of joins; add explicit filters | The policy template and the academic policy (D3, D4) |

Further sources (transparency.dev, OCSF, OpenFGA, ISO/IEC TS 27560, OneRoster, LTI AGS, Ed-Fi, Open Badges 3.0, Workday Student, Banner) are cited in the four research notes.

---

## 4. Pre-merge review (PR #3)

Two reviewers checked the approved v2 documents before merge: a **security review** (blockers B1–B2, should-fix S3–S15, 4 nits) and a **domain review** (blocker D1, should-fix D2–D9, 5 nits). Their IDs clash with the 02 rule numbers (D1–D24) and with section 1, so this section prefixes them with `PR3-`. The lead architect's answers to their two open questions (royalty basis, audit across clusters) were recorded as decisions on 2026-12-17 (`docs/00-decision-log.md`; 02 Decisions rows 6 and 7). Every fix stays inside DB-1 to DB-21, DM-6, DM-7 and the royalty decision.

### 4.1 Security review

| ID | Finding | Fix | Where |
|---|---|---|---|
| PR3-B1 | `content_chunks` policy `tenant_id = ANY(...) OR visibility = 'all_tenants'` as `FOR ALL` let any `app_api` caller write shared chunks into every tenant's tutor | The OR branch is only on `FOR SELECT`; writes only by `app_ai_ingest` with `WITH CHECK (tenant_id = ANY(...))`; `CHECK (visibility = 'tenant' OR tenant_id = app.hq_tenant_id())` | 03 §2.10, §2.19.2; 02 D17 role table |
| PR3-B2 | Scope-defining tables had no protected write path | App roles `SELECT` only; writes only through `SECURITY DEFINER` functions with `NOLOGIN` owners that validate the source and write an audit event; `scope_defining` flag in the CI manifest asserts no other writer | 02 D2, D3 ("Protected write paths"), D14; 03 §2.2, §2.7, §2.19.3 |
| PR3-S3 | Self scope too broad ("students insert their own rows"; applications `FOR ALL`) | Student-writable tables enumerated with commands and columns; per-command policies everywhere (no `FOR ALL`); column grants where only students write; a guard trigger on applications; attempt start, attempt submission (`assessment.submit_attempt()`, so students have no direct `INSERT` on `submissions`) and application submission through functions; no `INSERT` policy for `app_api` on grade, result and award tables | 02 D3 template, D4; 03 §0, §2.6, §2.9, §2.19.4 |
| PR3-S4 | Student idempotency, audit and outbox rows under the HQ tenant were blocked by RLS | Self policies on `tenant_id = app.hq_tenant_id()` and `principal_id` / `actor_id = app.person_id()`; outbox gains `actor_id`; HQ is never added to a student's `tenant_ids` (tested) | 02 D4, D13; 03 §2.18, §2.19.5 |
| PR3-S5 | Callers could forge `writer_xid`, `created_xid` and `id` | Column-level `INSERT` grants exclude them; a `BEFORE INSERT` trigger refuses a forged `writer_xid` or an `id` more than 5 s from now (check, not overwrite, because of partition routing); verifier alerts on events unsealed after 10 minutes | 02 D12; 03 §2.17, §2.18, §2.19.6 |
| PR3-S6 | `scope_all` activation too loose | Only for routes marked `requires_global_scope`, with an approved HQ-root grant with no object scope, `inherits_down` and the new `roles.allows_global_scope`; never break-glass or `platform_admin`; audited | 02 D3; 03 §2.2 (`roles`), §4.3 |
| PR3-S7 | `SECURITY DEFINER` functions under `FORCE` RLS were unspecified | Five rules: dedicated `NOLOGIN` owner without `BYPASSRLS` and with named policies; fixed `search_path`; `REVOKE EXECUTE FROM PUBLIC`; scope read from `app` functions, never a parameter; audit on write. Duplicate-lead check takes the caller's own lead, is rate-limited and audited. CI checks `pg_proc` | 02 D3, D14; 03 §2.6 (`duplicate_checks`), §2.19.3 |
| PR3-S8 | Scoring role unnamed for answer keys | `app_scoring` named; CI allowlist test connects as every login role and expects `permission denied` on `assessment_secure` except `app_ai_grader` and `app_scoring`; the tutor's IAM role is denied the S3 item-body prefix | 02 D17; 03 §2.9 |
| PR3-S9 | Role checks of architecture change 14 covered only the app role | The checks apply to every login role in D17; `app_migrator` never used at runtime (CI fails on a runtime config that names it); cross-tenant tests run as each role; milestone rule text changed to "every login role" | 02 D3, D17; `m0-foundation.md` rules and task 7; 01 §12.1 #21 |
| PR3-S10 | pg_partman child partitions not checked for grants | No `ALTER DEFAULT PRIVILEGES` to app roles in partitioned schemas (CI grep); an hourly job, also after partition maintenance, alerts on any grant on a child partition | 02 D3; `m0-foundation.md` task 7 |
| PR3-S11 | `G` tables held personal data or exam content (posts, recordings, section staff, items, item versions, delivery items) | New kinds: `C` section-scoped (posts, recordings, via `app.scope_sections`) and `Gx` restricted (items, item versions, delivery items, item keys; no `app_api` grant; students get items only through `assessment.serve_attempt_items()`). `section_staff` holds only person IDs, so it stays `G` | 02 D2, D4; 03 §2.7, §2.8, §2.9, §2.19.1, §2.19.7 |
| PR3-S12 | Approval `CHECK`s passed with NULL; grantee could approve own grant; break-glass second approver not distinct | `role_grants.status`; `CHECK`s that require the approver once approved; trigger approver ≠ grantee (and ≠ requester for privileged, delegation, break-glass); distinct second approver. Same NULL-safe pattern on refunds, payout account versions, data exports, settlement approvals | 02 D16; 03 §2.2, §2.11, §2.19.8 |
| PR3-S13 | `signature_verified` implied unverified webhooks were stored | Column removed; signature verified before insert; tenant only from the provider account matched by `finance.lookup_provider_account()`, never from the URL; `UNIQUE (provider, account_ref)` | 02 D6; 03 §2.11, §2.19.3 |
| PR3-S14 | Audit `details` plaintext without enforcement | Plain `details` only for actions registered in `audit.detail_schemas` (IDs, codes, `public` / `internal` values); writer validates, insert trigger refuses unregistered plain details, sealer re-validates; everything else encrypted under the person key | 02 D12; 03 §2.17, §2.19.6 |
| PR3-S15 | Erasure gaps | Erasure clears `identity_hmac`, `email_hmac`, `phone_hmac`, `value_hmac` and lead HMACs; DSR targets `control_plane_index` and `s3_ai_payloads`; stated that AI payloads are per-tenant encrypted, so shredding does not cover them; restore re-applies erasures and legal-hold changes since the restore point; `restore_*` schemas have no app grants and are dropped within 7 days | 02 D11, D14, D24; 03 §2.2, §2.3, §2.6, §2.10 |
| PR3-SN1 | Read-only and scoped rules for `app_reporting`, `app_consistency`, `app_worker` not stated | D17 role table states each role's scope and commands (reporting and consistency read only; worker tenant-scoped per unit of work, never `scope_all`) | 02 D17 |
| PR3-SN2 | `app_audit_reader` missing from the D17 role list | Added to the role table | 02 D12, D17 |
| PR3-SN3 | `SET LOCAL` built from strings without one validating helper | One data-layer helper validates every value against the UUID pattern; unit test with injection strings; lint bans `SET LOCAL` / `set_config` elsewhere | 02 D21; `m0-foundation.md` task 7 |
| PR3-SN4 | 04 status still "Draft v2 for approval" | Status "Approved v2 (2026-12-17)" in 02, 03 and 04 | 04 header |

### 4.2 Domain review

| ID | Finding | Fix | Where |
|---|---|---|---|
| PR3-D1 | An audit insert in the business transaction broke the cross-module transaction guard | Lead decision: the guard allows exactly `INSERT INTO audit.events`; one `audit` schema and sealer per database cluster, one stream per tenant per cluster; a moved module takes its own `audit` schema (scaling step 3) | 02 §2 step 3, D9, D12, Decisions row 7; 03 §2.17, §7 DM-11; `m0-foundation.md` rules and tasks 7, 9, 14; 01 §12.1 #19, #20; decision log |
| PR3-D2 | Tenants could not be created through RLS | `core.create_tenant()` (`SECURITY DEFINER`, tree advisory lock, parent in caller scope); `core.tenants` is kind `Gr`; `app_api_hq` write policies added to the D3 template | 02 D3, D13; 03 §2.2, §2.19.3; `m0-foundation.md` tasks 8, 14 |
| PR3-D3 | Same as PR3-S4 | Fixed with PR3-S4 | See PR3-S4 |
| PR3-D4 | DM-7 not carried into 02; drop rule ignored open appeals | "Appeal window + 30 days" in 02; drop needs no open appeal, moderation case or mitigation claim and a submission package for every submitted attempt; abandoned attempts without a package are dropped with the partition, with an audit event | 02 §1, D10; 03 §2.9 |
| PR3-D5 | DM-6 leaked through `ai.agent_runs` and `ai.conversations` (OR on `tenant_id`) | Kind `M` policy `(student_id IS NULL AND tenant_id = ANY(...)) OR student_id IN (… app.scope_students)`; `student_id` added to citations and tool calls so they use the same policy | 02 D2; 03 §1.8, §2.10, §2.19.9 |
| PR3-D6 | Manifest kinds did not cover the kinds used in 03 | Kinds `R`, `G`, `Gr`, `Gx`, `C`, `T`, `S`, `H`, `M`, `Pn` with required checks, plus the `scope_defining` flag; 03 uses only these codes | 02 D2, D3; 03 §0 and every table row |
| PR3-D7 | `R` tables "read-only" although HQ edits them | Writer named: control-plane authoring, pushed by `app_refdata_sync` (writes `R` only); CI allows `R` writes only by that role; settled before the curriculum module | 02 D2, D17; 03 §2.4, §2.5, §2.11 |
| PR3-D8 | Royalty default not in the model; `settlement_lines` subtracted `tax_minor` without a rule | Lead decision: default `net_receipts`; base = cash collected before taxes − refunds − lost chargebacks; `chargeback_minor` and a `CHECK` on the formula | 02 D6, Decisions row 6; 03 §1.10, §2.11, §7 DM-10; decision log |
| PR3-D9 | Decision records inconsistent across 02, 03, 04 | 02 Decisions table now has DM-6, DM-7, the royalty clarification and the audit rule; "I need your approval" removed; 03 §7 records DM-6, DM-7, DM-10, DM-11; 04 marked approved | 02 Answer first, §8, Decisions; 03 §7; 04 header |
| PR3-DN1 | Paragraph inside the milestone Decisions table broke row 8 | Paragraph moved below the table | `m0-foundation.md` Decisions |
| PR3-DN2 | 01 §12.1 #18 did not list everything it replaces | Adds ADR-002 "membership-based access" and §6.2 "delegations" | 01 §12.1 #18 |
| PR3-DN3 | `DEFAULT uuidv7()` depends on the PostgreSQL major | Local PostgreSQL pinned to the Aurora major; every default calls `app.uuidv7()` (wrapper on 18+, shim before) | 02 D1, D10; 03 §0, §2.18; `m0-foundation.md` tasks 3, 7 |
| PR3-DN4 | 03 §6 M0 build list missed `authz_sync_runs` | Added, with the `app` functions and `core` write functions | 03 §6 |
| PR3-DN5 | `person_pii` policy used an `active` column that `person_tenant_links` lacks | Policy uses `valid_from` / `valid_to` | 03 §2.2, §2.19.10 |

### 4.3 Totals

| Review | Findings | Fixed | Rejected | Deferred |
|---|---|---|---|---|
| Security (B1–B2, S3–S15, 4 nits) | 19 | 19 | 0 | 0 |
| Domain (D1–D9, 5 nits; D3 = S4) | 14 | 14 | 0 | 0 |
| **Total** | **33** | **33** | **0** | **0** |

### 4.4 Verification round

A second check of the fixes above found eleven more items. IDs are the verifiers' own. V-D7 follows a lead-architect decision of 2026-12-17 (`docs/00-decision-log.md`; 02 Decisions row 8).

| ID | Finding | Fix | Where |
|---|---|---|---|
| V-N1 (blocker) | `core.apply_person_link('staff', …)` trusted any membership row, and `app_api` could insert a membership for any person, so a franchise admin could link another franchise's student and read their `person_pii` | `app_api` has no `INSERT` on `core.memberships`. A membership is created only by `core.accept_invitation()` (new `core.invitations` table: token hash, email blind index; accepted in the invitee's own session, `app.person_id()` must own the invited email, `accepted_at` set) or `core.create_staff_person()` (the person is created in the same call). The staff link checks that path (`memberships.origin`, `invitation_id`). A cross-tenant test covers exactly this path | 02 D3; 03 §1.1, §2.2, §2.19.3; `m0-foundation.md` task 12 |
| V-N2 | Student and applicant links accepted any non-NULL `p_source_event_id` | `core.apply_person_link()` reads the `sis` / `admissions` outbox row (owner role with an allowlisted `SELECT` policy) and checks `event_type`, tenant and person against the parameters | 02 D3; 03 §2.19.3 |
| V-N3 | The role-grant guard let NULLs pass (hidden membership or role; NULL `requested_by`) | `requested_by NOT NULL`; the guard raises when the grantee or the role flags are NULL; `IS DISTINCT FROM` / `IS NOT DISTINCT FROM` comparisons; the guard is `SECURITY DEFINER` owned by `fn_core_grants`, so the caller's RLS cannot hide rows from it | 03 §2.19.8 |
| V-N4 | The applicant `INSERT` policy left `lead_tenant_id`, `submitted_at`, `application_number`, `policy_version_id` open | `WITH CHECK` requires all of them `NULL`; the guard trigger now runs `BEFORE INSERT OR UPDATE` and refuses anything but a bare draft on a self-scope insert | 03 §2.19.4 |
| V-N5 | `core.create_tenant()` let franchise staff create child tenants that join their scope; the teach-out link branch did not check the plan | `region` / `country` only on the HQ pool; `franchise` / `master_franchise` need an approved `franchise.applications` row, `centre` an approved new `franchise.centre_requests` row; `UNIQUE (source_type, source_id)` on tenants; `EXECUTE` for `app_api` only for centres with a source. The teach-out branch reads `compliance.teach_out_plans` (exists, `approved` / `active`, names the successor tenant). These source reads are allowlisted in 02 D3 | 02 D3, D13; 03 §2.2, §2.4, §2.13, §2.19.3; `m0-foundation.md` "Done when" and tasks 8, 14 |
| V-N6 (nit) | Example `sis.open_student_link` had no owner statement | `ALTER FUNCTION … OWNER TO fn_sis_links` added | 03 §2.19.3 |
| V-D7 | `core.roles` and `core.permissions` were kind `G` | Lead decision: the role catalog (`roles`, `permissions`, `role_permissions`, `role_grantability`, `role_conflicts`, and `sod_rules`) is kind `R`, authored in the control plane and written in cells only by `app_refdata_sync`; `role_grants` stays `T` | 02 D2, D16, D23, §4, Decisions row 8; 03 §2.2, §6, §7 DM-12; decision log |
| V-P1 | Nothing moved attempts to `submitted` or `abandoned` | `assessment.submit_attempt()` (inserts the submission and sets `submitted`, idempotent on `(attempt_id, idempotency_key)`); deadline job `assessment.close_expired_attempts()` sets `abandoned`; any attempt not in a final status blocks the partition drop; students no longer insert `submissions` directly; PR3-S3 wording updated | 02 D4, D10; 03 §2.9, §2.19.3; 04 PR3-S3 |
| V-P2 | The `autosave_history` drop rule used the wrong range (partitioned daily by its own id) | Chosen: partition `autosave_history` by the same monthly `attempt_id` ranges as `attempt_responses` (PK `(attempt_id, id)`), so one attempt-level check covers both and they drop together; daily `id` partitions mix attempts from different months and cannot be checked per attempt | 02 D10; 03 §2.9 |
| V-P3 | `gw_insert` required `student_id = app.person_id()`, blocking staff and service runs or tempting NULL `student_id` | Third branch `student_id IN (SELECT student_id FROM app.scope_students)`; `app_ai_grader` has its own policy (`purpose = 'grading' AND student_id IS NOT NULL`); `CHECK` that tutoring, grading and advising runs set `student_id` | 02 D17; 03 §2.10, §2.19.9 |
| V-NIT | 02 §4 entity map kinds did not match 03 | Privacy: `pseudonym_keys` is `G`; audit: `anchors`, `verifications`, `detail_schemas` are `G`; core: role catalog `R`, invitations `T` | 02 §4 |

The AGENTS.md wording "the app role" is left to the lead, as instructed.

| Review | Findings | Fixed | Rejected | Deferred |
|---|---|---|---|---|
| Verification round | 11 | 11 | 0 | 0 |
| **PR #3 total (4.3 + this round)** | **44** | **44** | **0** | **0** |
