-- Franchise renewal reminders and remediation (Milestone 1 task 50, go-live
-- gate (e); SRS FMS-10 "notify owners before expiry, track remediation and
-- renewal", FMS-06, FMS-08, REG-06, HEF-12; milestone Decisions 24, 37 and
-- 44; data model 2.4; database design D2 kind T, D3, D8, D9; decision log
-- 2026-12-24).
--
-- franchise.renewal_cases        kind T: one per signed agreement version
--                                that comes up for renewal; opened by the
--                                reminder job at the first reminder, or by
--                                HQ earlier; decided once: `renewed` (with
--                                the fresh funding check and the new draft
--                                version it created) or `not_renewed`.
-- franchise.remediation_items    kind T: what must be put right before a
--                                renewal, each with an owner, a due date
--                                and evidence; escalated to HQ once when
--                                overdue.
-- franchise.remediation_evidence kind T, append-only: the checked evidence
--                                files submitted for an item.
-- franchise.renewal_reminders    kind T, append-only: one row per agreement
--                                version and milestone (the renewal notice
--                                date, 90, 30 and 7 days before expiry, and
--                                the day after a lapse), so each reminder is
--                                sent at most once whatever the job reruns.
-- franchise.renewal_notices      kind T: one message owed to one person on
--                                the tenant it goes out on (the franchise
--                                for its owners, HQ for HQ staff), published
--                                once by the worker through the core outbox
--                                (D9) for task 7's notification triggers.
--
-- Who acts: HQ (`franchise.renewal.manage`, the franchise director, HQ,
-- inherits down) opens a case, records remediation items and their
-- evidence, accepts or reopens them and decides the renewal, in their own
-- tenant scope under per-command policies; the triggers check the code
-- again in the database (core.caller_holds_renewal_permission()). Evidence
-- is accepted only by another person than its submitter (four eyes). A
-- renewal is refused while any item is not closed or without a fresh
-- funding check: the latest decided funding check of the current teach-out
-- plan is `sufficient` (the same formula as activation, Decisions 37: at
-- least max(term cost, six months of delivery cost)), was submitted for
-- `renewal` and was checked after the case opened (Decisions 44). The
-- decision creates the next draft agreement version with the expiring
-- version's programs, services and territory rights over the new term;
-- task 20's signing (signed evidence and two HQ approvals) follows. After
-- go-live, signing a version that extends the term needs that decision
-- (franchise.check_renewal_signing()), and no version is signed once the
-- franchise has ended.
--
-- An agreement that is not renewed lapses on its expiry date: the
-- enrollment gate already refuses new sales and enrolments from then on
-- (`franchise.agreement_expired`, task 20); HQ moves the franchise to
-- `expired` through the two-person lifecycle step of task 15, which the
-- core trigger of 20261228900300 allows only once the agreement has lapsed.
-- No student's access, record or learning is touched by any step here
-- (FMS-08, REG-06, AGENTS.md "students are protected").
--
-- Notices carry ids, codes and counts only, never free text (TOP-8): the
-- remediation description stays behind the sign-in.
--
-- Squawk: day counts and row versions are small bounded integers, not keys.
-- squawk-ignore-file prefer-bigint-over-int
--
-- migration-safety: allow AUDIT_SCHEMA -- reason: the definers insert the reminder and escalation audit events on the franchise's stream under the policy below; the text gate reads the functions' `SELECT ... INTO` and `BEFORE TRUNCATE ON` as unqualified DML or TRUNCATE in a file whose functions set search_path; every table is schema-qualified
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: definers owned by the NOLOGIN fn_franchise_renewal (worker reads and writes, the lapse read) and fn_franchise_history (the timeline trigger) (D3), executable only by the roles FUNCTION_GRANTS lists; exact grants of the RLS manifest entries

-- ---------------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------------

CREATE TABLE franchise.renewal_cases (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT app.uuidv7(),
  -- The signed version that comes up for renewal.
  agreement_version_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'open'
    CONSTRAINT renewal_cases_status_known CHECK (status IN ('open', 'renewed', 'not_renewed')),
  -- NULL: opened by the reminder job at the first reminder.
  opened_by uuid,
  opened_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  decided_by uuid,
  decided_at timestamptz,
  decision_reason_code text CONSTRAINT renewal_cases_reason_known CHECK (
    decision_reason_code IN ('renewal_approved', 'franchise_withdrew', 'remediation_failed',
                             'commercial_terms', 'hq_decision')),
  -- The fresh funding check and the draft version a renewal created.
  funding_check_id uuid,
  renewal_version_id uuid,
  row_version integer NOT NULL DEFAULT 1
    CONSTRAINT renewal_cases_row_version_positive CHECK (row_version > 0),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, agreement_version_id)
    REFERENCES franchise.agreement_versions (tenant_id, id),
  FOREIGN KEY (tenant_id, funding_check_id)
    REFERENCES franchise.teach_out_funding_checks (tenant_id, id),
  FOREIGN KEY (tenant_id, renewal_version_id)
    REFERENCES franchise.agreement_versions (tenant_id, id),
  CONSTRAINT renewal_cases_one_per_version UNIQUE (tenant_id, agreement_version_id),
  CONSTRAINT renewal_cases_decided CHECK (
    (status = 'open')
    = (decided_by IS NULL AND decided_at IS NULL AND decision_reason_code IS NULL)),
  CONSTRAINT renewal_cases_renewed CHECK (
    (status = 'renewed')
    = (funding_check_id IS NOT NULL AND renewal_version_id IS NOT NULL)),
  CONSTRAINT renewal_cases_reason_fits CHECK (
    status = 'open'
    OR (status = 'renewed') = (decision_reason_code = 'renewal_approved'))
);
COMMENT ON TABLE franchise.renewal_cases IS
  'Renewal of a franchise agreement version (FMS-10, task 50): opened at the first reminder or by HQ, decided once.';
COMMENT ON COLUMN franchise.renewal_cases.tenant_id IS 'class=internal';
COMMENT ON COLUMN franchise.renewal_cases.id IS 'class=internal';
COMMENT ON COLUMN franchise.renewal_cases.agreement_version_id IS 'class=internal';
COMMENT ON COLUMN franchise.renewal_cases.status IS 'class=internal';
COMMENT ON COLUMN franchise.renewal_cases.opened_by IS 'class=internal';
COMMENT ON COLUMN franchise.renewal_cases.opened_at IS 'class=internal';
COMMENT ON COLUMN franchise.renewal_cases.decided_by IS 'class=internal';
COMMENT ON COLUMN franchise.renewal_cases.decided_at IS 'class=internal';
COMMENT ON COLUMN franchise.renewal_cases.decision_reason_code IS 'class=internal';
COMMENT ON COLUMN franchise.renewal_cases.funding_check_id IS 'class=internal';
COMMENT ON COLUMN franchise.renewal_cases.renewal_version_id IS 'class=internal';
COMMENT ON COLUMN franchise.renewal_cases.row_version IS 'class=internal';
COMMENT ON COLUMN franchise.renewal_cases.updated_at IS 'class=internal';
-- One open case per franchise at a time.
CREATE UNIQUE INDEX renewal_cases_one_open ON franchise.renewal_cases (tenant_id)
  WHERE status = 'open';
CREATE INDEX renewal_cases_funding_idx ON franchise.renewal_cases (tenant_id, funding_check_id);
CREATE INDEX renewal_cases_renewal_version_idx
  ON franchise.renewal_cases (tenant_id, renewal_version_id);

CREATE TABLE franchise.remediation_items (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT app.uuidv7(),
  case_id uuid NOT NULL,
  category text NOT NULL CONSTRAINT remediation_items_category_known CHECK (category IN (
    'compliance', 'finance', 'academic_quality', 'student_support', 'safeguarding', 'staffing',
    'teach_out', 'other')),
  -- What must be put right, written by HQ staff. Never in a notice or an
  -- audit event (TOP-8); staff are told not to name people here.
  description text NOT NULL CONSTRAINT remediation_items_description_shape
    CHECK (pg_catalog.char_length(description) BETWEEN 1 AND 500 AND description !~ '[[:cntrl:]]'),
  -- The person accountable for it: current staff of the franchise or HQ
  -- when recorded (checked by the API).
  owner_person_id uuid NOT NULL,
  due_on date NOT NULL,
  status text NOT NULL DEFAULT 'open'
    CONSTRAINT remediation_items_status_known
    CHECK (status IN ('open', 'evidence_submitted', 'closed')),
  closed_by uuid,
  closed_at timestamptz,
  -- The evidence the closer accepted.
  close_evidence_id uuid,
  -- Set once by the escalation job when the item is overdue.
  escalated_at timestamptz,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  row_version integer NOT NULL DEFAULT 1
    CONSTRAINT remediation_items_row_version_positive CHECK (row_version > 0),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, case_id) REFERENCES franchise.renewal_cases (tenant_id, id),
  CONSTRAINT remediation_items_closed CHECK (
    (status = 'closed')
    = (closed_by IS NOT NULL AND closed_at IS NOT NULL AND close_evidence_id IS NOT NULL))
);
COMMENT ON TABLE franchise.remediation_items IS
  'Remediation before a renewal (FMS-10, task 50): owner, due date and evidence; escalated to HQ once when overdue.';
COMMENT ON COLUMN franchise.remediation_items.tenant_id IS 'class=internal';
COMMENT ON COLUMN franchise.remediation_items.id IS 'class=internal';
COMMENT ON COLUMN franchise.remediation_items.case_id IS 'class=internal';
COMMENT ON COLUMN franchise.remediation_items.category IS 'class=internal';
COMMENT ON COLUMN franchise.remediation_items.description IS 'class=confidential; free text written by staff';
COMMENT ON COLUMN franchise.remediation_items.owner_person_id IS 'class=internal';
COMMENT ON COLUMN franchise.remediation_items.due_on IS 'class=internal';
COMMENT ON COLUMN franchise.remediation_items.status IS 'class=internal';
COMMENT ON COLUMN franchise.remediation_items.closed_by IS 'class=internal';
COMMENT ON COLUMN franchise.remediation_items.closed_at IS 'class=internal';
COMMENT ON COLUMN franchise.remediation_items.close_evidence_id IS 'class=internal';
COMMENT ON COLUMN franchise.remediation_items.escalated_at IS 'class=internal';
COMMENT ON COLUMN franchise.remediation_items.created_by IS 'class=internal';
COMMENT ON COLUMN franchise.remediation_items.created_at IS 'class=internal';
COMMENT ON COLUMN franchise.remediation_items.row_version IS 'class=internal';
COMMENT ON COLUMN franchise.remediation_items.updated_at IS 'class=internal';
CREATE INDEX remediation_items_case_idx ON franchise.remediation_items (tenant_id, case_id);
-- The escalation job's work list.
CREATE INDEX remediation_items_overdue_idx ON franchise.remediation_items (tenant_id, due_on)
  WHERE status <> 'closed' AND escalated_at IS NULL;

CREATE TABLE franchise.remediation_evidence (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT app.uuidv7(),
  item_id uuid NOT NULL,
  -- A checked upload of purpose franchise.remediation_evidence by the
  -- submitter (loose; checked by the API through the files module).
  file_id uuid NOT NULL,
  submitted_by uuid NOT NULL,
  submitted_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, item_id) REFERENCES franchise.remediation_items (tenant_id, id)
);
COMMENT ON TABLE franchise.remediation_evidence IS
  'Evidence submitted for a remediation item (FMS-10, task 50): append-only.';
COMMENT ON COLUMN franchise.remediation_evidence.tenant_id IS 'class=internal';
COMMENT ON COLUMN franchise.remediation_evidence.id IS 'class=internal';
COMMENT ON COLUMN franchise.remediation_evidence.item_id IS 'class=internal';
COMMENT ON COLUMN franchise.remediation_evidence.file_id IS 'class=internal';
COMMENT ON COLUMN franchise.remediation_evidence.submitted_by IS 'class=internal';
COMMENT ON COLUMN franchise.remediation_evidence.submitted_at IS 'class=internal';
CREATE INDEX remediation_evidence_item_idx
  ON franchise.remediation_evidence (tenant_id, item_id, submitted_at);

CREATE TABLE franchise.renewal_reminders (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT app.uuidv7(),
  agreement_version_id uuid NOT NULL,
  milestone text NOT NULL CONSTRAINT renewal_reminders_milestone_known
    CHECK (milestone IN ('notice', 'days_90', 'days_30', 'days_7', 'lapsed')),
  -- The day the milestone fell due.
  due_on date NOT NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, agreement_version_id)
    REFERENCES franchise.agreement_versions (tenant_id, id),
  -- Each reminder at most once (FMS-10; the job reruns safely).
  CONSTRAINT renewal_reminders_once UNIQUE (tenant_id, agreement_version_id, milestone)
);
COMMENT ON TABLE franchise.renewal_reminders IS
  'Renewal reminders sent per agreement version and milestone (FMS-10, task 50): each at most once; append-only.';
COMMENT ON COLUMN franchise.renewal_reminders.tenant_id IS 'class=internal';
COMMENT ON COLUMN franchise.renewal_reminders.id IS 'class=internal';
COMMENT ON COLUMN franchise.renewal_reminders.agreement_version_id IS 'class=internal';
COMMENT ON COLUMN franchise.renewal_reminders.milestone IS 'class=internal';
COMMENT ON COLUMN franchise.renewal_reminders.due_on IS 'class=internal';
COMMENT ON COLUMN franchise.renewal_reminders.created_at IS 'class=internal';

CREATE TABLE franchise.renewal_notices (
  -- The tenant the message goes out on: the franchise for its owners, HQ
  -- for HQ staff (the recipient's staff link there lets the email job read
  -- the address).
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT app.uuidv7(),
  franchise_tenant_id uuid NOT NULL,
  kind text NOT NULL CONSTRAINT renewal_notices_kind_known
    CHECK (kind IN ('renewal_reminder', 'agreement_lapsed', 'remediation_overdue')),
  -- The reminder (renewal_reminder, agreement_lapsed) or the item
  -- (remediation_overdue) the message is about.
  subject_id uuid NOT NULL,
  person_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  published_at timestamptz,
  PRIMARY KEY (tenant_id, id),
  CONSTRAINT renewal_notices_once UNIQUE (tenant_id, kind, subject_id, person_id)
);
COMMENT ON TABLE franchise.renewal_notices IS
  'Renewal messages owed to one person (FMS-10, task 50); published once by the worker through the core outbox.';
COMMENT ON COLUMN franchise.renewal_notices.tenant_id IS 'class=internal';
COMMENT ON COLUMN franchise.renewal_notices.id IS 'class=internal';
COMMENT ON COLUMN franchise.renewal_notices.franchise_tenant_id IS 'class=internal';
COMMENT ON COLUMN franchise.renewal_notices.kind IS 'class=internal';
COMMENT ON COLUMN franchise.renewal_notices.subject_id IS 'class=internal';
COMMENT ON COLUMN franchise.renewal_notices.person_id IS 'class=internal';
COMMENT ON COLUMN franchise.renewal_notices.created_at IS 'class=internal';
COMMENT ON COLUMN franchise.renewal_notices.published_at IS 'class=internal';
CREATE INDEX renewal_notices_pending_idx ON franchise.renewal_notices (tenant_id, created_at)
  WHERE published_at IS NULL;

-- ---------------------------------------------------------------------------
-- Shared checks (invoker, run as the writing role)
-- ---------------------------------------------------------------------------

-- The table owner passes; the renewal job's owner passes to the checks of
-- its own writes; every other writer needs a signed-in person whose scope
-- holds HQ and the row's tenant and who holds `franchise.renewal.manage`
-- on it (checked again in the database, as task 21 does for onboarding).
CREATE FUNCTION franchise.renewal_writer(p_relid oid, p_tenant_id uuid) RETURNS boolean
  LANGUAGE plpgsql
  STABLE
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF CURRENT_USER = (SELECT pg_catalog.pg_get_userbyid(c.relowner)
                       FROM pg_catalog.pg_class c WHERE c.oid = p_relid) THEN
    RETURN false;
  END IF;
  IF app.person_id() IS NULL
     OR NOT (app.hq_tenant_id() = ANY (app.tenant_ids()))
     OR NOT (p_tenant_id = ANY (app.tenant_ids()))
     OR NOT core.caller_holds_renewal_permission(p_tenant_id) THEN
    RAISE EXCEPTION 'franchise.permission_denied: HQ renewal managers write renewals'
      USING ERRCODE = '42501';
  END IF;
  RETURN true;
END
$fn$;
COMMENT ON FUNCTION franchise.renewal_writer(oid, uuid) IS
  'False for the table owner; true for an HQ renewal manager with the tenant in scope; refuses anyone else (task 50).';

-- The franchise's lifecycle status as the writing role reads it (core.tenants
-- is readable in the caller's scope); NULL outside it.
CREATE FUNCTION franchise.renewal_tenant_status(p_tenant_id uuid) RETURNS text
  LANGUAGE sql
  STABLE
  SET search_path = pg_catalog, pg_temp
  RETURN (SELECT t.status FROM core.tenants t WHERE t.id = p_tenant_id);
COMMENT ON FUNCTION franchise.renewal_tenant_status(uuid) IS
  'The tenant''s lifecycle status in the caller''s scope (task 50).';

-- ---------------------------------------------------------------------------
-- renewal cases
-- ---------------------------------------------------------------------------

CREATE FUNCTION franchise.check_renewal_case() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
  v_current uuid;
  v_expired boolean;
  v_old franchise.agreement_versions%ROWTYPE;
  v_new franchise.agreement_versions%ROWTYPE;
  v_latest record;
BEGIN
  -- The reminder job opens a case at the first reminder, nothing else.
  IF CURRENT_USER = 'fn_franchise_renewal' THEN
    IF TG_OP <> 'INSERT' OR NEW.status <> 'open' OR NEW.opened_by IS NOT NULL
       OR NEW.row_version <> 1 THEN
      RAISE EXCEPTION 'franchise.renewal_case_start: the job only opens a case'
        USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF NOT franchise.renewal_writer(TG_RELID, NEW.tenant_id) THEN
    RETURN NEW;
  END IF;
  IF franchise.renewal_tenant_status(NEW.tenant_id) IS DISTINCT FROM 'active'
     AND franchise.renewal_tenant_status(NEW.tenant_id) IS DISTINCT FROM 'suspended' THEN
    RAISE EXCEPTION 'franchise.renewal_tenant_not_live: renewals are for live franchises'
      USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'open' OR NEW.opened_by IS DISTINCT FROM v_me OR NEW.row_version <> 1
       OR NEW.funding_check_id IS NOT NULL OR NEW.renewal_version_id IS NOT NULL THEN
      RAISE EXCEPTION 'franchise.renewal_case_start: a case starts open by the caller'
        USING ERRCODE = '23514';
    END IF;
    -- Only the current, unexpired version comes up for renewal.
    SELECT c.version_id, c.expired INTO v_current, v_expired
      FROM franchise.current_agreement_version(NEW.tenant_id) c;
    IF v_current IS DISTINCT FROM NEW.agreement_version_id OR v_expired THEN
      RAISE EXCEPTION 'franchise.renewal_version_not_current: only the current agreement version is renewed'
        USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.agreement_version_id IS DISTINCT FROM OLD.agreement_version_id
     OR NEW.opened_by IS DISTINCT FROM OLD.opened_by
     OR NEW.opened_at IS DISTINCT FROM OLD.opened_at THEN
    RAISE EXCEPTION 'franchise.renewal_case_fixed: what a case is never changes'
      USING ERRCODE = '23514';
  END IF;
  -- A renewal whose draft was withdrawn opens again (the draft's
  -- withdrawal does this in the same statement, reopen_withdrawn_renewal()).
  IF OLD.status = 'renewed' AND NEW.status = 'open' THEN
    IF NEW.decided_by IS NOT NULL OR NEW.renewal_version_id IS NOT NULL
       OR NOT EXISTS (SELECT 1 FROM franchise.agreement_versions v
                       WHERE v.tenant_id = NEW.tenant_id AND v.id = OLD.renewal_version_id
                         AND v.status = 'withdrawn') THEN
      RAISE EXCEPTION 'franchise.renewal_case_decided: a decided case never changes'
        USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.status <> 'open' THEN
    RAISE EXCEPTION 'franchise.renewal_case_decided: a decided case never changes'
      USING ERRCODE = '23514';
  END IF;
  IF NEW.status = 'open' OR NEW.decided_by IS DISTINCT FROM v_me THEN
    RAISE EXCEPTION 'franchise.renewal_transition_invalid: a case is decided once, by the caller'
      USING ERRCODE = '22023';
  END IF;
  IF NEW.status = 'not_renewed' THEN
    RETURN NEW;
  END IF;

  -- A renewal: every remediation item closed.
  IF EXISTS (SELECT 1 FROM franchise.remediation_items i
              WHERE i.tenant_id = NEW.tenant_id AND i.case_id = NEW.id AND i.status <> 'closed') THEN
    RAISE EXCEPTION 'franchise.remediation_open: every remediation item is closed before a renewal'
      USING ERRCODE = '23514';
  END IF;
  -- A fresh funding check (Decisions 37, 44): the latest decided check of
  -- the current plan, sufficient, submitted for the renewal and checked
  -- since the case opened. Read as the caller (HQ reads funding checks).
  SELECT f.id, f.status, f.reason, f.checked_at INTO v_latest
    FROM franchise.teach_out_funding_checks f
    JOIN franchise.teach_out_plans p ON p.tenant_id = f.tenant_id AND p.id = f.plan_id
   WHERE f.tenant_id = NEW.tenant_id
     AND p.status IN ('approved', 'active')
     AND f.status IN ('sufficient', 'shortfall', 'evidence_rejected')
   ORDER BY f.submitted_at DESC, f.id DESC
   LIMIT 1;
  IF v_latest.id IS NULL OR v_latest.id IS DISTINCT FROM NEW.funding_check_id
     OR v_latest.status <> 'sufficient' OR v_latest.reason <> 'renewal'
     OR v_latest.checked_at < OLD.opened_at THEN
    RAISE EXCEPTION 'franchise.renewal_funding_not_fresh: a renewal needs a sufficient funding check made for it'
      USING ERRCODE = '23514';
  END IF;
  -- The new draft continues the current version (the case's, or an
  -- amendment of the same agreement signed since the case opened) without
  -- a gap; an expired agreement is not renewed, it has lapsed.
  SELECT c.version_id, c.expired INTO v_current, v_expired
    FROM franchise.current_agreement_version(NEW.tenant_id) c;
  SELECT * INTO v_old FROM franchise.agreement_versions v
   WHERE v.tenant_id = NEW.tenant_id AND v.id = v_current;
  IF v_current IS NULL OR v_expired OR v_old.agreement_id IS DISTINCT FROM (
       SELECT cv.agreement_id FROM franchise.agreement_versions cv
        WHERE cv.tenant_id = NEW.tenant_id AND cv.id = NEW.agreement_version_id) THEN
    RAISE EXCEPTION 'franchise.renewal_version_not_current: the agreement has no current version to renew'
      USING ERRCODE = '23514';
  END IF;
  SELECT * INTO v_new FROM franchise.agreement_versions v
   WHERE v.tenant_id = NEW.tenant_id AND v.id = NEW.renewal_version_id;
  IF v_new.id IS NULL OR v_new.agreement_id IS DISTINCT FROM v_old.agreement_id
     OR v_new.status <> 'draft' OR v_new.version_no <= v_old.version_no
     OR v_new.expires_on <= v_old.expires_on
     OR v_new.effective_from <= v_old.effective_from
     OR v_new.effective_from > v_old.expires_on + 1 THEN
    RAISE EXCEPTION 'franchise.renewal_version_invalid: the renewal continues the current version'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION franchise.check_renewal_case() IS
  'Row trigger before writes: HQ opens and decides a renewal once; a renewal needs closed remediation and a fresh funding check (FMS-10, Decisions 37, 44).';

-- ---------------------------------------------------------------------------
-- remediation items and evidence
-- ---------------------------------------------------------------------------

-- Locks the item's case and refuses unless it is open.
CREATE FUNCTION franchise.lock_open_renewal_case(p_tenant_id uuid, p_case_id uuid)
  RETURNS void
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_status text;
BEGIN
  SELECT c.status INTO v_status FROM franchise.renewal_cases c
   WHERE c.tenant_id = p_tenant_id AND c.id = p_case_id
     FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'franchise.permission_denied: the case is not in the caller''s scope'
      USING ERRCODE = '42501';
  END IF;
  IF v_status <> 'open' THEN
    RAISE EXCEPTION 'franchise.renewal_case_decided: a decided case takes no remediation'
      USING ERRCODE = '23514';
  END IF;
END
$fn$;
COMMENT ON FUNCTION franchise.lock_open_renewal_case(uuid, uuid) IS
  'Locks a renewal case for its remediation writes, or refuses when it is decided (task 50).';

CREATE FUNCTION franchise.check_remediation_item() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
  v_latest record;
BEGIN
  -- The escalation job only marks an overdue item escalated, once.
  IF CURRENT_USER = 'fn_franchise_renewal' THEN
    IF TG_OP <> 'UPDATE' OR OLD.escalated_at IS NOT NULL OR NEW.escalated_at IS NULL
       OR NEW.status IS DISTINCT FROM OLD.status OR NEW.due_on IS DISTINCT FROM OLD.due_on
       OR NEW.owner_person_id IS DISTINCT FROM OLD.owner_person_id
       OR NEW.closed_by IS DISTINCT FROM OLD.closed_by
       OR NEW.row_version IS DISTINCT FROM OLD.row_version THEN
      RAISE EXCEPTION 'franchise.remediation_item_fixed: the job only marks an overdue item escalated'
        USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF NOT franchise.renewal_writer(TG_RELID, NEW.tenant_id) THEN
    RETURN NEW;
  END IF;
  PERFORM franchise.lock_open_renewal_case(NEW.tenant_id, NEW.case_id);
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'open' OR NEW.created_by IS DISTINCT FROM v_me OR NEW.row_version <> 1
       OR NEW.escalated_at IS NOT NULL
       OR NEW.due_on < (pg_catalog.now() AT TIME ZONE 'UTC')::date THEN
      RAISE EXCEPTION 'franchise.remediation_item_start: an item starts open by the caller, due today or later'
        USING ERRCODE = '23514';
    END IF;
    -- A bounded list (security review): at most 100 items per case.
    IF (SELECT pg_catalog.count(*) FROM franchise.remediation_items i
         WHERE i.tenant_id = NEW.tenant_id AND i.case_id = NEW.case_id) >= 100 THEN
      RAISE EXCEPTION 'franchise.remediation_too_many: a case holds at most 100 items'
        USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.case_id IS DISTINCT FROM OLD.case_id OR NEW.category IS DISTINCT FROM OLD.category
     OR NEW.description IS DISTINCT FROM OLD.description
     OR NEW.owner_person_id IS DISTINCT FROM OLD.owner_person_id
     OR NEW.due_on IS DISTINCT FROM OLD.due_on OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NEW.escalated_at IS DISTINCT FROM OLD.escalated_at THEN
    RAISE EXCEPTION 'franchise.remediation_item_fixed: what an item asks never changes'
      USING ERRCODE = '23514';
  END IF;
  IF OLD.status = 'closed' THEN
    RAISE EXCEPTION 'franchise.remediation_item_closed: a closed item never changes'
      USING ERRCODE = '23514';
  END IF;
  -- The latest evidence of the item.
  SELECT e.id, e.submitted_by, e.submitted_at INTO v_latest FROM franchise.remediation_evidence e
   WHERE e.tenant_id = NEW.tenant_id AND e.item_id = NEW.id
   ORDER BY e.submitted_at DESC, e.id DESC
   LIMIT 1;
  IF OLD.status = 'open' AND NEW.status = 'evidence_submitted' THEN
    -- New evidence of the caller's, submitted since the item last changed
    -- (a reopened item's rejected evidence never counts again).
    IF v_latest.id IS NULL OR v_latest.submitted_by IS DISTINCT FROM v_me
       OR v_latest.submitted_at <= OLD.updated_at THEN
      RAISE EXCEPTION 'franchise.remediation_evidence_missing: the caller submits evidence first'
        USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.status = 'evidence_submitted' AND NEW.status = 'closed' THEN
    -- Four eyes: the evidence is accepted by another person than its
    -- submitter.
    IF v_latest.submitted_by = v_me THEN
      RAISE EXCEPTION 'franchise.remediation_self_close: the submitter does not accept their own evidence'
        USING ERRCODE = '42501';
    END IF;
    IF NEW.closed_by IS DISTINCT FROM v_me OR NEW.close_evidence_id IS DISTINCT FROM v_latest.id THEN
      RAISE EXCEPTION 'franchise.remediation_transition_invalid: the caller accepts the latest evidence'
        USING ERRCODE = '22023';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.status = 'evidence_submitted' AND NEW.status = 'open' THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'franchise.remediation_transition_invalid: % -> % is not allowed',
    OLD.status, NEW.status
    USING ERRCODE = '22023';
END
$fn$;
COMMENT ON FUNCTION franchise.check_remediation_item() IS
  'Row trigger before writes: HQ records items on an open case; evidence is accepted by another person (FMS-10, task 50).';

CREATE FUNCTION franchise.check_remediation_evidence() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_case uuid;
  v_status text;
BEGIN
  IF NOT franchise.renewal_writer(TG_RELID, NEW.tenant_id) THEN
    RETURN NEW;
  END IF;
  IF NEW.submitted_by IS DISTINCT FROM app.person_id() THEN
    RAISE EXCEPTION 'franchise.remediation_evidence_start: the caller submits the evidence'
      USING ERRCODE = '23514';
  END IF;
  SELECT i.case_id, i.status INTO v_case, v_status FROM franchise.remediation_items i
   WHERE i.tenant_id = NEW.tenant_id AND i.id = NEW.item_id
     FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'franchise.permission_denied: the item is not in the caller''s scope'
      USING ERRCODE = '42501';
  END IF;
  PERFORM franchise.lock_open_renewal_case(NEW.tenant_id, v_case);
  IF v_status <> 'open' THEN
    RAISE EXCEPTION 'franchise.remediation_transition_invalid: evidence is submitted for an open item'
      USING ERRCODE = '22023';
  END IF;
  -- A bounded list (security review): at most 20 submissions per item.
  IF (SELECT pg_catalog.count(*) FROM franchise.remediation_evidence e
       WHERE e.tenant_id = NEW.tenant_id AND e.item_id = NEW.item_id) >= 20 THEN
    RAISE EXCEPTION 'franchise.remediation_too_many: an item holds at most 20 submissions'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION franchise.check_remediation_evidence() IS
  'Row trigger before inserts: HQ submits evidence for an open item of an open case (task 50).';

-- ---------------------------------------------------------------------------
-- signing after go-live (invoker, run as the signing role)
-- ---------------------------------------------------------------------------

-- A renewal draft keeps the term its decision approved. Signing a version
-- (task 20) once the franchise has gone live: never after
-- it has ended; and a version that extends the term beyond the newest
-- signed version's expiry is a renewal, signed only with the renewal decision that created
-- it and while the teach-out is still funded (FMS-10, HEF-12).
CREATE FUNCTION franchise.check_renewal_signing() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_status text;
  v_signed_until date;
  v_signed_from date;
BEGIN
  IF CURRENT_USER = (SELECT pg_catalog.pg_get_userbyid(c.relowner)
                       FROM pg_catalog.pg_class c WHERE c.oid = TG_RELID) THEN
    RETURN NEW;
  END IF;
  -- The term a renewal decision approved is fixed (security review of task
  -- 50): a renewal draft's dates and type never change after the decision.
  IF (NEW.effective_from IS DISTINCT FROM OLD.effective_from
      OR NEW.expires_on IS DISTINCT FROM OLD.expires_on
      OR NEW.renewal_notice_days IS DISTINCT FROM OLD.renewal_notice_days
      OR NEW.franchise_type IS DISTINCT FROM OLD.franchise_type
      OR NEW.sub_franchising_allowed IS DISTINCT FROM OLD.sub_franchising_allowed)
     AND EXISTS (SELECT 1 FROM franchise.renewal_cases c
                  WHERE c.tenant_id = NEW.tenant_id AND c.status = 'renewed'
                    AND c.renewal_version_id = NEW.id) THEN
    RAISE EXCEPTION 'franchise.renewal_terms_fixed: the renewal decision fixed this draft''s term'
      USING ERRCODE = '23514';
  END IF;
  IF NOT (OLD.status = 'draft' AND NEW.status = 'signed') THEN
    RETURN NEW;
  END IF;
  v_status := franchise.renewal_tenant_status(NEW.tenant_id);
  IF v_status IS NULL THEN
    RAISE EXCEPTION 'franchise.permission_denied: the franchise is not in the caller''s scope'
      USING ERRCODE = '42501';
  END IF;
  IF v_status IN ('expired', 'terminated', 'exited') THEN
    RAISE EXCEPTION 'franchise.agreement_ended: an ended franchise signs no version'
      USING ERRCODE = '23514';
  END IF;
  IF v_status NOT IN ('active', 'suspended') THEN
    RETURN NEW;
  END IF;
  -- The term as the newest signed version sets it (a later version
  -- replaces an earlier one, task 20).
  SELECT v.expires_on, v.effective_from INTO v_signed_until, v_signed_from
    FROM franchise.agreement_versions v
   WHERE v.tenant_id = NEW.tenant_id AND v.agreement_id = NEW.agreement_id
     AND v.status = 'signed' AND v.id <> NEW.id
   ORDER BY v.version_no DESC
   LIMIT 1;
  IF v_signed_until IS NULL OR NEW.expires_on <= v_signed_until THEN
    RETURN NEW;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM franchise.renewal_cases c
                  WHERE c.tenant_id = NEW.tenant_id AND c.status = 'renewed'
                    AND c.renewal_version_id = NEW.id) THEN
    RAISE EXCEPTION 'franchise.renewal_decision_missing: a version that extends the term needs a renewal decision'
      USING ERRCODE = '23514';
  END IF;
  -- The draft may have been re-dated since the decision (task 20 lets a
  -- draft change before its evidence): it still continues the signed term
  -- without a gap.
  IF NEW.effective_from <= v_signed_from OR NEW.effective_from > v_signed_until + 1 THEN
    RAISE EXCEPTION 'franchise.renewal_version_invalid: the renewal continues the current version'
      USING ERRCODE = '23514';
  END IF;
  IF NOT franchise.teach_out_funded(NEW.tenant_id) THEN
    RAISE EXCEPTION 'franchise.teach_out_unfunded: a renewal is signed only while the teach-out is funded'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION franchise.check_renewal_signing() IS
  'Row trigger before a version changes: a renewal draft keeps its decided term; none is signed after the franchise ended; a term extension needs the renewal decision and funding (FMS-10, task 50).';

-- A wrong renewal draft is put right by withdrawing it (task 20): its case
-- opens again for a new decision (domain review of task 50), so the
-- franchise can still renew. An AFTER trigger, so the case's check sees the
-- draft withdrawn. Runs as the withdrawing role; the case's check still
-- needs `franchise.renewal.manage` (franchise_director holds it with task
-- 20's code). The reopening joins the case's timeline; the withdrawal has
-- its own audit event (task 20).
CREATE FUNCTION franchise.reopen_withdrawn_renewal() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF franchise.renewal_tenant_status(NEW.tenant_id) IN ('active', 'suspended') THEN
    UPDATE franchise.renewal_cases c
       SET status = 'open', decided_by = NULL, decided_at = NULL, decision_reason_code = NULL,
           funding_check_id = NULL, renewal_version_id = NULL,
           row_version = c.row_version + 1, updated_at = pg_catalog.now()
     WHERE c.tenant_id = NEW.tenant_id AND c.status = 'renewed' AND c.renewal_version_id = NEW.id;
  END IF;
  RETURN NULL;
END
$fn$;
COMMENT ON FUNCTION franchise.reopen_withdrawn_renewal() IS
  'AFTER trigger: withdrawing a renewal draft reopens its case for a new decision (FMS-10, task 50).';

-- ---------------------------------------------------------------------------
-- The timeline (owner fn_franchise_history)
-- ---------------------------------------------------------------------------

-- Every case and item status, the first included, joins
-- franchise.status_history (D8): the caller as the actor, or the system for
-- the case the reminder job opens.
CREATE FUNCTION franchise.record_renewal_status() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
BEGIN
  IF TG_TABLE_SCHEMA <> 'franchise'
     OR TG_TABLE_NAME NOT IN ('renewal_cases', 'remediation_items') THEN
    RETURN NULL;
  END IF;
  INSERT INTO franchise.status_history (tenant_id, entity_type, entity_id, from_status, to_status,
                                        reason_code, actor_type, actor_id)
  VALUES (NEW.tenant_id,
          CASE TG_TABLE_NAME WHEN 'renewal_cases' THEN 'franchise.renewal_case'
                             ELSE 'franchise.remediation_item' END,
          NEW.id, CASE WHEN TG_OP = 'UPDATE' THEN OLD.status END, NEW.status,
          -- The case's decision reason; items have none (read by name, as
          -- the two tables differ).
          pg_catalog.to_jsonb(NEW) ->> 'decision_reason_code',
          CASE WHEN v_me IS NULL THEN 'system' ELSE 'person' END, v_me);
  RETURN NULL;
END
$fn$;
COMMENT ON FUNCTION franchise.record_renewal_status() IS
  'AFTER trigger: a renewal case or remediation item status joins franchise.status_history (D8).';

-- ---------------------------------------------------------------------------
-- The worker's definers (owner fn_franchise_renewal)
-- ---------------------------------------------------------------------------

-- The latest reminder milestone due on `p_today` for a version, or NULL:
-- `lapsed` the day after expiry; else the latest of the renewal notice date
-- (task 20's renewal_notice_on) and 90, 30 and 7 days before expiry that
-- fall after the notice date and on or before today. The API's TS copy
-- (renewal-rules.ts) is compared with it on the same cases by the
-- integration test.
CREATE FUNCTION franchise.renewal_milestone_due(p_expires_on date, p_notice_on date,
                                                p_today date)
  RETURNS TABLE (milestone text, due_on date)
  LANGUAGE sql
  IMMUTABLE
  SET search_path = pg_catalog, pg_temp
AS $fn$
  SELECT m.milestone, m.due_on
    FROM (VALUES ('lapsed', p_expires_on + 1),
                 ('days_7', p_expires_on - 7),
                 ('days_30', p_expires_on - 30),
                 ('days_90', p_expires_on - 90),
                 ('notice', p_notice_on)) AS m (milestone, due_on)
   WHERE m.due_on <= p_today
     AND (m.milestone IN ('notice', 'lapsed') OR m.due_on > p_notice_on)
     AND (m.milestone = 'lapsed') = (p_today > p_expires_on)
   ORDER BY m.due_on DESC
   LIMIT 1
$fn$;
COMMENT ON FUNCTION franchise.renewal_milestone_due(date, date, date) IS
  'The latest renewal reminder milestone due today for a version, or none (FMS-10, task 50).';

-- Sends the reminders due on `p_today`: for every live franchise's current
-- signed version, the latest milestone due, once (the unique reminder row),
-- never an earlier one after a later one, and none once the case is decided
-- (except the lapse alert to HQ, which also covers a renewal never signed).
-- The first reminder opens the renewal case. Each reminder queues one
-- notice per recipient (owners and HQ; HQ only for a lapse) and an audit
-- event on the franchise's stream. Returns what it sent, ids and counts.
CREATE FUNCTION franchise.run_renewal_reminders(p_today date)
  RETURNS TABLE (tenant_id uuid, reminder_id uuid, milestone text, notices integer)
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  r record;
  v_due record;
  v_id uuid;
  v_case uuid;
  v_count integer;
BEGIN
  IF p_today IS NULL THEN
    RAISE EXCEPTION 'franchise.reminder_day_missing: the day is required' USING ERRCODE = '22023';
  END IF;
  FOR r IN
    SELECT DISTINCT ON (v.tenant_id) v.tenant_id AS franchise_id, v.id AS version_id,
           v.agreement_id, v.expires_on, v.renewal_notice_on
      FROM franchise.agreement_versions v
      JOIN franchise.agreements a ON a.tenant_id = v.tenant_id AND a.id = v.agreement_id
     WHERE v.status = 'signed' AND a.status IN ('signed', 'active')
       AND v.effective_from <= p_today
     ORDER BY v.tenant_id, v.version_no DESC
  LOOP
    IF COALESCE(core.franchise_lifecycle_status(r.franchise_id), '') NOT IN ('active', 'suspended') THEN
      CONTINUE;
    END IF;
    SELECT d.milestone, d.due_on INTO v_due
      FROM franchise.renewal_milestone_due(r.expires_on, r.renewal_notice_on, p_today) d;
    IF v_due.milestone IS NULL THEN
      CONTINUE;
    END IF;
    -- One renewal per agreement term: an amendment signed in the window
    -- (a newer version with the same expiry) shares the reminders and the
    -- case of the version it replaced, so nothing is sent twice.
    IF v_due.milestone <> 'lapsed' AND EXISTS (
         SELECT 1 FROM franchise.renewal_cases c
           JOIN franchise.agreement_versions cv
             ON cv.tenant_id = c.tenant_id AND cv.id = c.agreement_version_id
          WHERE c.tenant_id = r.franchise_id AND cv.agreement_id = r.agreement_id
            AND cv.expires_on = r.expires_on AND c.status <> 'open') THEN
      CONTINUE;
    END IF;
    IF EXISTS (SELECT 1 FROM franchise.renewal_reminders m
                 JOIN franchise.agreement_versions mv
                   ON mv.tenant_id = m.tenant_id AND mv.id = m.agreement_version_id
                WHERE m.tenant_id = r.franchise_id AND mv.agreement_id = r.agreement_id
                  AND mv.expires_on = r.expires_on AND m.due_on >= v_due.due_on) THEN
      CONTINUE;
    END IF;
    v_id := NULL;
    INSERT INTO franchise.renewal_reminders (tenant_id, agreement_version_id, milestone, due_on)
    VALUES (r.franchise_id, r.version_id, v_due.milestone, v_due.due_on)
    ON CONFLICT DO NOTHING
    RETURNING id INTO v_id;
    IF v_id IS NULL THEN
      CONTINUE;
    END IF;
    IF v_due.milestone <> 'lapsed' THEN
      -- The renewal is tracked from the first reminder; an open case of
      -- an earlier version keeps its place (one open case per franchise).
      v_case := NULL;
      INSERT INTO franchise.renewal_cases (tenant_id, agreement_version_id)
      VALUES (r.franchise_id, r.version_id)
      ON CONFLICT DO NOTHING
      RETURNING id INTO v_case;
      IF v_case IS NOT NULL THEN
        INSERT INTO audit.events (tenant_id, occurred_at, schema_version, category, action,
                                  outcome, reason_code, actor_type, target_type, target_id,
                                  target_tenant_id)
        VALUES (r.franchise_id, pg_catalog.now(), 1, 'admin', 'franchise.renewal_case.opened',
                'success', v_due.milestone, 'system', 'franchise.renewal_case', v_case,
                r.franchise_id);
      END IF;
    END IF;
    INSERT INTO franchise.renewal_notices (tenant_id, franchise_tenant_id, kind, subject_id,
                                           person_id)
    SELECT x.notice_tenant_id, r.franchise_id,
           CASE WHEN v_due.milestone = 'lapsed' THEN 'agreement_lapsed' ELSE 'renewal_reminder' END,
           v_id, x.person_id
      FROM core.renewal_notice_recipients(
             r.franchise_id,
             CASE WHEN v_due.milestone = 'lapsed' THEN 'hq' ELSE 'owners_and_hq' END,
             NULL) x
    ON CONFLICT DO NOTHING;
    GET DIAGNOSTICS v_count = ROW_COUNT;
    INSERT INTO audit.events (tenant_id, occurred_at, schema_version, category, action, outcome,
                              reason_code, actor_type, target_type, target_id, target_tenant_id)
    VALUES (r.franchise_id, pg_catalog.now(), 1, 'admin', 'franchise.renewal_reminder.sent',
            'success', v_due.milestone, 'system', 'franchise.renewal_reminder', v_id,
            r.franchise_id);
    tenant_id := r.franchise_id;
    reminder_id := v_id;
    milestone := v_due.milestone;
    notices := v_count;
    RETURN NEXT;
  END LOOP;
END
$fn$;
COMMENT ON FUNCTION franchise.run_renewal_reminders(date) IS
  'Sends each due renewal reminder once per version and milestone, with its notices and audit (FMS-10, task 50).';

-- Escalates every overdue remediation item of an open case to HQ once: the
-- HQ renewal managers and the item's owner (where still current staff) get
-- one notice each, and an audit event goes on the franchise's stream.
CREATE FUNCTION franchise.escalate_overdue_remediation(p_today date)
  RETURNS TABLE (tenant_id uuid, item_id uuid, notices integer)
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  r record;
  v_count integer;
BEGIN
  IF p_today IS NULL THEN
    RAISE EXCEPTION 'franchise.reminder_day_missing: the day is required' USING ERRCODE = '22023';
  END IF;
  FOR r IN
    SELECT i.tenant_id AS franchise_id, i.id AS item, i.owner_person_id
      FROM franchise.remediation_items i
      JOIN franchise.renewal_cases c ON c.tenant_id = i.tenant_id AND c.id = i.case_id
     WHERE c.status = 'open' AND i.status <> 'closed' AND i.escalated_at IS NULL
       AND i.due_on < p_today
     ORDER BY i.tenant_id, i.due_on, i.id
     FOR UPDATE OF i SKIP LOCKED
  LOOP
    UPDATE franchise.remediation_items i SET escalated_at = pg_catalog.now()
     WHERE i.tenant_id = r.franchise_id AND i.id = r.item AND i.escalated_at IS NULL;
    INSERT INTO franchise.renewal_notices (tenant_id, franchise_tenant_id, kind, subject_id,
                                           person_id)
    SELECT DISTINCT x.notice_tenant_id, r.franchise_id, 'remediation_overdue', r.item, x.person_id
      FROM (SELECT h.person_id, h.notice_tenant_id
              FROM core.renewal_notice_recipients(r.franchise_id, 'hq', NULL) h
            UNION
            SELECT o.person_id, o.notice_tenant_id
              FROM core.renewal_notice_recipients(r.franchise_id, 'person', r.owner_person_id) o) x
    ON CONFLICT DO NOTHING;
    GET DIAGNOSTICS v_count = ROW_COUNT;
    INSERT INTO audit.events (tenant_id, occurred_at, schema_version, category, action, outcome,
                              reason_code, actor_type, target_type, target_id, target_tenant_id)
    VALUES (r.franchise_id, pg_catalog.now(), 1, 'admin', 'franchise.remediation_item.escalated',
            'success', 'overdue', 'system', 'franchise.remediation_item', r.item, r.franchise_id);
    tenant_id := r.franchise_id;
    item_id := r.item;
    notices := v_count;
    RETURN NEXT;
  END LOOP;
END
$fn$;
COMMENT ON FUNCTION franchise.escalate_overdue_remediation(date) IS
  'Escalates each overdue remediation item of an open case to HQ once, with its notices and audit (FMS-10, task 50).';

-- Live franchises whose agreement lapsed (the `lapsed` reminder fell due)
-- at least `p_after_days` days before `p_today` and whose expiry nobody
-- has recorded yet, for the worker's daily operational alert (ids only).
CREATE FUNCTION franchise.unrecorded_expiries(p_today date, p_after_days integer)
  RETURNS TABLE (tenant_id uuid, lapsed_on date)
  LANGUAGE plpgsql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF p_today IS NULL OR p_after_days IS NULL OR p_after_days < 0 THEN
    RAISE EXCEPTION 'franchise.reminder_day_missing: the day and a period are required'
      USING ERRCODE = '22023';
  END IF;
  RETURN QUERY
    SELECT m.tenant_id, pg_catalog.max(m.due_on)
      FROM franchise.renewal_reminders m
     WHERE m.milestone = 'lapsed'
       AND COALESCE(core.franchise_lifecycle_status(m.tenant_id), '') IN ('active', 'suspended')
       AND COALESCE((SELECT c.expired
                       FROM franchise.current_agreement_version(m.tenant_id) c), false)
     GROUP BY m.tenant_id
    HAVING pg_catalog.max(m.due_on) <= p_today - p_after_days;
END
$fn$;
COMMENT ON FUNCTION franchise.unrecorded_expiries(date, integer) IS
  'Live franchises whose agreement lapsed some days ago without a recorded expiry (task 50).';

-- The notices still to publish, oldest first (the worker's work list).
CREATE FUNCTION franchise.pending_renewal_notices(p_limit integer)
  RETURNS TABLE (notice_id uuid, tenant_id uuid, kind text)
  LANGUAGE plpgsql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 500 THEN
    RAISE EXCEPTION 'franchise.notice_limit: the batch size is 1 to 500'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  RETURN QUERY
    SELECT n.id, n.tenant_id, n.kind FROM franchise.renewal_notices n
     WHERE n.published_at IS NULL
     ORDER BY n.created_at, n.id
     LIMIT p_limit;
END
$fn$;
COMMENT ON FUNCTION franchise.pending_renewal_notices(integer) IS
  'Renewal notices not yet published to the core outbox, oldest first (task 50).';

-- Marks one notice published, after its outbox event committed (a crash in
-- between publishes it again; the delivery key sends it once).
CREATE FUNCTION franchise.mark_renewal_notice_published(p_notice_id uuid)
  RETURNS void
  LANGUAGE sql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
  UPDATE franchise.renewal_notices n SET published_at = pg_catalog.now()
   WHERE n.id = p_notice_id AND n.published_at IS NULL
$fn$;
COMMENT ON FUNCTION franchise.mark_renewal_notice_published(uuid) IS
  'Marks a renewal notice published to the core outbox (task 50).';

-- One notice as the notification trigger re-reads it (ids and counts
-- only), in a transaction whose scope holds the notice's tenant (the
-- event's): the agreement version a reminder or lapse is about and the
-- days left before expiry on the day it was due, or the overdue item.
CREATE FUNCTION franchise.renewal_notice(p_notice_id uuid)
  RETURNS TABLE (notice_id uuid, tenant_id uuid, kind text, person_id uuid, subject_ref uuid,
                 days_left integer)
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
  SELECT n.id, n.tenant_id, n.kind, n.person_id,
         COALESCE(m.agreement_version_id, n.subject_id),
         CASE WHEN n.kind = 'renewal_reminder' THEN GREATEST(v.expires_on - m.due_on, 0) END
    FROM franchise.renewal_notices n
    LEFT JOIN franchise.renewal_reminders m
      ON n.kind IN ('renewal_reminder', 'agreement_lapsed')
     AND m.tenant_id = n.franchise_tenant_id AND m.id = n.subject_id
    LEFT JOIN franchise.agreement_versions v
      ON v.tenant_id = m.tenant_id AND v.id = m.agreement_version_id
   WHERE n.id = p_notice_id
     AND n.tenant_id = ANY (app.tenant_ids())
$fn$;
COMMENT ON FUNCTION franchise.renewal_notice(uuid) IS
  'One renewal notice for its notification job, on the notice''s tenant (task 50).';

-- Whether the franchise's agreement has lapsed: its current signed version
-- (franchise.current_agreement_version(), the gate's definition) has
-- expired. The expiry trigger (20261228900300) and the API ask it before a
-- franchise moves to `expired`.
CREATE FUNCTION franchise.agreement_lapsed(p_tenant_id uuid) RETURNS boolean
  LANGUAGE plpgsql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  -- Only a franchise in the caller's scope (TEN-01): the API and the
  -- lifecycle functions run in the HQ caller's scope, which holds it.
  IF p_tenant_id IS NULL OR NOT (p_tenant_id = ANY (app.tenant_ids())) THEN
    RETURN false;
  END IF;
  RETURN COALESCE((SELECT c.expired FROM franchise.current_agreement_version(p_tenant_id) c),
                  false);
END
$fn$;
COMMENT ON FUNCTION franchise.agreement_lapsed(uuid) IS
  'The current signed agreement version of a franchise in the caller''s scope has expired (FMS-08, FMS-10, task 50).';

-- ---------------------------------------------------------------------------
-- Triggers (BEFORE triggers run in name order)
-- ---------------------------------------------------------------------------

CREATE TRIGGER check_renewal_case BEFORE INSERT OR UPDATE ON franchise.renewal_cases
  FOR EACH ROW EXECUTE FUNCTION franchise.check_renewal_case();
CREATE TRIGGER keep_tenant_key BEFORE UPDATE ON franchise.renewal_cases
  FOR EACH ROW EXECUTE FUNCTION app.refuse_tenant_key_change();
CREATE TRIGGER record_case_created AFTER INSERT ON franchise.renewal_cases
  FOR EACH ROW EXECUTE FUNCTION franchise.record_renewal_status();
CREATE TRIGGER record_case_status AFTER UPDATE OF status ON franchise.renewal_cases
  FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status)
  EXECUTE FUNCTION franchise.record_renewal_status();

CREATE TRIGGER check_remediation_item BEFORE INSERT OR UPDATE ON franchise.remediation_items
  FOR EACH ROW EXECUTE FUNCTION franchise.check_remediation_item();
CREATE TRIGGER keep_tenant_key BEFORE UPDATE ON franchise.remediation_items
  FOR EACH ROW EXECUTE FUNCTION app.refuse_tenant_key_change();
CREATE TRIGGER record_item_created AFTER INSERT ON franchise.remediation_items
  FOR EACH ROW EXECUTE FUNCTION franchise.record_renewal_status();
CREATE TRIGGER record_item_status AFTER UPDATE OF status ON franchise.remediation_items
  FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status)
  EXECUTE FUNCTION franchise.record_renewal_status();

CREATE TRIGGER check_remediation_evidence BEFORE INSERT ON franchise.remediation_evidence
  FOR EACH ROW EXECUTE FUNCTION franchise.check_remediation_evidence();
CREATE TRIGGER append_only_row BEFORE UPDATE OR DELETE ON franchise.remediation_evidence
  FOR EACH ROW EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER append_only_truncate BEFORE TRUNCATE ON franchise.remediation_evidence
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();

CREATE TRIGGER append_only_row BEFORE UPDATE OR DELETE ON franchise.renewal_reminders
  FOR EACH ROW EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER append_only_truncate BEFORE TRUNCATE ON franchise.renewal_reminders
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();

CREATE TRIGGER keep_tenant_key BEFORE UPDATE ON franchise.renewal_notices
  FOR EACH ROW EXECUTE FUNCTION app.refuse_tenant_key_change();

-- After check_agreement_version_change (name order): the version is a
-- valid signing by then.
CREATE TRIGGER check_renewal_signing BEFORE UPDATE ON franchise.agreement_versions
  FOR EACH ROW EXECUTE FUNCTION franchise.check_renewal_signing();
CREATE TRIGGER reopen_withdrawn_renewal AFTER UPDATE OF status ON franchise.agreement_versions
  FOR EACH ROW WHEN (OLD.status = 'draft' AND NEW.status = 'withdrawn')
  EXECUTE FUNCTION franchise.reopen_withdrawn_renewal();

-- ---------------------------------------------------------------------------
-- Row-level security
-- ---------------------------------------------------------------------------

ALTER TABLE franchise.renewal_cases ENABLE ROW LEVEL SECURITY;
ALTER TABLE franchise.renewal_cases FORCE ROW LEVEL SECURITY;
ALTER TABLE franchise.remediation_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE franchise.remediation_items FORCE ROW LEVEL SECURITY;
ALTER TABLE franchise.remediation_evidence ENABLE ROW LEVEL SECURITY;
ALTER TABLE franchise.remediation_evidence FORCE ROW LEVEL SECURITY;
ALTER TABLE franchise.renewal_reminders ENABLE ROW LEVEL SECURITY;
ALTER TABLE franchise.renewal_reminders FORCE ROW LEVEL SECURITY;
ALTER TABLE franchise.renewal_notices ENABLE ROW LEVEL SECURITY;
ALTER TABLE franchise.renewal_notices FORCE ROW LEVEL SECURITY;

-- HQ reads and writes in its own scope (it holds HQ and, by inheritance,
-- the franchise); franchise staff read none of it (no route serves them
-- yet; the remediation text is HQ's working record).
CREATE POLICY hq_select ON franchise.renewal_cases FOR SELECT TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
         AND app.hq_tenant_id() = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY hq_insert ON franchise.renewal_cases FOR INSERT TO app_api
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
              AND app.hq_tenant_id() = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY hq_update ON franchise.renewal_cases FOR UPDATE TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
         AND app.hq_tenant_id() = ANY ((SELECT app.tenant_ids())::uuid[]))
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY renewal_select ON franchise.renewal_cases FOR SELECT TO fn_franchise_renewal
  USING (true);
CREATE POLICY renewal_insert ON franchise.renewal_cases FOR INSERT TO fn_franchise_renewal
  WITH CHECK (status = 'open' AND opened_by IS NULL);

CREATE POLICY hq_select ON franchise.remediation_items FOR SELECT TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
         AND app.hq_tenant_id() = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY hq_insert ON franchise.remediation_items FOR INSERT TO app_api
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
              AND app.hq_tenant_id() = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY hq_update ON franchise.remediation_items FOR UPDATE TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
         AND app.hq_tenant_id() = ANY ((SELECT app.tenant_ids())::uuid[]))
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY renewal_select ON franchise.remediation_items FOR SELECT TO fn_franchise_renewal
  USING (true);
CREATE POLICY renewal_update ON franchise.remediation_items FOR UPDATE TO fn_franchise_renewal
  USING (escalated_at IS NULL) WITH CHECK (escalated_at IS NOT NULL);

CREATE POLICY hq_select ON franchise.remediation_evidence FOR SELECT TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
         AND app.hq_tenant_id() = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY hq_insert ON franchise.remediation_evidence FOR INSERT TO app_api
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
              AND app.hq_tenant_id() = ANY ((SELECT app.tenant_ids())::uuid[]));

CREATE POLICY hq_select ON franchise.renewal_reminders FOR SELECT TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
         AND app.hq_tenant_id() = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY renewal_select ON franchise.renewal_reminders FOR SELECT TO fn_franchise_renewal
  USING (true);
CREATE POLICY renewal_insert ON franchise.renewal_reminders FOR INSERT TO fn_franchise_renewal
  WITH CHECK (true);

-- Notices: only the owner reads and writes them (the worker and the
-- notification trigger go through its definers).
CREATE POLICY renewal_select ON franchise.renewal_notices FOR SELECT TO fn_franchise_renewal
  USING (true);
CREATE POLICY renewal_insert ON franchise.renewal_notices FOR INSERT TO fn_franchise_renewal
  WITH CHECK (published_at IS NULL);
CREATE POLICY renewal_update ON franchise.renewal_notices FOR UPDATE TO fn_franchise_renewal
  USING (published_at IS NULL) WITH CHECK (published_at IS NOT NULL);

-- The reminder job and the lapse read see every franchise's agreements.
CREATE POLICY renewal_select ON franchise.agreements FOR SELECT TO fn_franchise_renewal
  USING (true);
CREATE POLICY renewal_select ON franchise.agreement_versions FOR SELECT TO fn_franchise_renewal
  USING (true);

-- The timeline rows of the definer trigger (D8): the caller, or the system
-- for a case the job opened.
CREATE POLICY status_history_insert_renewal ON franchise.status_history FOR INSERT
  TO fn_franchise_history
  WITH CHECK (entity_type IN ('franchise.renewal_case', 'franchise.remediation_item')
              AND ((actor_type = 'person' AND actor_id = (SELECT app.person_id()))
                   OR (actor_type = 'system' AND actor_id IS NULL
                       AND (SELECT app.person_id()) IS NULL
                       AND entity_type = 'franchise.renewal_case')));

-- The reminder and escalation audit events, on the franchise's own stream
-- (D12).
CREATE POLICY events_insert_renewal ON audit.events FOR INSERT
  TO fn_franchise_renewal
  WITH CHECK (action IN ('franchise.renewal_reminder.sent', 'franchise.renewal_case.opened',
                         'franchise.remediation_item.escalated')
              AND category = 'admin' AND actor_type = 'system' AND target_tenant_id = tenant_id);

-- ---------------------------------------------------------------------------
-- Grants (they must match apps/api/src/platform/db/checks/rls-manifest.ts)
-- ---------------------------------------------------------------------------

GRANT SELECT ON franchise.renewal_cases, franchise.remediation_items,
  franchise.remediation_evidence, franchise.renewal_reminders TO app_api;
GRANT INSERT (tenant_id, agreement_version_id, opened_by) ON franchise.renewal_cases TO app_api;
GRANT UPDATE (status, decided_by, decided_at, decision_reason_code, funding_check_id,
              renewal_version_id, row_version, updated_at)
  ON franchise.renewal_cases TO app_api;
GRANT INSERT (tenant_id, case_id, category, description, owner_person_id, due_on, created_by)
  ON franchise.remediation_items TO app_api;
GRANT UPDATE (status, closed_by, closed_at, close_evidence_id, row_version, updated_at)
  ON franchise.remediation_items TO app_api;
GRANT INSERT (tenant_id, item_id, file_id, submitted_by) ON franchise.remediation_evidence TO app_api;

GRANT USAGE ON SCHEMA franchise, app, audit TO fn_franchise_renewal;
GRANT EXECUTE ON FUNCTION app.tenant_ids(), app.person_id(), app.hq_tenant_id(), app.uuidv7()
  TO fn_franchise_renewal;
GRANT SELECT ON franchise.agreements, franchise.agreement_versions, franchise.renewal_cases,
  franchise.remediation_items, franchise.renewal_reminders, franchise.renewal_notices
  TO fn_franchise_renewal;
GRANT INSERT (tenant_id, agreement_version_id) ON franchise.renewal_cases TO fn_franchise_renewal;
GRANT UPDATE (escalated_at) ON franchise.remediation_items TO fn_franchise_renewal;
GRANT INSERT (tenant_id, agreement_version_id, milestone, due_on)
  ON franchise.renewal_reminders TO fn_franchise_renewal;
GRANT INSERT (tenant_id, franchise_tenant_id, kind, subject_id, person_id),
  UPDATE (published_at)
  ON franchise.renewal_notices TO fn_franchise_renewal;
-- The audit writer columns every event writer has (AUDIT_EVENT_WRITER_COLUMNS).
GRANT INSERT (tenant_id, occurred_at, schema_version, category, action, outcome, reason_code,
              severity, actor_type, actor_id, actor_session_id, auth_method, mfa_level,
              role_grant_id, on_behalf_of_actor_id, agent_config_version_id, agent_run_id,
              target_type, target_id, target_tenant_id, acting_scope_tenant_id, request_id,
              correlation_id, route, context_key_id, src_ip_enc, user_agent_enc,
              subject_person_id, details_dek_id, details)
  ON audit.events TO fn_franchise_renewal;

REVOKE ALL ON FUNCTION
  franchise.renewal_writer(oid, uuid),
  franchise.renewal_tenant_status(uuid),
  franchise.check_renewal_case(),
  franchise.lock_open_renewal_case(uuid, uuid),
  franchise.check_remediation_item(),
  franchise.check_remediation_evidence(),
  franchise.check_renewal_signing(),
  franchise.reopen_withdrawn_renewal(),
  franchise.record_renewal_status(),
  franchise.renewal_milestone_due(date, date, date),
  franchise.run_renewal_reminders(date),
  franchise.escalate_overdue_remediation(date),
  franchise.pending_renewal_notices(integer),
  franchise.mark_renewal_notice_published(uuid),
  franchise.renewal_notice(uuid),
  franchise.agreement_lapsed(uuid),
  franchise.unrecorded_expiries(date, integer)
  FROM PUBLIC;
-- The triggers' helpers run as the writing role.
GRANT EXECUTE ON FUNCTION franchise.renewal_writer(oid, uuid),
  franchise.renewal_tenant_status(uuid),
  franchise.lock_open_renewal_case(uuid, uuid)
  TO app_api;
-- The definers' helpers run as their owner.
GRANT EXECUTE ON FUNCTION franchise.renewal_milestone_due(date, date, date),
  franchise.current_agreement_version(uuid)
  TO fn_franchise_renewal;
GRANT EXECUTE ON FUNCTION franchise.run_renewal_reminders(date),
  franchise.escalate_overdue_remediation(date),
  franchise.unrecorded_expiries(date, integer),
  franchise.pending_renewal_notices(integer),
  franchise.mark_renewal_notice_published(uuid),
  franchise.renewal_notice(uuid)
  TO app_worker;
-- The lapse read: the API before an expiry and the core expiry trigger
-- (it runs as the lifecycle functions' owner, fn_core_tenancy).
GRANT EXECUTE ON FUNCTION franchise.agreement_lapsed(uuid) TO app_api, fn_core_tenancy;

-- The definers now belong to their NOLOGIN owners; their triggers exist.
-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over.
GRANT CREATE ON SCHEMA franchise TO fn_franchise_renewal, fn_franchise_history;
ALTER FUNCTION franchise.record_renewal_status() OWNER TO fn_franchise_history;
ALTER FUNCTION franchise.run_renewal_reminders(date) OWNER TO fn_franchise_renewal;
ALTER FUNCTION franchise.escalate_overdue_remediation(date) OWNER TO fn_franchise_renewal;
ALTER FUNCTION franchise.pending_renewal_notices(integer) OWNER TO fn_franchise_renewal;
ALTER FUNCTION franchise.mark_renewal_notice_published(uuid) OWNER TO fn_franchise_renewal;
ALTER FUNCTION franchise.renewal_notice(uuid) OWNER TO fn_franchise_renewal;
ALTER FUNCTION franchise.agreement_lapsed(uuid) OWNER TO fn_franchise_renewal;
ALTER FUNCTION franchise.unrecorded_expiries(date, integer) OWNER TO fn_franchise_renewal;
REVOKE CREATE ON SCHEMA franchise FROM fn_franchise_renewal, fn_franchise_history;
