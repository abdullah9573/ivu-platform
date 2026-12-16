# Independent review: IVU database design (02) and logical data model (03)

**Reviewer stance:** adversarial, independent. Every claim in 02/03 was checked against the SRS v2.0, the approved architecture (01 sections 4, 7, 8, 12), AGENTS.md section 4 and PostgreSQL 18 behaviour.
**Date:** 2026-12-17
**Inputs:** `docs/architecture/02-database-design.md`, `docs/architecture/03-data-model.md`, `docs/architecture/01-tech-stack-and-architecture.md`, `AGENTS.md`, SRS v2.0 (sections 3–14, 16–19, 22–29), `.claude/skills/solution-architect/references/review-checklist.md`.
**Fact checks:** PostgreSQL 18 docs (partitioning limits for UNIQUE / PRIMARY KEY / EXCLUDE), Drizzle docs (RLS `pgPolicy`, custom migrations, partitioned tables treated as ordinary tables in introspection).

## Answer first

The overall direction is right and most of it should be kept: UUIDv7, schema per module, minor-unit money, append-only facts, files out of rows, partitioning the big tables, HQ ownership of the academic record, Keycloak holding credentials.

The model is **not ready to approve as written**. Four kinds of problem block it:

1. **DDL that PostgreSQL will reject or that breaks its own goals.** The "every table has `id uuid PRIMARY KEY`" rule cannot hold on partitioned tables. Foreign keys into partitioned tables block the partition drops that retention depends on. Every AI call would also create a row in the unpartitioned `core.files` table (about 2 billion rows a year).
2. **Contradictions that break invariants.** `delivering_tenant_id` is "updated on transfer" on tables that are append-only. The composite-foreign-key protection in 03 §3.2 is impossible for `attempts`, `submissions` and `attendance`, because they sit in other modules. Grading AgentRuns are dropped after 13 months, although AI-ASSESS-08 and AGENTS.md need them kept.
3. **Tenant-wall gaps.** `core.person_pii` and about 20 tables holding student data have no column that RLS can use. Linking franchise leads to global persons leaks one tenant's PII to another (OPS-02). NULL `tenant_id` for HQ breaks RLS and uniqueness. The idempotency-key scope can return one user's response to another user.
4. **Missing core records.** There is no course result or final grade, no grading-rule version, no record of which item variant each student was served, no accommodations, no award authorization, no grader calibration, no consent ledger, no refunds, credit notes, payment allocation or reconciliation, and no tax table. Without these, transcripts, GPA, release gates and FINF-03/04/05 cannot be implemented.

There are 15 must-fix, 24 should-fix and 10 nice-to-have findings below. Each one has a concrete fix.

---

## Must-fix (blocks approval or the first build of the affected module)

### M1. Partitioned tables: the PK, UNIQUE and FK rules as written are invalid or self-defeating
- **Where:** 03 §0 ("every table has `id uuid PRIMARY KEY`"); 03 §2.7 `autosave_history`, §2.8 `agent_runs`/`agent_run_citations`, §2.10 `audit.events`, `notifications.deliveries`, `platform.outbox`; 02 D8; ERD 1.3 `AGENT_RUNS ||--o| ESCALATIONS`, `AGENT_RUNS ||--o{ AGENT_RUN_CITATIONS`.
- **What is wrong:**
  - PostgreSQL 18 requires every PRIMARY KEY and UNIQUE constraint on a partitioned table to include all partition-key columns. `id uuid PRIMARY KEY` alone is rejected on all seven partitioned tables.
  - `notifications.deliveries.idempotency_key` cannot be globally unique, so it does not do its job (CMS-AWARD-05). A retry at 23:59:59 on 31 January and a retry at 00:00:01 on 1 February land in different partitions, and the user gets two notifications.
  - `audit.events (stream_id, seq)` cannot be unique unless it includes `created_at`. A stream covers a day, but `created_at` and the stream's day can fall on different sides of midnight, depending on the clock and the time zone used to pick the stream.
  - A foreign key into a partitioned table (`escalations → agent_runs`, `agent_run_citations → agent_runs`) must reference `(id, created_at)`. It also makes `DROP`/`DETACH PARTITION` fail while any referencing row exists, so the retention design in D8 stops working.
  - `agent_run_citations` is "partitioned the same as `agent_runs`", but it has no `created_at` column copied from its run.
- **Fix:**
  ```sql
  CREATE TABLE ai.agent_runs (
    id          uuid        NOT NULL,
    created_at  timestamptz NOT NULL,      -- set from the id; see below
    ...
    PRIMARY KEY (id, created_at)
  ) PARTITION BY RANGE (created_at);

  -- A BEFORE INSERT trigger sets created_at := uuid_extract_timestamp(NEW.id),
  -- so any holder of the id can compute the partition and get partition pruning.
  -- (A generated column cannot be a partition key.)

  CREATE TABLE ai.agent_run_citations (
    agent_run_id         uuid        NOT NULL,
    agent_run_created_at timestamptz NOT NULL,
    content_chunk_id     uuid        NOT NULL,
    rank                 smallint    NOT NULL,
    PRIMARY KEY (agent_run_id, agent_run_created_at, rank)
  ) PARTITION BY RANGE (agent_run_created_at);   -- no FK; drop partitions child-first

  -- Escalations live longer than runs: keep (agent_run_id, agent_run_created_at) as a plain reference, no FK.

  -- Notification dedupe outside the partitioned table:
  CREATE TABLE notifications.delivery_keys (
    idempotency_key text PRIMARY KEY,
    delivery_id uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
  );  -- purged in batches after 30 days

  -- Audit: partition by the stream's own date (see M8), so uniqueness covers the partition key:
  --   PRIMARY KEY (id, stream_day), UNIQUE (stream_key, stream_day, seq) if seq is kept.
  ```
- Rewrite the 03 §0 convention as: "non-partitioned tables: `PRIMARY KEY (id)`; partitioned tables: `PRIMARY KEY (id, <partition key>)`; no FK ever references a partitioned table."

### M2. Grading AgentRuns are deleted after 13 months, against AI-ASSESS-08 and AGENTS.md
- **Where:** 02 §1 (AgentRun "kept about 13 months hot ... older history goes to the analytics store"), D8; 03 §2.7 `grade_revisions.agent_run_id` (no FK); AGENTS.md §4 ("AI decision records (AgentRun)" are append-only history that matters).
- **What is wrong:**
  - Retention works by dropping partitions. That deletes the grading run behind a grade revision, so the grade can no longer be reconstructed from the operational system (AI-ASSESS-08, HEF-14).
  - Appeals, accreditation reviews and credential challenges come years later.
  - The analytics store is not tamper-evident, not access-controlled to academic-record standard, and not "the record".
- **Fix:**
  - Split by purpose:
    - `ai.agent_runs`: tutoring, adviser and summaries. About 1 billion rows a year; partitioned and dropped.
    - `assessment.grading_runs` (or `ai.grading_runs`): grading only. About 40 million rows a year; never dropped while the credential exists. Use yearly partitions if needed, detached to cold storage only with a retention approval.
  - Point `grade_revisions.grading_run_id` at it.
  - Store `prompt_template_version`, `rubric_version_id`, the `retrieval_refs` hash, the input/output S3 keys with SHA-256, and `model_id`/`inference_profile`/`geo` as columns.
  - Make the S3 objects for grading runs use Object Lock in governance mode for the retention period.

### M3. One `core.files` row per AI call puts about 2 billion rows a year into an unpartitioned shared table
- **Where:** 03 §2.8 `agent_runs.input_file_id`, `output_file_id` → `core.files` (ERD 1.3 shows them as FKs); 02 D9.
- **What is wrong:**
  - Two file rows per run times about 1 billion runs a year makes `core.files` the largest table in the system: not partitioned, with FKs from a partitioned table, and with retention impossible (D8 is contradicted).
  - Every AI call also writes three rows instead of one.
  - If `ai` is moved out (02 §2, step 3), FKs to `core.files` block the move.
- **Fix:** do not register AI payloads in `core.files`. Use a deterministic S3 key, `ai/{tenant_id}/{yyyy}/{mm}/{run_id}/{input|output}.json.zst`, and store only `payload_sha256 bytea` and `payload_bytes int` on the run. Keep `core.files` for human-managed documents only (uploads, signed agreements, transcripts). Lifecycle rules on the S3 prefix replace row deletion.

### M4. The `delivering_tenant_id` copies contradict append-only, and the claimed DB protection cannot exist
- **Where:** 03 §3.2 (first row); §2.5 `transfers` ("moves ... `delivering_tenant_id`"); §2.7 `submissions` (AO) and `grade_revisions` (AO); §2.6 `attendance` (AO); D4; 02 D2.
- **What is wrong:**
  1. 3.2 says a transfer "updates `delivering_tenant_id` in one transaction" on `submissions`, `grade_revisions` and `attendance`. These are append-only, with no UPDATE grant. The transfer cannot run, or it needs UPDATE rights that break append-only.
  2. 3.2 says composite FKs such as `(program_enrollment_id, student_id) → program_enrollments(id, student_id)` "refuse a mismatch". That only works inside `sis` (`course_enrollments`). `attempts`, `submissions`, `grade_revisions` (assessment) and `attendance` (classroom) are other modules, and D4 forbids cross-module FKs. Their copies have no protection at all.
  3. 2.7 lists no `delivering_tenant_id` on `submissions` or `grade_revisions`, yet 3.2 says they carry it.
  4. Rewriting history is also wrong in its meaning: "which franchise delivered this attempt" is a historical fact, and HEF-10 ("verified delivery location") and HEF-11 (comparison by centre) need it unchanged.
- **Fix:**
  - Make `delivering_tenant_id` an **immutable historical fact**, set at creation and never updated. Drop the "transfer updates it" rule.
  - Drive access to academic rows from one effective-dated access table in `core`, which every module may reference:
    ```sql
    CREATE TABLE core.student_access (
      student_id uuid NOT NULL,            -- sis.students.id (core-owned copy of the link)
      tenant_id  uuid NOT NULL REFERENCES core.tenants(id),
      basis      text NOT NULL CHECK (basis IN ('delivering','successor','teach_out')),
      valid_from timestamptz NOT NULL,
      valid_to   timestamptz,
      CHECK (valid_to IS NULL OR valid_to > valid_from),
      PRIMARY KEY (tenant_id, student_id, valid_from)
    );
    CREATE INDEX ON core.student_access (student_id, tenant_id);

    CREATE POLICY academic_scope ON assessment.attempts FOR SELECT TO app_rw USING (
          student_id = (SELECT app.current_student_id())
       OR EXISTS (SELECT 1 FROM core.student_access a
                  WHERE a.student_id = attempts.student_id
                    AND a.tenant_id = ANY ((SELECT app.tenant_ids()))
                    AND a.valid_from <= now()
                    AND (a.valid_to IS NULL OR a.valid_to > now())));
    ```
  - A transfer then inserts and closes rows in `core.student_access` and `core.memberships` only (OPS-06), and no academic row changes.
  - Assessment and classroom rows get `course_enrollment_id` (no FK). The owning service checks `(course_enrollment_id, student_id)` through the sis API at creation, and the nightly consistency check covers the pair.
  - Benchmark the EXISTS policy on the 10k-learner dataset in task 8.

### M5. RLS cannot cover PII and much of the student data, because the scoping columns are missing
- **Where:** 02 §4 (`core` classed as "Global / reference" with the isolation key "`tenant_id` on memberships"); 03 §2.1 `persons`, `person_pii`; and the tables listed below.
- **What is wrong:**
  - `core.person_pii` is the most sensitive table in the system, and it has no tenant or scope column and no stated RLS policy. One missed `WHERE` in any module exposes every person's name, birth date, email and address across all tenants. That breaks TEN-01/02 and the "defence in depth" promise of 01 §7.
  - These tables hold student or person data but have **no `tenant_id`, `student_id` or `delivering_tenant_id`**, so no RLS predicate is possible without a join:
    - `attempt_responses`, `autosave_history`, `grade_criterion_scores`, `grade_releases`, `moderation_cases`, `integrity_flags`, `submissions` (no tenant column);
    - `academic_standings`, `graduation_clearances`;
    - `application_documents`, `eligibility_decisions`, `offers`, `credit_transfer_requests`;
    - `agent_run_citations`, `escalations`;
    - `credentials.credentials`, `credentials.revocations`;
    - `classroom.progress`, `classroom.posts`, `recordings`;
    - `notifications.preferences`, `sensitive.case_notes`;
    - `franchise.application_owners`, `franchise.due_diligence_checks` (beneficial-owner PII).
- **Fix:**
  - Rule: **every table with person or student data carries its scope columns on the row**:
    - `tenant_id`, or
    - `student_id` (or `person_id`) for RLS through `core.student_access` / `core.person_access`, or
    - an explicit "HQ-only" policy, `USING ((SELECT app.is_hq_scope()))`.
  - For `person_pii`:
    ```sql
    CREATE TABLE core.person_access (       -- maintained by memberships, leads, applications
      person_id uuid NOT NULL, tenant_id uuid NOT NULL, reason text NOT NULL,
      valid_from timestamptz NOT NULL, valid_to timestamptz,
      PRIMARY KEY (tenant_id, person_id, valid_from));
    ALTER TABLE core.person_pii ENABLE ROW LEVEL SECURITY;
    ALTER TABLE core.person_pii FORCE ROW LEVEL SECURITY;
    CREATE POLICY pii_scope ON core.person_pii USING (
         person_id = (SELECT app.current_person_id())
      OR (SELECT app.is_hq_scope())
      OR EXISTS (SELECT 1 FROM core.person_access pa WHERE pa.person_id = person_pii.person_id
                 AND pa.tenant_id = ANY ((SELECT app.tenant_ids())) AND pa.valid_to IS NULL));
    ```
  - Extend the CI check from 01 §12 #14: every table in a module schema has RLS enabled and forced, **and** has at least one policy, **and** appears in a reviewed "scope column" manifest. Tables with RLS on and no policy deny everything, which is safe but will surface as bugs.

### M6. Linking franchise leads to global `persons` leaks PII between tenants (OPS-02)
- **Where:** 03 §2.4 `leads.person_id → core.persons`; §3.1 row 1 ("one `core.person_pii` row per person"); ERD 1.2 `LEADS }o--|| PERSONS`.
- **What is wrong:**
  - Franchise A creates a lead for an email that already belongs to a person who is franchise B's student. Then one of two things happens:
    - A gets linked to B's person row, and through `person_access` can read the name, birth date and address that B or HQ recorded. That is exactly what OPS-02 forbids ("flagged without exposing another tenant's personal data").
    - Or A creates a second person, and the "single person" rule is broken anyway.
  - Unconsented marketing leads also end up in HQ's global identity graph, which conflicts with SEC-08 minimisation.
- **Fix:**
  - Leads are tenant-owned and keep **their own encrypted contact data** until the lead becomes an application.
  - This copy is deliberate; record it in §3.2, with the protection "deleted or shredded when the lead converts or after N months".
    ```sql
    CREATE TABLE admissions.lead_contacts (
      tenant_id uuid NOT NULL, lead_id uuid NOT NULL,
      given_name_enc bytea, family_name_enc bytea, email_enc bytea, phone_enc bytea,
      email_hmac bytea, phone_hmac bytea,          -- keyed HMAC, a blind index for dedupe
      dek_id uuid NOT NULL,
      PRIMARY KEY (tenant_id, lead_id),
      FOREIGN KEY (tenant_id, lead_id) REFERENCES admissions.leads (tenant_id, id));
    CREATE INDEX ON admissions.lead_contacts (email_hmac);
    ```
  - Check for cross-tenant duplicates only through a `SECURITY DEFINER` function that returns `{duplicate: bool, dispute_id}` and never returns any row data. The dispute goes to HQ.
  - Create `core.persons` at application or account creation, with consent.

### M7. NULL `tenant_id` for HQ contradicts D3 and breaks RLS and uniqueness
- **Where:** 02 D3 ("`tenant_id NOT NULL`"); 03 §2.1 `files.tenant_id` (NULL for HQ), §2.8 `content_chunks.tenant_id` (NULL = HQ), §2.9 `fee_schedules.tenant_id` (NULL = HQ default), §2.10 `audit.streams.tenant_id` (NULL = HQ).
- **What is wrong:**
  - HQ already **is** a tenant row (`core.tenants.type = 'hq'`).
  - With NULL, `tenant_id = ANY(app.tenant_ids())` is NULL, so the row is hidden from everyone. Each policy then needs an `OR tenant_id IS NULL` special case, and one forgotten case is a leak.
  - Unique keys treat NULLs as distinct by default:
    - `UNIQUE (tenant_id, day)` on `audit.streams` allows two "HQ" streams for the same day, so the chain forks and tamper evidence fails;
    - `UNIQUE (program_id, tenant_id)` on fee schedules allows two "HQ default" price lists.
- **Fix:** use the HQ tenant's real id everywhere and make `tenant_id NOT NULL` without exception. For "shared HQ content visible to all tenants" (`content_chunks`), add an explicit `visibility text CHECK (visibility IN ('tenant','all_tenants'))` and the policy `tenant_id = ANY(...) OR visibility = 'all_tenants'`. If NULL is ever kept, every unique key must use `UNIQUE NULLS NOT DISTINCT` (PG15+).

### M8. Audit hash chain: a hot head row, deadlocks, an HQ catch-all stream, commit-order gaps and an unverifiable hash
- **Where:** 02 D10; 03 §2.10 `audit.streams (head_seq, head_hash)`, `audit.events (seq, prev_hash, hash, change jsonb)`; 03 §0 "Status history ... every status change writes one `audit.events` row".
- **What is wrong:**
  1. Appending means `UPDATE audit.streams SET head_seq = head_seq + 1, head_hash = ...` **inside the business transaction**. The row lock is held until commit, so every audited transaction of a tenant is serialised for its full length, including payment-provider round trips or long grading writes.
  2. Academic data is HQ-owned (D2). Grade revisions, releases, enrollments, attempts and status changes for **all** students therefore go to the single HQ stream of the day. A release batch of 2,000 exam results runs one after another, which is exactly the bottleneck D10 claims to remove.
  3. A transaction that writes to two streams (tenant plus HQ, for example a transfer or a settlement) takes two head locks in data-dependent order, which causes deadlocks.
  4. The hash is computed in the app over JSON text, but `jsonb` re-orders keys and drops duplicate keys. JS `Date` has millisecond precision while `timestamptz` has microseconds. The daily verifier will raise false tamper alarms unless the exact hashed bytes are stored.
  5. A single row updated thousands of times a second creates a long chain of dead tuples (HOT helps, but needs vacuum to keep up).
- **Fix:** seal asynchronously, with no head row in the write path and no updates to events.
  ```sql
  CREATE TABLE audit.events (
    id          uuid        NOT NULL,
    stream_key  text        NOT NULL,        -- 'tenant:<uuid>' or 'hq:<domain>' (split HQ by module)
    stream_day  date        NOT NULL,
    writer_xid  xid8        NOT NULL DEFAULT pg_current_xact_id(),
    occurred_at timestamptz NOT NULL,
    body        bytea       NOT NULL,        -- canonical JSON (RFC 8785) bytes that are hashed
    body_sha256 bytea       NOT NULL,
    PRIMARY KEY (id, stream_day)
  ) PARTITION BY RANGE (stream_day);
  CREATE INDEX ON audit.events (stream_key, writer_xid);

  CREATE TABLE audit.seals (                  -- AO
    stream_key text NOT NULL, seal_no bigint NOT NULL,
    xid_from xid8 NOT NULL, xid_to xid8 NOT NULL,   -- covers writer_xid in [xid_from, xid_to)
    event_count int NOT NULL, merkle_root bytea NOT NULL,
    prev_seal_hash bytea NOT NULL, seal_hash bytea NOT NULL, sealed_at timestamptz NOT NULL,
    PRIMARY KEY (stream_key, seal_no));
  ```
  - A sealer job runs every 10–60 s and takes `xid_to = pg_snapshot_xmin(pg_current_snapshot())`. Every transaction below that value has finished, so the set of events in `[xid_from, xid_to)` is complete and fixed.
  - The sealer computes a Merkle root over the event hashes in id order and chains the seals. It anchors the latest seal hash to S3 Object Lock (every hour, not only daily).
  - Writers only INSERT, so no locks are held.
  - Alert when a long-running transaction holds the horizon back for more than N minutes.

### M9. PII survives erasure through audit, outbox, idempotency and backups; crypto-shredding is not designed
- **Where:** 02 D7, D17; 03 §2.1 `person_pii.encryption_key_id`, `persons.hashed_identity_key` (typed `uuid` in ERD 1.1); §2.10 `audit.events.change jsonb` ("old and new values"), `platform.outbox.payload jsonb`, `platform.idempotency_keys.response jsonb`; `centre_details.emergency_contact jsonb`.
- **What is wrong:**
  - `audit.events.change` stores old and new values for 7+ years in S3 Object Lock. An email or address change therefore puts PII into an immutable store that crypto-shredding cannot reach, and SEC-08 fails. The same applies to outbox payloads that leave the database for SNS/SQS and to idempotency `response` bodies.
  - Where does the per-person key live? A KMS key per person costs about $1 a month per key, roughly $200k a month at 200k students. If wrapped data keys sit in the same Aurora cluster, a "shredded" key is still in every snapshot and in PITR for 35 days, plus any long-retention snapshots. This needs to be stated and accepted.
  - The ERD gives `PERSON_PII` the types `text`/`date`, while 2.1 says "encrypted fields". Encrypted values are `bytea`, so they cannot be searched. Email lookup (login linking, dedupe, OPS-02) then needs blind indexes, which are not modelled.
  - `hashed_identity_key uuid` has the wrong type for a SHA-256/HMAC value (32 bytes). An unkeyed hash of name, birth date and national id can be reversed by enumeration, so it is personal data that outlives erasure.
  - `centre_details.emergency_contact jsonb` holds a person's contact data outside `person_pii`, which contradicts "the only place personal contact data lives".
- **Fix:**
  - Audit `change` holds field names and **keyed HMACs or the ciphertext of PII values**, encrypted under the subject's data key, never plaintext. The same rule applies to outbox payloads: thin events with ids only (`{"student_id": ..., "event": "GradeReleased"}`).
  - Keep the wrapped data keys in a separate store with short backup retention (for example `keys.person_deks` in its own small cluster with 7-day PITR and no manual snapshots, or DynamoDB with PITR). Document "erasure complete when backup retention ends (≤ 35 days)".
  - `person_pii` columns become `*_enc bytea` plus `email_hmac bytea` and `phone_hmac bytea`, with indexes on the HMACs. Make `hashed_identity_key` a `bytea` HMAC with a KMS-held key, set to NULL on erasure.
  - Move emergency contacts into `person_pii` (for the student) or into a `core.contacts` table that has its own data key.
  - `idempotency_keys.response` holds only the status code and resource id, not the body.

### M10. The outbox relay will skip events and retention can drop unpublished events
- **Where:** 02 D8 (outbox partitioned by day, "retention means dropping an old partition"); 03 §2.10 `platform.outbox (published_at)`; 01 §4.4.
- **What is wrong:**
  - UUIDv7 ids are given out at INSERT time, not at commit. A relay that reads with a cursor such as `WHERE id > $last_published` misses rows from a transaction that started earlier and committed later. Those events are lost silently: no FGA tuple sync, no cache invalidation, no `GradeReleased` notification.
  - Dropping yesterday's partition while the relay is behind (a broker outage) deletes events that were never published.
  - There is no RLS story for the relay: it must read all tenants without `BYPASSRLS`.
- **Fix:**
  ```sql
  CREATE INDEX outbox_unpublished ON platform.outbox (created_at) WHERE published_at IS NULL;
  ```
  - The relay polls `WHERE published_at IS NULL ORDER BY created_at LIMIT 500 FOR UPDATE SKIP LOCKED`. Alternatively, use logical decoding (Debezium-style), which delivers in commit order.
  - Before any DROP, the partition job checks `NOT EXISTS (SELECT 1 FROM <partition> WHERE published_at IS NULL)` and pages the on-call engineer if it fails.
  - The relay runs as role `app_outbox_relay`, with a policy `TO app_outbox_relay USING (true)` on `platform.outbox` only.
  - Consumers dedupe on the event `id`; the delivery guarantee is at-least-once.

### M11. The ledger and finance model cannot meet CMS-FIN-03, FINF-03/04/05
- **Where:** 03 §2.9, ERD 1.4; 02 D5; 02 §4 (`finance.journal_lines` "year, later if needed").
- **What is wrong:**
  1. **Multi-currency balance.** "Each entry sums to zero" over `amount_minor` is wrong for an entry that has lines in two currencies (for example a settlement in USD against tuition in PKR). The check must run per currency, and a functional-currency amount is needed.
  2. **Lines can be added to an old entry later.** A deferred trigger that checks the sum at commit accepts a balanced pair of lines added to a posted entry months later.
  3. There is no accounting period close, so postings into a closed or reported month are possible (FINF-06, statutory reports).
  4. **Missing tables:**
     - refunds with dual approval (CMS-FIN-03);
     - credit notes and invoice adjustments (FINF-05 "credits");
     - payment allocations (`payments.invoice_id` is single, so one payment cannot cover several invoices or instalments);
     - chargebacks;
     - payouts;
     - bank and provider reconciliation (FINF-05 "settlement ties to bank/provider reconciliation");
     - provider webhook events (FINF-04 "repeated webhook posts one ledger entry"; one payment receives many events);
     - tax codes and rates (FINF-03; D2 lists "tax codes" as global reference data, but 03 has no table);
     - instalment schedules (`fee_items.installments int` cannot hold due dates);
     - fees by cohort (CMS-FIN-01).
  5. `payments.provider_reference UNIQUE` is global; two providers can issue the same reference.
  6. Invoices are not locked after issue, so issued invoice lines remain editable. Invoice numbers must be assigned at issue, not at draft, or drafts that are deleted leave gaps.
  7. `student_awards` has `amount_minor` but no currency, and has no CHECK that exactly one of amount and percent is set.
  8. Partitioning `journal_lines` "later" is the painful migration that D8 itself warns about.
- **Fix (key DDL):**
  ```sql
  -- 1+2: post only through one function; the trigger is a backstop
  ALTER TABLE finance.journal_entries ADD COLUMN created_xid xid8 NOT NULL DEFAULT pg_current_xact_id();
  CREATE FUNCTION finance.lines_same_tx() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN
    IF (SELECT created_xid FROM finance.journal_entries WHERE id = NEW.journal_entry_id)
       <> pg_current_xact_id() THEN
      RAISE EXCEPTION 'journal entry % is sealed', NEW.journal_entry_id;
    END IF; RETURN NEW;
  END $$;
  CREATE TRIGGER lines_same_tx BEFORE INSERT ON finance.journal_lines
    FOR EACH ROW EXECUTE FUNCTION finance.lines_same_tx();

  CREATE FUNCTION finance.entry_balanced() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN
    IF EXISTS (SELECT 1 FROM finance.journal_lines WHERE journal_entry_id = NEW.journal_entry_id
               GROUP BY currency HAVING sum(amount_minor) <> 0)
       OR (SELECT sum(functional_amount_minor) FROM finance.journal_lines
           WHERE journal_entry_id = NEW.journal_entry_id) <> 0 THEN
      RAISE EXCEPTION 'unbalanced journal entry %', NEW.journal_entry_id;
    END IF; RETURN NULL;
  END $$;
  CREATE CONSTRAINT TRIGGER entry_balanced AFTER INSERT ON finance.journal_lines
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION finance.entry_balanced();
  -- journal_lines gains functional_amount_minor bigint NOT NULL and exchange_rate_id uuid
  -- (differences go to an FX gain/loss account).

  -- 3
  CREATE TABLE finance.fiscal_periods (tenant_id uuid NOT NULL, period_start date NOT NULL,
    period_end date NOT NULL, status text NOT NULL CHECK (status IN ('open','closing','closed')),
    PRIMARY KEY (tenant_id, period_start));
  -- journal_entries gains accounting_date date NOT NULL; a BEFORE INSERT trigger rejects closed periods.

  -- 4 (minimum set)
  finance.provider_events (provider text, provider_event_id text, payload_sha256 bytea,
    received_at timestamptz, processed_at timestamptz, PRIMARY KEY (provider, provider_event_id));
  finance.payment_allocations (tenant_id, payment_id, invoice_id, amount_minor)       -- sum ≤ payment
  finance.credit_notes / credit_note_lines (same shape as invoices; their own number series)
  finance.refunds (tenant_id, payment_id, amount_minor, reason, requested_by, approved_by,
    CHECK (approved_by <> requested_by))
  finance.reconciliation_runs / reconciliation_items (statement line ↔ payment/payout)
  finance.payouts (tenant_id, payout_account_version_id, amount_minor, currency, settlement_id)
  finance.tax_codes / tax_rate_versions (jurisdiction, code, rate_bp, valid_from, valid_to)
  finance.installment_plans / installment_plan_lines (due_on, amount_minor)

  -- 5
  ALTER TABLE finance.payments ADD CONSTRAINT payments_provider_ref_uk UNIQUE (provider, provider_reference);

  -- 6
  -- invoice_number nullable; CHECK (status = 'draft' OR invoice_number IS NOT NULL);
  -- a trigger blocks INSERT/UPDATE/DELETE on invoice_lines unless the parent invoice is 'draft'.
  ```
- On (8): decide now. Either partition `journal_lines` by `accounting_date` (yearly) from day one, or state that it is never partitioned. At about 5 million entries a year, never partitioning is acceptable for 10+ years, so pick that and remove the "later" note.

### M12. The academic core cannot produce a transcript or a GPA
- **Where:** 03 §2.5, §2.7; SRS CMS-SIS-02/03/04/06, LMS-EXAM-01, AI-ASSESS-02, §16.
- **What is wrong:**
  1. **No course result.** Grades exist per assessment attempt (`grade_revisions`), but nothing stores the final mark, letter grade, grade points and credits earned per `course_enrollment`. A transcript ("matches released grade ledger", CMS-SIS-06) and a GPA (CMS-SIS-04) need it. Recomputing it each time from weighted assessments breaks as soon as weights or rules change.
  2. **No grading regulations.** `academic_standings.rule_version_id` points at nothing. There is no table for grade scales (score → letter → points), GPA formulas, progression and probation thresholds, or repeat-course policy (best attempt or latest attempt). CMS-SIS-02 explicitly requires "grading regulations" to be versioned.
  3. **`attempts` has no link to the course enrollment.** With repeats (`course_enrollments.attempt_no`), an exam attempt cannot be tied to the enrollment it counts for.
  4. **No record of the items each student received.** `delivery_items` is the pool. With randomised variants (LMS-EXAM-01), nothing records which variant was served to which student in which order. Appeals and AI-ASSESS-08 reconstruction cannot rebuild the paper.
  5. **No accommodations.** `attempts.deadline_at` "includes extra time" but has no source record of an approved accommodation (CMS-SIS-01, LMS-EXAM-01, NFR-06). These are special-category health data, so they belong in `sensitive`.
  6. There is no academic calendar version and no add/drop/withdraw deadlines (CMS-SIS-03 "configurable deadlines").
  7. There is no guard against duplicate enrollment (OPS-06 "without duplicate enrollment").
- **Fix:**
  ```sql
  CREATE TABLE sis.grading_rule_versions (id uuid PRIMARY KEY, code text NOT NULL, version_no int NOT NULL,
    scale jsonb NOT NULL /* immutable once approved; read whole, never filtered */,
    gpa_method text NOT NULL, repeat_policy text NOT NULL CHECK (repeat_policy IN ('best','latest','average')),
    status text NOT NULL, approved_by uuid, approved_at timestamptz, UNIQUE (code, version_no));
  -- program_versions.grading_rule_version_id (no FK, curriculum → sis is cross-module: or move the rules to curriculum)

  CREATE TABLE sis.course_results (            -- AO, revision-based like grade_revisions
    id uuid PRIMARY KEY, course_enrollment_id uuid NOT NULL, student_id uuid NOT NULL,
    revision_no int NOT NULL, mark_x100 int, letter text, grade_points_x100 int, credits_earned int,
    grading_rule_version_id uuid NOT NULL, computed_from jsonb NOT NULL /* assessment grade revision ids */,
    released_at timestamptz, released_by uuid, reason text,
    UNIQUE (course_enrollment_id, revision_no),
    FOREIGN KEY (course_enrollment_id, student_id) REFERENCES sis.course_enrollments (id, student_id));

  ALTER TABLE assessment.attempts ADD COLUMN course_enrollment_id uuid NOT NULL;  -- no FK, sis

  CREATE TABLE assessment.attempt_items (      -- AO, written when the attempt starts
    attempt_id uuid NOT NULL REFERENCES assessment.attempts(id),
    position smallint NOT NULL, item_version_id uuid NOT NULL REFERENCES assessment.item_versions(id),
    PRIMARY KEY (attempt_id, position), UNIQUE (attempt_id, item_version_id));
  -- attempt_responses FK (attempt_id, item_version_id) → attempt_items: a response for an item that was not served is refused.

  CREATE TABLE sensitive.accommodations (id uuid PRIMARY KEY, student_id uuid NOT NULL, kind text NOT NULL,
    extra_time_pct int, details_enc bytea, approved_by uuid NOT NULL, valid_from timestamptz NOT NULL, valid_to timestamptz);
  -- attempts.accommodation_id (no FK) records which approval granted the extra time.

  CREATE TABLE sis.term_deadlines (term_id uuid, kind text CHECK (kind IN ('add','drop','withdraw','defer')),
    due_at timestamptz NOT NULL, PRIMARY KEY (term_id, kind));

  CREATE UNIQUE INDEX course_enrollment_one_active ON sis.course_enrollments (student_id, course_offering_id)
    WHERE status = 'enrolled';
  ```

### M13. Records that release and award gates depend on are missing: award authorization, grader calibration, consents
- **Where:** 03 §2.10 (only `credentials`, `revocations`); §2.8; 02 §4 lists `credentials.awards`, but 03 drops it.
- **What is wrong:**
  - **CMS-AWARD-01 / HEF-04 / HEF-10.** The degree conferral itself has no record: the requirement audit, registrar authorization, academic board authorization (two approvals), conferral date, classification and the verified delivery location. `graduation_clearances` is only an input. As modelled, a credential can be issued with no authorization row the database could check.
  - **AI-ASSESS-06 / NFR-08 / §18 Moderation.** "Block release when approved calibration threshold fails" cannot be answered, because nothing records whether grader version X passed calibration for course Y in language Z. `agent_config_versions.status = 'evaluated'` carries no evidence.
  - **Consent.** Several requirements need a consent and lawful-basis record:
    - CMS-ADM-02 (consent);
    - LMS-CLASS-02 (recording consent; today one `recordings.consent_complete bool` for many participants);
    - LMS-EXAM-04 (proctoring notice and consent);
    - CMS-SVC-05 (alumni directory consent withdrawal);
    - REG-04 (guardian consent);
    - TEN-06 (lawful basis);
    - HEF-13 (consent-based record exchange).

    Only `leads.consent_at` exists.
- **Fix:**
  ```sql
  CREATE TABLE credentials.awards (id uuid PRIMARY KEY, student_id uuid NOT NULL, program_enrollment_id uuid NOT NULL,
    program_version_id uuid NOT NULL, qualification_title text NOT NULL, classification text,
    delivering_tenant_id uuid NOT NULL, delivery_location_country char(2) NOT NULL,
    status text NOT NULL CHECK (status IN ('proposed','registrar_approved','board_approved','conferred','rescinded')),
    registrar_approved_by uuid, registrar_approved_at timestamptz,
    board_approved_by uuid, board_approved_at timestamptz, conferred_on date,
    CHECK (status NOT IN ('board_approved','conferred') OR (registrar_approved_by IS NOT NULL AND board_approved_by IS NOT NULL
           AND registrar_approved_by <> board_approved_by)));
  -- credentials.credentials.award_id NOT NULL for kind IN ('degree','certificate').

  CREATE TABLE ai.grader_calibrations (id uuid PRIMARY KEY, agent_config_version_id uuid NOT NULL,
    course_version_id uuid NOT NULL, language text NOT NULL, sample_set_file_id uuid NOT NULL,
    within_tolerance_bp int NOT NULL, threshold_bp int NOT NULL, subgroup_report_file_id uuid,
    passed bool GENERATED ALWAYS AS (within_tolerance_bp >= threshold_bp) STORED,
    approved_by uuid, approved_at timestamptz, valid_until timestamptz);

  CREATE TABLE core.consents (            -- AO: a withdrawal is a new row
    id uuid PRIMARY KEY, person_id uuid NOT NULL, tenant_id uuid NOT NULL,
    purpose text NOT NULL,              -- recording, proctoring, alumni_directory, marketing, record_exchange, ...
    lawful_basis text NOT NULL, policy_version_id uuid NOT NULL,
    action text NOT NULL CHECK (action IN ('granted','withdrawn')),
    given_by_person_id uuid NOT NULL,   -- the guardian when the subject is a minor (REG-04)
    subject_ref_type text, subject_ref_id uuid, created_at timestamptz NOT NULL);
  CREATE INDEX ON core.consents (person_id, purpose, created_at DESC);
  ```

### M14. The idempotency-key scope can return one user's response to another user
- **Where:** 03 §2.10 `platform.idempotency_keys` — `UNIQUE (tenant_id, key)`, `response jsonb`.
- **What is wrong:**
  - Keys are chosen by the client. Two users in the same tenant who send the same key (a weak client UUID generator, a copy-pasted script, or a malicious user who guesses keys) collide.
  - The second request gets back the **first user's stored response**, which is a cross-user data leak and a broken write.
  - For HQ-owned academic APIs it is unclear which `tenant_id` applies.
- **Fix:**
  ```sql
  CREATE TABLE platform.idempotency_keys (
    principal_id uuid NOT NULL, route text NOT NULL, key text NOT NULL,
    tenant_id uuid NOT NULL, request_sha256 bytea NOT NULL,
    status_code smallint, resource_id uuid,       -- no response body
    created_at timestamptz NOT NULL, expires_at timestamptz NOT NULL,
    PRIMARY KEY (principal_id, route, key));
  ```
  - A different `request_sha256` returns 422.
  - Purge in batches by `expires_at`, or partition by day like the outbox.
  - Likewise, scope `submissions.idempotency_key` as `UNIQUE (attempt_id, idempotency_key)` and `journal_entries.idempotency_key` as `UNIQUE (tenant_id, idempotency_key)`, so unique-violation errors cannot reveal anything across tenants.

### M15. Concurrency holes in the trigger-based checks (tenant cycles, separation of duties)
- **Where:** 03 §2.1 `tenants` ("a trigger blocks cycles"), `role_conflicts`, §4.4.
- **What is wrong:**
  - Under READ COMMITTED, two transactions can re-parent A under B and B under A at the same time. Each trigger sees no cycle, both commit, and the hierarchy now contains a cycle that breaks recursive scope queries (FMS-01 acceptance: "reject cycles").
  - The same write skew lets two admins grant conflicting roles (requester and approver) to one person at the same moment (CMS-FIN-05).
  - `role_conflicts` with PK `(role_a_id, role_b_id)` accepts both (A, B) and (B, A).
- **Fix:**
  - In the tenant trigger: `PERFORM pg_advisory_xact_lock(hashtext('core.tenants.tree'));` before the cycle walk. Re-parenting is rare, so a global lock is fine.
  - In the role-grant path: `PERFORM pg_advisory_xact_lock(hashtextextended('grant:'||person_id::text, 0));` before checking conflicts. Alternatively, run the grant service at SERIALIZABLE and retry.
  - `ALTER TABLE core.role_conflicts ADD CHECK (role_a_id < role_b_id);`

---

## Should-fix

### S1. "FKs to `core` are allowed" contradicts "a module moves out by changing a connection string"
- **Where:** 02 D4, §2 step 3.
- **Problem:** almost every module references `core.files`, `core.persons` and `core.tenants` through FKs. Moving `ai` or `learning` to its own cluster breaks them. RLS policies also need `core.memberships` / `core.student_access` locally.
- **Fix:** state the extraction method. `core` reference tables are replicated read-only into an extracted cluster by logical replication, and the FKs then point at the replica. Alternatively, drop FKs to `core` from the "extractable" modules (`ai`, `classroom`, `assessment` autosave) now. Remove the "dump and restore plus a connection-string change" claim.

### S2. `item_versions` is "immutable once approved" yet carries mutable, contended fields
- **Where:** 03 §2.7 `item_versions (status, embargo_until, exposure_count)`.
- **Problem:** `exposure_count` is updated each time an item is served. When 2,000 exam starts select the same pool, they contend on the same rows and create bloat. Both `exposure_count` and `embargo_until` change after approval, which contradicts immutability.
- **Fix:**
  - Count exposure from `attempt_items` (M12):
    ```sql
    SELECT item_version_id, count(*) FROM assessment.attempt_items GROUP BY 1
    ```
    Run it on the reader or roll it up nightly into `item_exposure_daily`.
  - Move lifecycle state (`status`, `embargo_until`) to `item_release_states` (AO, effective-dated).

### S3. The item bank and the tutor wall depend on application discipline, not on DB roles
- **Where:** 03 §2.7 (`answer_key_encrypted` "separate grant"), §4.1; AGENTS.md (tutor and assessor are separate); 01 §4.1.
- **Problem:** RLS cannot hide columns, and one `app` role probably has `SELECT` on `assessment.item_versions`. A tutor-path bug (AI-TEACH-08) or a mistaken ingestion of item bodies into `content_chunks` exposes exam content.
- **Fix:**
  - Use per-service, per-module DB roles: `app_api_<module>`, `app_ai_tutor`, `app_ai_grader`, `app_outbox_relay`. Switch inside the transaction with `SET LOCAL ROLE`, which PgBouncer transaction mode handles; verify the RDS Proxy behaviour in D14.
  - Move answer keys into `assessment_secure.item_keys (item_version_id PK, key_enc bytea, dek_id)`. Grant `USAGE` on that schema only to `app_ai_grader` and the scoring service.
  - `app_ai_tutor` has no `USAGE` on `assessment` or `assessment_secure`.
  - Add a CI test that connects as `app_ai_tutor` and expects `permission denied` on `assessment.*`.

### S4. RLS performance and correctness details
- **Where:** 02 D3, D14; 01 §12 #14.
- **Fix the policy template:**
  - Wrap settings as InitPlans, `tenant_id = ANY ((SELECT app.tenant_ids()))`, with `app.tenant_ids()` a `STABLE` SQL function over `current_setting('app.tenant_ids', true)::uuid[]`. Without the wrapper, the cast is evaluated for every row.
  - For HQ sessions, use an `app.is_hq_scope()` branch limited to `TO app_api_hq`, not a 1,000-element array.
- **Leakproof trap:** quals that are not leakproof (`ILIKE`, `jsonb @>`, `@@` full-text, pg_trgm) are not used as index conditions ahead of RLS quals. Lead, ticket or forum search on RLS tables therefore degrades to filtered scans. Plan search in a separate index, or use a `SECURITY DEFINER` search function that applies the tenant predicate explicitly and is reviewed.
- **Partitions:**
  - RLS on a partitioned parent does not apply when a partition is queried directly. Never grant the app roles privileges on partitions; keep pg_partman `inherit_privileges = false`.
  - The CI check "every tenant table has `relforcerowsecurity`" must either exclude `relispartition` tables, or pg_partman's template must set RLS on children. Otherwise CI fails, or someone disables the check.
- **Cross-tenant jobs** (settlement across a master franchise's children, the nightly consistency check, HQ reports, the outbox relay) need named roles with explicit `TO <role>` policies. Write this down now, or someone will grant `BYPASSRLS` under deadline pressure.

### S5. Status history lives only in the audit log
- **Where:** 03 §0 "Status history", §3.1.
- **Problem:** effective dates have legal and financial weight:
  - when a withdrawal took effect (refund calculation, transcript "W", OPS-06 financial reconciliation);
  - when a franchise was suspended (FMS-08);
  - when an offer was accepted (CMS-ADM-05).

  These become audit-log queries over partitions that are archived to S3 after months. That couples domain logic to audit retention and to the audit stream design.
- **Fix:** keep audit for tamper evidence. For lifecycle entities whose dates matter (`program_enrollments`, `course_enrollments`, `applications`, `offers`, `tenants`, `agreements`), add a module-local AO `*_transitions (entity_id, from_status, to_status, effective_at, reason, actor_id, created_at)`. At minimum, add effective-date columns (`withdrawn_effective_on`, `suspended_at`).

### S6. Territory overlap detection is far weaker than FMS-03
- **Where:** 03 §2.2 `territories.boundary_geojson jsonb`, `territory_rights` exclusion; DM-3.
- **Problems:**
  - The exclusion constraint only catches two **exclusive** rights on the **same territory row**. It misses:
    - (a) an exclusive right on "Punjab" against an exclusive right on "Lahore" (nested areas);
    - (b) two different territory rows whose polygons overlap;
    - (c) an exclusive right against another tenant's non-exclusive right.
  - FMS-03 "exceptions" are not modelled, and `territory_rights` is not tied to the agreement version that granted it (FMS-06).
- **Fix:**
  - Either adopt PostGIS now (`geometry(MultiPolygon, 4326)` and a GiST index; overlap check `ST_Overlaps OR ST_Within`, in the approval service under an advisory lock), or model territories as a hierarchy of admin-area codes (ISO 3166-2 and below) with a closure table, and check overlap by ancestry.
  - Add `territory_rights.agreement_version_id` (same module, FK) and `franchise.territory_exceptions`.
  - Exclusion for (c):
    ```sql
    EXCLUDE USING gist (territory_id WITH =, tstzrange(valid_from, valid_to) WITH &&)
      WHERE (exclusivity = 'exclusive')
    ```
    plus a trigger that rejects a non-exclusive right overlapping any exclusive right held by another tenant.

### S7. The tenant hierarchy has no history and no fast descendant lookup
- **Where:** 03 §2.1 `tenants.parent_id`; FMS-01 ("effective dates"), FMS-10 (exit moves children to HQ or a successor).
- **Problem:** re-parenting overwrites `parent_id`. A royalty settlement for last quarter then cannot tell who the master franchise was at the time. Every request's scope also needs a recursive CTE.
- **Fix:**
  - Add `core.tenant_parents (tenant_id, parent_id, valid_from, valid_to)` with `EXCLUDE USING gist (tenant_id WITH =, tstzrange(valid_from, valid_to) WITH &&)`.
  - Add a trigger-maintained `core.tenant_closure (ancestor_id, descendant_id, depth, PRIMARY KEY (ancestor_id, descendant_id))` for the current tree. It feeds `app.tenant_ids()` and the OpenFGA sync.

### S8. Numbering: student numbers should not be per franchise; invoice numbers need an issue-time series
- **Where:** 02 D1 (`PK-LHR-2027-000123`); 03 §2.10 `numbering_sequences`.
- **Problems:**
  - A student number that encodes the franchise ("LHR") is wrong after a transfer and conflicts with "HQ owns the record". Student numbers do not need to be gap-free.
  - `UPDATE numbering_sequences ... RETURNING` holds a row lock until commit. That is fine for invoices if numbering is the **last** step of a short transaction, and harmful if it is done early in a long one.
  - Invoice series are per legal issuer **and** per document type (invoice, credit note) **and** sometimes per jurisdiction or branch (FINF-03 "jurisdiction-specific invoice fields").
- **Fix:**
  - Student number: one global HQ series per cell, such as `IVU-27-4F7K2Q`, from a native sequence plus a check digit. Gaps are acceptable.
  - `numbering_sequences` primary key: `(tenant_id, series_code, period)`.
  - Document the rule: assign numbers at `issue` as the last statement before commit.

### S9. `roles.grantable_by_role_ids uuid[]`
- **Where:** 03 §2.1.
- **Problem:** an array has no FK integrity (a deleted role leaves a dangling id), is hard to index for "who can grant X", and contradicts the junction-table principle the document applies everywhere else.
- **Fix:**
  ```sql
  CREATE TABLE core.role_grantability (
    grantor_role_id uuid REFERENCES core.roles(id),
    grantable_role_id uuid REFERENCES core.roles(id),
    PRIMARY KEY (grantor_role_id, grantable_role_id));
  ```

### S10. jsonb used for data that is queried, enforced or security-critical
- **Where:** 03 §2.4 `offers.conditions`; §2.8 `agent_config_versions.retrieval_scope`, `tool_allowlist`; §2.7 `assessments.blueprint`; §2.2 `centre_details.emergency_contact`.
- **Problems:**
  - Conditional offers need per-condition status, evidence and verifier (CMS-ADM-04).
  - `retrieval_scope` *is* the tenant and knowledge filter of the AI wall (TEN-03, OPS-07 "local staff cannot substitute unapproved ... knowledge sources"). Keeping it in jsonb means no FK to approved sources and no query for "which agents can read source X".
  - The blueprint drives AI-ASSESS-01 coverage validation.
- **Fix:**
  - `admissions.offer_conditions (offer_id, code, description, status, met_at, verified_by)`.
  - `ai.agent_config_sources (agent_config_version_id, content_asset_id | course_version_id, approved_by)`.
  - `ai.agent_config_tools (agent_config_version_id, tool_code, requires_approval bool)`.
  - `assessment.blueprint_rows (assessment_id, outcome_id, cognitive_level, item_count, marks_x100)`.

### S11. Dual approval recorded as columns on mutable rows
- **Where:** 03 §2.9 `payout_accounts (approved_by, second_approver)`, `settlements (approved_by, second_approver)`.
- **Problem:** updating a payout account overwrites the previous approved values, so the evidence of who approved which bank details is lost (FINF-05). Nothing prevents the same person from approving twice, or the requester from approving.
- **Fix:**
  ```sql
  CREATE TABLE finance.payout_account_versions (   -- AO
    id uuid PRIMARY KEY, tenant_id uuid NOT NULL, payout_account_id uuid NOT NULL,
    details_enc bytea NOT NULL, requested_by uuid NOT NULL, approved_by uuid, second_approver uuid,
    status text NOT NULL,
    CHECK (approved_by IS NULL OR approved_by <> requested_by),
    CHECK (second_approver IS NULL OR second_approver NOT IN (requested_by, approved_by)));
  ```
  Payouts reference the version. Apply the same CHECKs on `settlements` and `refunds`.

### S12. Settlements cannot be reproduced "to currency precision" (FINF-02/03)
- **Where:** 03 §2.9 `settlements (royalty_rule_id, exchange_rate_id)`.
- **Problem:** there is one rate per settlement, but receipts arrive in several currencies. There are no settlement lines tying gross receipts, taxes, refunds and the eligible base to the source payments and refunds, and there is no stored rounding rule. The SRS example (1,000 − 100 = 900 × 10% = 90) cannot be reproduced from the stored rows.
- **Fix:**
  - Add `finance.settlement_lines (settlement_id, source_type, source_id, gross_minor, tax_minor, refund_minor, eligible_base_minor, currency, exchange_rate_id, converted_minor, rounding_mode)`.
  - Add `settlements.formula_snapshot jsonb` (the frozen rule parameters) and `settlements.calc_sha256`.
  - FINF-04 "refund reverses applicable royalty" then becomes a negative settlement line in the next period.

### S13. No stated rule for `date` versus `timestamptz`
- **Where:** 02 D6 (validity is `timestamptz`); 03: `agreement_versions.effective_from/expires_on date`, `academic_terms.starts_on/ends_on date`, `invoices.due_on date`, `settlements.period_start date`, `compliance.audits.scheduled_on`.
- **Problem:** a deadline "15 February" means different instants in Lahore and Amman. `date` columns are correct for civil and legal dates, but then the governing time zone must be explicit. 02 D6 says everything is `timestamptz`, and 03 silently does otherwise.
- **Fix:** add a D6 rule:
  - civil dates (contracts, invoice due dates, terms, birth dates) are `date`, interpreted in a named zone (`tenants.timezone` or `academic_terms.timezone`);
  - instants and deadlines enforced by code (exam close, add/drop cut-off) are `timestamptz`.
  - Add `timezone text NOT NULL` to `core.tenants` (it is currently only on `centre_details`) and to `sis.academic_terms`.

### S14. Autosave write path: TOAST churn and doubled writes
- **Where:** 02 §1 (autosave row), 03 §2.7 `attempt_responses`, `autosave_history`.
- **Problem:** an essay answer of 10–50 KB is TOASTed. Every 15-second upsert rewrites the TOAST chunks and also inserts a full history copy. At 2,000 essays that is about 4–6 MB/s of heap plus WAL churn for unchanged text. HOT does not help TOAST. Monthly history partitions also keep "short-retention" data for up to two months.
- **Fix:**
  - The client sends `content_sha256` and the server skips writes when nothing changed (`ON CONFLICT ... DO UPDATE ... WHERE attempt_responses.content_sha256 IS DISTINCT FROM EXCLUDED.content_sha256`).
  - Write history only on change and at most once a minute per item.
  - Use daily partitions for `autosave_history`.
  - On `attempt_responses`: `fillfactor = 70`, `autovacuum_vacuum_scale_factor = 0.01`, `toast.autovacuum_vacuum_scale_factor = 0.01`.
  - Load-test this exact pattern in the k6 test.

### S15. Contradictions between 02 and 03 that must be resolved in the documents
| 02 says | 03 says |
|---|---|
| `core.delegations` table (§4) | Merged into `role_grants` (fine; update 02) |
| `core.security_events` partitioned by month (D8, §4) | Table missing |
| `admissions.catalog_entries` (§4); CMS-ADM-01 needs catalog versions and effective dates | Missing |
| `credentials.awards` | Missing (see M13) |
| `services.referrals`, `research_projects`, `ethics_approvals` | Missing (CMS-SVC-01/04, HEF-05/06) |
| `notifications.templates` | Missing |
| `finance.journal_lines` partitioned by year "later" | Not partitioned (see M11 point 8) |
| D3: `tenant_id NOT NULL` on tenant-owned tables | NULL for HQ in four tables (M7) |
| D3: "every index starts with `tenant_id`" | PK `(id)` does not; hot-path indexes `(student_id, status)` |
| D6: validity is `timestamptz` | Several `date` validity columns (S13) |
| D2: `classroom` isolation key `course_offering_id` | `attendance` carries `delivering_tenant_id` |
| D4: cross-module references have no FK | `items.outcome_id`, `rubrics.course_version_id`, `attendance.student_id`, `learner_memory.student_id`/`course_offering_id`, `sessions.agent_config_version_id` are not marked "no FK" |
| §3.2: copies on `grade_revisions`, `submissions` have composite-FK protection | The columns are absent from 2.7, and the FK is impossible (M4) |
| §16 SRS: "Submission 1:N GradeRevision" | `grade_revisions` hangs off `attempts`; add a nullable `submission_id` for multi-submission work (portfolio, project resubmission) |

### S16. SRS requirements with no table (beyond M11–M13)
| Requirement | Missing structure (minimum) |
|---|---|
| SEC-10 kill switch per agent, course and tenant (01 §8) | `ai.kill_switches (scope_type, scope_id, agent_config_id, active, reason, set_by, set_at)`; checked by the gateway, cached with outbox invalidation |
| SEC-10 / §16 "tool decisions"; consequential-action approval | `ai.tool_calls (agent_run_id, tool_code, args_sha256, decision, approved_by)` |
| AI-TEACH-06, TEN-03: conversation isolation, reset per conversation | `ai.conversations (id, tenant_id, student_id, course_offering_id, agent_config_version_id, reset_at)`; `agent_runs.conversation_id` |
| §18 offline evaluation and pilot before approval | `ai.evaluations (agent_config_version_id, dataset_version, metrics jsonb, report_file_id, passed, approved_by)` |
| LMS-EXAM-04, §16 "biometric ... separately encrypted" | `sensitive.identity_verifications (attempt_id, method, result, evidence_enc, dek_id, consent_id)` |
| HEF-08 authorised exam centres and invigilators per program; incident evidence and chain of custody | `assessment.exam_centre_authorizations (centre_tenant_id, program_id, valid_from, valid_to)`, `assessment.invigilator_authorizations`, `assessment.exam_incidents (attempt_id \| session_id, kind, evidence_file_id, recorded_by)`. The `invigilator` role already has `assessment.incident.record` but no table |
| CMS-FIN-04 financial aid with restricted documents and "reviewers see only assigned cases" | `finance.aid_applications`, `finance.aid_case_assignments`; RLS by assignment |
| CMS-FIN-05 staff records, workload, procurement | `core.staff_profiles`, `finance.purchase_requests (requested_by, approved_by, CHECK (approved_by <> requested_by))` |
| OPS-05 training, background checks, role expiry | `franchise.staff_checks (membership_id, kind, status, expires_on, evidence_file_id)` |
| FMS-02 permitted services | `franchise.agreement_services (agreement_version_id, service_code)` |
| FMS-05 references, funding and jurisdictional documents | `franchise.application_documents` |
| FMS-07 authorised domains, payment configuration, onboarding checklist | `core.tenant_domains (domain UNIQUE, tenant_id, verified_at)` (also needed for cell routing, in the control plane), `franchise.onboarding_tasks`, `finance.payment_provider_configs` |
| FMS-08: states applicant, due_diligence, approved, contracted | Not in `tenants.status`. Document the mapping between `franchise.applications.status` and `tenants.status`, or add the states |
| OPS-10 brand assets and approval of public claims | `franchise.marketing_claims (tenant_id, text, status, approved_by)`, `brand_assets` |
| OPS-11, HEF-11 satisfaction surveys; review case on a threshold breach | `services.surveys`, `compliance.quality_review_cases` |
| CMS-ADM-04 waitlists and admission appeals | Add `waitlisted` to the application and offer statuses; `admissions.decision_appeals` |
| CMS-ADM-06, HEF-02 reusable approved equivalence mappings; versioned credit frameworks | `curriculum.credit_frameworks (code, version)`, `curriculum.equivalence_mappings (source_institution, source_course, framework_id, target_course_id, approved_by, valid_from, valid_to)` |
| HEF-03 TNE agreements kept separate from franchise contracts | `compliance.academic_partnerships (kind validation/articulation/joint, partner, program_id, valid_from, valid_to, file_id)` |
| HEF-01 qualification level, accreditation scope, permitted locations | Columns on `program_authorizations`: `qualification_level`, `accreditation_scope`, `assessment_rules`; plus `program_authorization_locations` |
| HEF-07 placements; HEF-13 mobility and exchange; HEF-15 regulatory submissions | `sis.placements`, `sis.exchange_agreements`, `compliance.regulatory_submissions` |
| LMS-CLASS-03 bookmarks and notes; LMS-CLASS-04 groups and study rooms; LMS-LAB-01..04 lab environments, capstones and contribution evidence | `classroom.bookmarks`, `classroom.notes`, `classroom.groups` / `group_members`, `lab.environments` (pinned image digest), `lab.sessions`, `assessment.contribution_evidence` |
| LMS-COURSE-01 weekly units and activities; outcome → rubric criterion | `curriculum.units`, `curriculum.activities`, `rubric_criteria.outcome_id` |
| SEC-08 legal hold and retention | `compliance.legal_holds (scope_type, scope_id, reason, placed_by, released_at)`, `compliance.retention_rules (data_class, keep_for, basis)`; erasure and partition-drop jobs must check them (D8 promises "partitions under legal hold are detached" with no table to decide it) |
| TEN-05 restricted bulk exports; CMS-FIN-06 export controls | `platform.data_exports (requested_by, scope, row_count, approved_by, file_id, expires_at)` |
| TEN-09 integrations and keys revoked on offboarding | `core.tenant_integrations (tenant_id, kind, secret_ref, status)` |

Phase gating is fine: these tables can be built in the module task that needs them. But 03 claims to list "every table". It should either include them or add a section "known gaps, owner, milestone".

### S17. Regional cells: the source of truth for global data and course offerings across cells are undefined
- **Where:** 02 D2 ("global reference data ... copied to every cell"), D18, §2 step 4; 03 §2.5 (`course_offerings` "taught centrally by HQ").
- **Problems:**
  1. Which cell is the writer for curriculum, roles, permissions, currencies and country policies, and how do updates reach other cells (logical replication, or event-sourced publish)? Program version ids must be identical everywhere.
  2. A centrally taught `course_offering` (one forum, one live session) with students from tenants in two cells must exist in both cells, or the forum mixes residency-bound data (TEN-06).
  3. The global student index plus a student who moves between cells: which cell holds the academic record?
- **Fix:**
  - Write a D19 "control plane vs cell" section:
    - reference data is authored in the control-plane database and pushed to cells as versioned, immutable rows (cells treat them as read-only, with the same UUIDs);
    - `course_offerings` and everything under them are per cell (`cell_code` on the offering);
    - a student's academic record lives in the cell of their **current** delivering tenant and moves through the D18 transfer job.

### S18. Backup, PITR, tenant-aware restore and RTO are not designed
- **Where:** 02 (no section); NFR-05, TEN-08 ("tenant-aware restoration"), SEC-12.
- **Problems:**
  - Aurora PITR restores a whole cluster. Restoring one tenant means PITR to a side cluster and then copying that tenant's rows back. HQ-owned academic rows have no `tenant_id`, so the copy has to be selected by the set of students instead.
  - Restored audit rows would break the live hash chain.
  - Cross-region backup copies must respect residency (TEN-06).
- **Fix:**
  - Add a "Backup and restore" section:
    - the PITR window (35 days);
    - snapshot copies only to regions in the cell's residency allow-list;
    - a per-tenant restore runbook (side cluster, then a `COPY` by `tenant_id` and by the `core.student_access` student set, written into `restore_*` staging schemas, with an audit restore record rather than a re-chain);
    - a quarterly restore drill that times the RTO at the year-3 database size.
  - Record that the per-person key store (M9) has a different backup retention.

### S19. Drizzle-kit will not produce most of this DDL
- **Where:** 02 §5 (task 7), D8, D13.
- **Problem:** per the Drizzle docs, partitioned tables are introspected as ordinary tables, and DDL that drizzle-kit does not support (`PARTITION BY`, `EXCLUDE`, triggers, constraint triggers, `FORCE ROW LEVEL SECURITY`, `xid8` defaults) must go in custom SQL migrations. Mixing generated and hand-written migrations causes schema drift. A later `drizzle-kit generate` can also produce statements that fight the hand-written objects.
- **Fix:**
  - The migrations are SQL files. Treat drizzle-kit output as a draft that is reviewed and edited.
  - CI applies all migrations to a fresh PG 18 and diffs `pg_dump --schema-only` against a committed snapshot.
  - Squawk runs on the SQL.
  - Drizzle table definitions are for typing queries only.

### S20. Missing uniqueness constraints that the requirements depend on
Add these:
- `program_versions UNIQUE (program_id, version_no)`, and the same for every `*_versions` table;
- `grade_revisions UNIQUE (attempt_id, revision_no)`;
- `attempts UNIQUE (delivery_id, student_id, attempt_no)` plus `CHECK (attempt_no <= max_attempts)` enforced in the service;
- `course_enrollments UNIQUE (program_enrollment_id, course_offering_id, attempt_no)`;
- `accounts UNIQUE (idp_issuer, idp_subject)` (`sub` is only unique per issuer or realm, and each cell may run its own Keycloak);
- `learner_memory UNIQUE (student_id, course_offering_id)`;
- `memberships`: the exclusion constraint as `EXCLUDE USING gist (tenant_id WITH =, person_id WITH =, kind WITH =, tstzrange(valid_from, valid_to) WITH &&)` (needs `btree_gist`), plus `CHECK (valid_to IS NULL OR valid_to > valid_from)` on every validity pair;
- `credentials UNIQUE (award_id, kind) WHERE status = 'valid'`.

### S21. The "no sole AI final decision" invariant has no backstop in the database
- **Where:** AGENTS.md §4; 03 §2.7 `grade_releases`.
- **Problem:** this invariant is non-negotiable, yet a bug in the release service can release an `ai`-sourced revision on a high-stakes assessment, or release while a moderation case is still open.
- **Fix:** a `BEFORE INSERT` trigger on `grade_releases` (all in the same module) that rejects the release when:
  - `source = 'ai'` and `assessments.high_stakes`;
  - or `confidence_bp` is below the configured threshold;
  - or `EXISTS (open moderation_cases for the attempt)`;
  - or no passing calibration exists for the grader version, course and language (M13; read it through a replicated view or a cached flag, because `ai` is cross-module).

### S22. `content_chunks` and retrieval
- **Where:** 03 §2.8, §5.
- **Problems:**
  - `vector(n)` has no `embedding_model` or version, so changing the model means re-embedding everything in place.
  - An HNSW index over all courses, filtered down to one course version and tenant, is a highly selective filter. Even with iterative scans, both recall and latency are uncertain.
  - Nothing prevents assessment content from being ingested (AI-TEACH-08).
- **Fix:**
  - Add `embedding_model text NOT NULL` and `UNIQUE (content_asset_id, chunk_no, embedding_model)`.
  - Benchmark exact search on a B-tree filter (`WHERE course_version_id = $1 ORDER BY embedding <=> $2 LIMIT 8`, often under 50k chunks per course) against HNSW. If HNSW is kept, use partial indexes per embedding model.
  - Ingestion takes only `curriculum.content_assets` with `classification <> 'assessment'`, and runs under `app_ai_ingest`, which has no access to `assessment`.

### S23. `students.status` duplicates the enrollment state without protection
- **Where:** 03 §2.5 `students.status (active / leave / withdrawn / graduated)` against `program_enrollments.status`, together with DM-1 (several active programs).
- **Problem:** a student on leave from a degree but active in a microcredential has no single correct status, so the two will drift.
- **Fix:** derive the status from `program_enrollments`. Keep on `students` only person-level states (`active` / `deceased` / `erased`).

### S24. `sensitive` schema rows cannot be scoped
- **Where:** 03 §2.10 `sensitive.case_notes (ticket_id, body_encrypted, author_person_id)`; 02 D17 ("stricter RLS").
- **Problem:** there is no tenant, subject or assignment column, so there is nothing for "stricter RLS" to use. CMS-SVC-02 ("route to authorised specialist") and OPS-09 (safeguarding reaches a designated officer) need access based on assignment.
- **Fix:** add `tenant_id`, `subject_person_id` and `sensitive.case_access (case_id, person_id, granted_by, valid_to)`. The policy is `EXISTS (case_access for current person)`, and every read goes through a `SECURITY DEFINER` function that also writes an audit row (D17 "audit on every read").

---

## Nice-to-have

1. **Use PK `(tenant_id, id)` on tenant-owned tables** instead of PK `(id)` plus `UNIQUE (tenant_id, id)`. That is one index instead of two (16-byte and 32-byte keys), and the PK also serves RLS-filtered lookups. No cross-module FK needs `id` alone.
2. **UUIDv7 reveals the creation time** of any id that leaves the system (application id, student id in URLs). 02 D1 claims "IDs reveal no counts", which is true, but they do reveal timestamps. Keep public-facing identifiers separate (as is already done with `verification_code`).
3. **Lookup tables instead of CHECK lists** for sets that tenants or HQ extend often (ticket kinds, fee kinds, document kinds). Keep CHECK lists for state machines. To change a CHECK list, use `ADD CONSTRAINT ... NOT VALID`, then `VALIDATE`.
4. **Prerequisite and elective groups:** `course_prerequisites.group_no` for "A or B", and `program_elective_groups (program_version_id, name, min_credits)`.
5. **`credentials.status` duplicates `revocations`:** derive the status, or make a trigger set it only from a revocation insert.
6. **Keyset pagination on non-id sort keys** needs composite cursors, `(created_at, id)` or `(status, created_at, id)`. Document this in D12.
7. **Column data-classification catalog** (01 §7, "classification tags on columns"): `COMMENT ON COLUMN ... IS 'class=pii'` plus a CI check that every column in a module schema is classified. The redaction in logs, outbox and analytics CDC is driven from it.
8. **Optimistic concurrency** (SRS §16): a `row_version int NOT NULL DEFAULT 1` convention on mutable tables, with `UPDATE ... WHERE id = $1 AND row_version = $2`.
9. **pg_partman on Aurora:** confirm the extension version and the maintenance runner (its background worker or `pg_cron`). Premake at least 4 future partitions, and alert when it falls to 2 or fewer. A missing future partition makes inserts fail (or land in a default partition that later blocks attaching the real one).
10. **Expiry of the auth context cache** (03 §4.3): use a TTL of `min(60 s, earliest valid_to among the loaded grants and memberships)`, so a scheduled expiry (TEN-04) takes effect without waiting for an outbox event that never fires.

---

## What is good and should be kept

- **UUIDv7 keys with readable numbers kept in separate columns** (D1). Correct for cells and tenant moves.
- **Schema per module, with no cross-module FKs** (D4). The principle is right; only the `core` exception needs the S1 extraction story.
- **HQ owns the academic record; franchises get scoped access** (D2). This is the right model for OPS-06 and HEF-04. M4 only fixes how access is derived.
- **Composite tenant FKs between tenant-owned tables** (D3). A real database-level wall against cross-tenant pointers.
- **Money as `bigint` minor units with a currency table holding exponents, and rates as `numeric`** (D5). Keep. Add the M11 fixes around it.
- **Append-only facts with corrections as new rows, and no `is_deleted`** (D7). Keep, and add the enforcement triggers (`BEFORE UPDATE OR DELETE` and `BEFORE TRUNCATE` that raise) so the table owner and migrations are also held to it.
- **Partitioning the big tables from day one, with retention by dropping partitions** (D8). Keep, with the M1, M2 and M10 corrections.
- **Files and AI payloads out of rows, with SHA-256 kept** (D9). Keep; M3 only removes `core.files` from the AI path.
- **xAPI and raw AI history out of the OLTP database; analytics fed by CDC** (§1, D16). The most important scaling decision, and it is right.
- **Keycloak alone holds credentials; tokens carry identity only; roles are loaded on the server** (03 §4.2). Correct for TEN-04.
- **One `role_grants` table for normal, delegated and break-glass grants, with OpenFGA tuples generated from it** (03 §3.1). Good single source of truth.
- **No stored invoice totals or balances; computed from lines** (03 §3.1). Avoids a whole class of drift and hot rows.
- **The distinction between commercial permission and legal authorization** (03 §3.4). Correct and often missed.
- **Expand-and-contract migrations, `lock_timeout`, `CONCURRENTLY`, Squawk** (D13). Keep, and add the schema-diff CI from S19.
- **Transaction-scoped tenant context, with the RDS Proxy pinning test planned** (D14). Right question, right fallback.
- **A writer/reader split from day one with a lag guard** (D15).
- **The explicit "deliberate copies" table** (03 §3.2). It is a good discipline; M4 shows one of its claims was wrong, which is exactly why the table exists.

---

## Top 15 findings

1. **M1** – On partitioned tables, the PK and UNIQUE keys must include the partition key. FKs into partitioned tables block retention drops. Notification idempotency breaks at month boundaries.
2. **M4** – `delivering_tenant_id` is "updated on transfer" on append-only tables, and the claimed composite-FK protection is impossible across modules. Make it immutable and drive access from `core.student_access`.
3. **M5** – `person_pii` and about 20 tables with student data have no column RLS can use. Require scope columns and a CI manifest.
4. **M2** – Grading AgentRuns are deleted after 13 months, which breaks AI-ASSESS-08 and the AGENTS.md append-only rule. Split grading runs out and keep them.
5. **M12** – No course result, grading-rule versions, attempt→enrollment link, served-item record or accommodations. Transcripts and GPA cannot be produced.
6. **M11** – Ledger: the balance check is not per currency, lines can be added to old entries, there is no period close, and refunds, credit notes, allocations, provider events, reconciliation and tax tables are missing.
7. **M8** – The audit head row serialises every audited transaction (HQ is one stream for all academic writes) and the jsonb hash cannot be verified. Use asynchronous xid-horizon sealing with canonical bytes.
8. **M9** – PII flows into immutable audit, outbox and idempotency bodies. Crypto-shred keys sit inside the backups. Blind indexes and a keyed identity hash are missing.
9. **M6** – Linking franchise leads to global persons leaks PII between tenants (OPS-02). Keep tenant-owned lead contacts plus a dedupe function that returns no data.
10. **M13** – No award authorization record, no grader calibration record and no consent ledger. The release and award gates cannot be enforced.
11. **M3** – AI payload files in `core.files` add about 2 billion unpartitioned rows a year. Use deterministic S3 keys with hashes on the run.
12. **M10** – The outbox relay with a UUIDv7 cursor skips late-committing events, and the partition drop can delete unpublished events.
13. **M7** – NULL `tenant_id` for HQ breaks RLS and lets the HQ audit chain fork. Use the HQ tenant id and NOT NULL everywhere.
14. **M14 + M15** – The idempotency scope can replay another user's response. Cycle and separation-of-duties triggers have write-skew races. Scope keys by principal and route, and use advisory locks.
15. **S3 + S4** – Enforce the tutor/assessor and module walls with per-service DB roles and an answer-key schema. Fix the RLS template (InitPlan wrapping, leakproof search, partition privileges, named cross-tenant job roles).
