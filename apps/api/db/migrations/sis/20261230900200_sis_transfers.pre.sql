-- Student transfers between franchises (Milestone 1 task 30; SRS OPS-06
-- "support approved transfer across franchises, with effective dates ...;
-- transfer preserves completed courses, attempts and grades without
-- duplicate enrollment", FMS-08, REG-06; owner decision 2026-12-19; Q-20;
-- milestone Decisions 18; data model 2.7; database design D2 kind S, D4, D8;
-- decision log 2026-12-24, task 30).
--
-- A transfer moves the franchise that serves one program enrollment: the HQ
-- registrar requests it, the receiving franchise accepts or declines it,
-- the sending franchise may only comment within the time limit (a
-- versioned setting; it can never refuse), and HQ (a second registrar,
-- never the requester) gives the final approval, effective now or on a
-- later day HQ chooses (OPS-06 "with effective dates"); on that day the
-- transfer completes: a `successor` link to the receiving franchise
-- opens and the sending franchise's links close (fn_sis_links), so the
-- student keeps access throughout and the old franchise loses it. No
-- academic row changes: the program enrollment, its version, cohort,
-- `enrolled_via_tenant_id` and every course enrollment's
-- `delivering_tenant_id` stay as history (D4); course enrollments added
-- after the transfer are delivered by the receiving franchise. A transfer
-- moves no money: HQ collects (Q-8) and `settlement_ref` stays empty until
-- the Phase 2 settlements (Decisions 18).
--
-- - sis.transfer_settings (kind G): the comment limit in working days,
--   versioned by effective date; a new value is a new row (reviewed
--   migration); never changed or deleted.
-- - sis.transfers (kind S): the transfer and its decisions; one live
--   transfer per program enrollment.
-- - sis.transfer_events (kind S, append-only): its timeline (D8), codes
--   and ids only.
-- - sis.transfer_notices (kind T): the student's notice of a completed
--   transfer, published by the worker as a core outbox event on the
--   receiving franchise (D9) for the notification triggers.
--
-- Squawk: working days and row versions are small bounded integers, not
-- keys.
-- squawk-ignore-file prefer-bigint-over-int
--
-- migration-safety: allow GRANT, AUDIT_SCHEMA -- reason: nothing here names the audit schema (the text gate reads the guard triggers' BEFORE UPDATE OR DELETE and TRUNCATE clauses as unqualified DML in a file whose functions set search_path; every table is schema-qualified); exact grants of the RLS manifest entries (the student and HQ read; the NOLOGIN fn_sis_transfers writes through its definers; fn_sis_links reads a completed transfer to move its links)

-- ---------------------------------------------------------------------------
-- transfer_settings (kind G)
-- ---------------------------------------------------------------------------

CREATE TABLE sis.transfer_settings (
  id uuid PRIMARY KEY DEFAULT app.uuidv7(),
  -- Working days (Monday to Friday) the sending franchise has to comment.
  comment_working_days integer NOT NULL CONSTRAINT transfer_settings_days_range
    CHECK (comment_working_days BETWEEN 1 AND 60),
  effective_from timestamptz NOT NULL CONSTRAINT transfer_settings_effective_range CHECK (
    pg_catalog.isfinite(effective_from)
    AND effective_from BETWEEN '2000-01-01T00:00:00Z' AND '2200-01-01T00:00:00Z'),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  CONSTRAINT transfer_settings_effective_unique UNIQUE (effective_from)
);
COMMENT ON TABLE sis.transfer_settings IS
  'Versioned transfer settings: the sending franchise''s comment limit in working days (Q-20; task 30).';
COMMENT ON COLUMN sis.transfer_settings.id IS 'class=internal';
COMMENT ON COLUMN sis.transfer_settings.comment_working_days IS 'class=internal';
COMMENT ON COLUMN sis.transfer_settings.effective_from IS 'class=internal';
COMMENT ON COLUMN sis.transfer_settings.created_at IS 'class=internal';
-- Q-20's recommendation, accepted for task 30 (decision log 2026-12-24).
INSERT INTO sis.transfer_settings (comment_working_days, effective_from)
VALUES (10, '2026-01-01T00:00:00Z');
CREATE TRIGGER append_only_row BEFORE UPDATE OR DELETE ON sis.transfer_settings
  FOR EACH ROW EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER append_only_truncate BEFORE TRUNCATE ON sis.transfer_settings
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();

-- ---------------------------------------------------------------------------
-- transfers (kind S)
-- ---------------------------------------------------------------------------

CREATE TABLE sis.transfers (
  id uuid NOT NULL DEFAULT app.uuidv7(),
  student_id uuid NOT NULL,
  program_enrollment_id uuid NOT NULL,
  -- The tenant that served the program enrollment when it was requested,
  -- and the one that will (core.tenants, loose).
  from_tenant_id uuid NOT NULL,
  to_tenant_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'requested' CONSTRAINT transfers_status_known
    CHECK (status IN ('requested', 'accepted', 'declined', 'approved', 'completed', 'rejected')),
  requested_by uuid NOT NULL,
  requested_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  -- The end of the sending franchise's comment window (the setting in
  -- force at the request).
  comment_deadline timestamptz NOT NULL,
  -- The sending franchise's comment: a code, never free text (it sits next
  -- to a student id).
  sender_comment_code text CONSTRAINT transfers_comment_known CHECK (sender_comment_code IN (
    'no_objection', 'outstanding_coursework', 'outstanding_balance', 'support_needs_handover',
    'other_matter')),
  sender_commented_by uuid,
  sender_commented_at timestamptz,
  accepted_by uuid,
  accepted_at timestamptz,
  -- The receiving franchise's program authorization, from the enrollment
  -- gate at the approval (task 16, HEF-01).
  receiving_authorization_id uuid,
  approved_by uuid,
  approved_at timestamptz,
  -- When the transfer takes effect (OPS-06 "with effective dates"): the
  -- approval, or a later day HQ chose; the worker completes it then.
  effective_at timestamptz,
  -- When the links moved.
  completed_at timestamptz,
  -- When the worker last found an approved transfer unable to complete
  -- (it tries again a day later, so a stuck one never floods the audit).
  completion_checked_at timestamptz,
  -- A decline (the receiving franchise) or a rejection (HQ).
  decided_by uuid,
  decided_at timestamptz,
  decision_reason_code text CONSTRAINT transfers_decision_reason_format
    CHECK (decision_reason_code ~ '^[a-z][a-z0-9_]{0,63}$'),
  -- Settled with the Phase 2 settlements (Decisions 18); empty until then.
  settlement_ref text CONSTRAINT transfers_settlement_empty CHECK (settlement_ref IS NULL),
  row_version integer NOT NULL DEFAULT 1
    CONSTRAINT transfers_row_version_positive CHECK (row_version > 0),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (id),
  CONSTRAINT transfers_student_id_unique UNIQUE (student_id, id),
  CONSTRAINT transfers_program_enrollment_fk FOREIGN KEY (student_id, program_enrollment_id)
    REFERENCES sis.program_enrollments (student_id, id),
  CONSTRAINT transfers_other_tenant CHECK (from_tenant_id <> to_tenant_id),
  CONSTRAINT transfers_comment_triple CHECK (
    (sender_comment_code IS NULL) = (sender_commented_by IS NULL)
    AND (sender_comment_code IS NULL) = (sender_commented_at IS NULL)),
  CONSTRAINT transfers_accepted_pair CHECK (
    (accepted_by IS NULL) = (accepted_at IS NULL)
    AND (status NOT IN ('accepted', 'approved', 'completed') OR accepted_at IS NOT NULL)),
  CONSTRAINT transfers_approved_set CHECK (
    (approved_by IS NULL) = (approved_at IS NULL)
    AND (approved_by IS NULL) = (effective_at IS NULL)
    AND (approved_by IS NULL) = (receiving_authorization_id IS NULL)
    AND (status NOT IN ('approved', 'completed') OR approved_by IS NOT NULL)
    AND (effective_at IS NULL OR effective_at >= approved_at)),
  CONSTRAINT transfers_completed_set CHECK ((status = 'completed') = (completed_at IS NOT NULL)),
  CONSTRAINT transfers_decision_set CHECK (
    (status IN ('declined', 'rejected'))
    = (decided_by IS NOT NULL AND decided_at IS NOT NULL AND decision_reason_code IS NOT NULL)),
  -- HQ's final approval is a second person (four eyes), and no person
  -- takes two parties' steps (separation of duties, security review): the
  -- requester never accepts, the acceptor or the commenter never approves.
  CONSTRAINT transfers_approver_not_requester CHECK (approved_by IS DISTINCT FROM requested_by),
  CONSTRAINT transfers_acceptor_not_requester CHECK (accepted_by IS DISTINCT FROM requested_by),
  CONSTRAINT transfers_approver_not_acceptor
    CHECK (approved_by IS NULL OR approved_by IS DISTINCT FROM accepted_by),
  CONSTRAINT transfers_approver_not_commenter
    CHECK (approved_by IS NULL OR approved_by IS DISTINCT FROM sender_commented_by),
  CONSTRAINT transfers_commenter_not_party CHECK (
    sender_commented_by IS NULL
    OR (sender_commented_by IS DISTINCT FROM requested_by
        AND sender_commented_by IS DISTINCT FROM accepted_by))
);
COMMENT ON TABLE sis.transfers IS
  'Student transfers between franchises: links move, no academic row changes, no money moves (OPS-06, Decisions 18; task 30).';
COMMENT ON COLUMN sis.transfers.id IS 'class=internal';
COMMENT ON COLUMN sis.transfers.student_id IS 'class=internal';
COMMENT ON COLUMN sis.transfers.program_enrollment_id IS 'class=internal';
COMMENT ON COLUMN sis.transfers.from_tenant_id IS 'class=internal';
COMMENT ON COLUMN sis.transfers.to_tenant_id IS 'class=internal';
COMMENT ON COLUMN sis.transfers.status IS 'class=internal';
COMMENT ON COLUMN sis.transfers.requested_by IS 'class=internal';
COMMENT ON COLUMN sis.transfers.requested_at IS 'class=internal';
COMMENT ON COLUMN sis.transfers.comment_deadline IS 'class=internal';
COMMENT ON COLUMN sis.transfers.sender_comment_code IS 'class=internal';
COMMENT ON COLUMN sis.transfers.sender_commented_by IS 'class=internal';
COMMENT ON COLUMN sis.transfers.sender_commented_at IS 'class=internal';
COMMENT ON COLUMN sis.transfers.accepted_by IS 'class=internal';
COMMENT ON COLUMN sis.transfers.accepted_at IS 'class=internal';
COMMENT ON COLUMN sis.transfers.receiving_authorization_id IS 'class=internal';
COMMENT ON COLUMN sis.transfers.approved_by IS 'class=internal';
COMMENT ON COLUMN sis.transfers.approved_at IS 'class=internal';
COMMENT ON COLUMN sis.transfers.effective_at IS 'class=internal';
COMMENT ON COLUMN sis.transfers.completed_at IS 'class=internal';
COMMENT ON COLUMN sis.transfers.completion_checked_at IS 'class=internal';
COMMENT ON COLUMN sis.transfers.decided_by IS 'class=internal';
COMMENT ON COLUMN sis.transfers.decided_at IS 'class=internal';
COMMENT ON COLUMN sis.transfers.decision_reason_code IS 'class=internal';
COMMENT ON COLUMN sis.transfers.settlement_ref IS 'class=internal';
COMMENT ON COLUMN sis.transfers.row_version IS 'class=internal';
COMMENT ON COLUMN sis.transfers.created_at IS 'class=internal';
COMMENT ON COLUMN sis.transfers.updated_at IS 'class=internal';
-- One live transfer per program enrollment.
CREATE UNIQUE INDEX transfers_one_live ON sis.transfers (program_enrollment_id)
  WHERE status IN ('requested', 'accepted', 'approved');
-- The franchise queues (incoming, outgoing) and the serving tenant read.
CREATE INDEX transfers_to_tenant_idx ON sis.transfers (to_tenant_id, status);
CREATE INDEX transfers_from_tenant_idx ON sis.transfers (from_tenant_id, status);
CREATE INDEX transfers_completed_idx ON sis.transfers (program_enrollment_id, completed_at)
  WHERE status = 'completed';
-- The worker's due approvals.
CREATE INDEX transfers_due_idx ON sis.transfers (effective_at) WHERE status = 'approved';

-- A transfer keeps its keys, student, enrollment and tenants; it only moves
-- forward (requested -> accepted -> approved -> completed, or accepted ->
-- completed at once; requested -> declined; requested, accepted or
-- approved -> rejected; a comment before the approval) and is never
-- deleted.
CREATE FUNCTION sis.guard_transfer_change() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF TG_OP <> 'UPDATE' THEN
    RAISE EXCEPTION 'sis.transfer_immutable: a transfer is never deleted'
      USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.student_id IS DISTINCT FROM OLD.student_id
     OR NEW.program_enrollment_id IS DISTINCT FROM OLD.program_enrollment_id
     OR NEW.from_tenant_id IS DISTINCT FROM OLD.from_tenant_id
     OR NEW.to_tenant_id IS DISTINCT FROM OLD.to_tenant_id
     OR NEW.requested_by IS DISTINCT FROM OLD.requested_by
     OR NEW.requested_at IS DISTINCT FROM OLD.requested_at
     OR NEW.comment_deadline IS DISTINCT FROM OLD.comment_deadline
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR (OLD.sender_comment_code IS NOT NULL
         AND (NEW.sender_comment_code, NEW.sender_commented_by, NEW.sender_commented_at)
             IS DISTINCT FROM (OLD.sender_comment_code, OLD.sender_commented_by,
                               OLD.sender_commented_at))
     OR (OLD.accepted_at IS NOT NULL
         AND (NEW.accepted_by, NEW.accepted_at) IS DISTINCT FROM (OLD.accepted_by, OLD.accepted_at))
     OR (OLD.approved_at IS NOT NULL
         AND (NEW.approved_by, NEW.approved_at, NEW.effective_at, NEW.receiving_authorization_id)
             IS DISTINCT FROM (OLD.approved_by, OLD.approved_at, OLD.effective_at,
                               OLD.receiving_authorization_id))
  THEN
    RAISE EXCEPTION 'sis.transfer_immutable: a transfer''s parties and earlier steps never change'
      USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD.status IN ('declined', 'completed', 'rejected')
     OR NOT ((OLD.status = NEW.status)
             OR (OLD.status = 'requested' AND NEW.status IN ('accepted', 'declined', 'rejected'))
             OR (OLD.status = 'accepted' AND NEW.status IN ('approved', 'completed', 'rejected'))
             OR (OLD.status = 'approved' AND NEW.status IN ('completed', 'rejected'))) THEN
    RAISE EXCEPTION 'sis.transfer_transition_invalid: a transfer moves forward only'
      USING ERRCODE = 'restrict_violation';
  END IF;
  NEW.row_version := OLD.row_version + 1;
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION sis.guard_transfer_change() IS
  'A transfer keeps its parties and earlier steps, moves forward only and is never deleted (task 30).';
REVOKE ALL ON FUNCTION sis.guard_transfer_change() FROM PUBLIC;
CREATE TRIGGER guard_change BEFORE UPDATE OR DELETE ON sis.transfers
  FOR EACH ROW EXECUTE FUNCTION sis.guard_transfer_change();
CREATE TRIGGER append_only_truncate BEFORE TRUNCATE ON sis.transfers
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();

-- ---------------------------------------------------------------------------
-- transfer_events (kind S, append-only)
-- ---------------------------------------------------------------------------

CREATE TABLE sis.transfer_events (
  id uuid NOT NULL DEFAULT app.uuidv7(),
  student_id uuid NOT NULL,
  transfer_id uuid NOT NULL,
  event text NOT NULL CONSTRAINT transfer_events_event_known CHECK (event IN (
    'requested', 'accepted', 'declined', 'commented', 'approved', 'completed', 'rejected')),
  reason_code text CONSTRAINT transfer_events_reason_format
    CHECK (reason_code ~ '^[a-z][a-z0-9_]{0,63}$'),
  -- Empty only for the worker's completion on the effective day.
  actor_id uuid,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  PRIMARY KEY (id),
  CONSTRAINT transfer_events_actor_set CHECK (actor_id IS NOT NULL OR event = 'completed'),
  CONSTRAINT transfer_events_student_id_unique UNIQUE (student_id, id),
  CONSTRAINT transfer_events_transfer_fk FOREIGN KEY (student_id, transfer_id)
    REFERENCES sis.transfers (student_id, id)
);
COMMENT ON TABLE sis.transfer_events IS
  'Append-only timeline of student transfers (D8; task 30): codes and ids only.';
COMMENT ON COLUMN sis.transfer_events.id IS 'class=internal';
COMMENT ON COLUMN sis.transfer_events.student_id IS 'class=internal';
COMMENT ON COLUMN sis.transfer_events.transfer_id IS 'class=internal';
COMMENT ON COLUMN sis.transfer_events.event IS 'class=internal';
COMMENT ON COLUMN sis.transfer_events.reason_code IS 'class=internal';
COMMENT ON COLUMN sis.transfer_events.actor_id IS 'class=internal';
COMMENT ON COLUMN sis.transfer_events.created_at IS 'class=internal';
CREATE TRIGGER append_only_row BEFORE UPDATE OR DELETE ON sis.transfer_events
  FOR EACH ROW EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER append_only_truncate BEFORE TRUNCATE ON sis.transfer_events
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();

-- ---------------------------------------------------------------------------
-- transfer_notices (kind T): the student's notice, published by the worker
-- ---------------------------------------------------------------------------

CREATE TABLE sis.transfer_notices (
  -- The receiving franchise, on whose stream the notice is published (the
  -- student's person link there lets the email job read the address).
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT app.uuidv7(),
  transfer_id uuid NOT NULL,
  student_id uuid NOT NULL,
  published_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (tenant_id, id),
  CONSTRAINT transfer_notices_once UNIQUE (tenant_id, transfer_id)
);
COMMENT ON TABLE sis.transfer_notices IS
  'One notice to the student per completed transfer, published by the worker (task 30); only fn_sis_transfers reads and writes it.';
COMMENT ON COLUMN sis.transfer_notices.tenant_id IS 'class=internal';
COMMENT ON COLUMN sis.transfer_notices.id IS 'class=internal';
COMMENT ON COLUMN sis.transfer_notices.transfer_id IS 'class=internal';
COMMENT ON COLUMN sis.transfer_notices.student_id IS 'class=internal';
COMMENT ON COLUMN sis.transfer_notices.published_at IS 'class=internal';
COMMENT ON COLUMN sis.transfer_notices.created_at IS 'class=internal';
CREATE INDEX transfer_notices_pending_idx ON sis.transfer_notices (tenant_id, created_at)
  WHERE published_at IS NULL;

-- ---------------------------------------------------------------------------
-- Row-level security
-- ---------------------------------------------------------------------------

ALTER TABLE sis.transfers ENABLE ROW LEVEL SECURITY;
ALTER TABLE sis.transfers FORCE ROW LEVEL SECURITY;
ALTER TABLE sis.transfer_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE sis.transfer_events FORCE ROW LEVEL SECURITY;
ALTER TABLE sis.transfer_notices ENABLE ROW LEVEL SECURITY;
ALTER TABLE sis.transfer_notices FORCE ROW LEVEL SECURITY;

-- HQ reads transfers directly; the student reads only through
-- sis.student_transfers() (never the staff ids on the row, security
-- review) and a franchise only through sis.tenant_transfers(), which never
-- names the other franchise (a franchise never learns where a student
-- studied or goes, task 25).
CREATE POLICY hq_select ON sis.transfers FOR SELECT TO app_api_hq
  USING ((SELECT app.scope_all()));
CREATE POLICY hq_select ON sis.transfer_events FOR SELECT TO app_api_hq
  USING ((SELECT app.scope_all()));

-- The definers' owners.
CREATE POLICY transfers_select ON sis.transfers FOR SELECT TO fn_sis_transfers USING (true);
CREATE POLICY transfers_insert ON sis.transfers FOR INSERT TO fn_sis_transfers
  WITH CHECK (status = 'requested' AND requested_by = (SELECT app.person_id())
              AND student_id <> (SELECT app.person_id()));
CREATE POLICY transfers_update ON sis.transfers FOR UPDATE TO fn_sis_transfers
  USING (status IN ('requested', 'accepted', 'approved'))
  WITH CHECK (student_id IS DISTINCT FROM (SELECT app.person_id()));
CREATE POLICY links_select ON sis.transfers FOR SELECT TO fn_sis_links
  USING (status = 'completed');
CREATE POLICY transfers_select ON sis.transfer_events FOR SELECT TO fn_sis_transfers USING (true);
CREATE POLICY transfers_insert ON sis.transfer_events FOR INSERT TO fn_sis_transfers
  WITH CHECK (actor_id IS NOT DISTINCT FROM (SELECT app.person_id()));
CREATE POLICY transfers_select ON sis.transfer_notices FOR SELECT TO fn_sis_transfers
  USING (true);
CREATE POLICY transfers_insert ON sis.transfer_notices FOR INSERT TO fn_sis_transfers
  WITH CHECK (published_at IS NULL);
CREATE POLICY transfers_update ON sis.transfer_notices FOR UPDATE TO fn_sis_transfers
  USING (published_at IS NULL) WITH CHECK (published_at IS NOT NULL);

-- ---------------------------------------------------------------------------
-- Grants (they must match apps/api/src/platform/db/checks/rls-manifest.ts)
-- ---------------------------------------------------------------------------

GRANT SELECT ON sis.transfer_settings TO app_api, app_api_hq, fn_sis_transfers;
GRANT SELECT ON sis.transfers, sis.transfer_events TO app_api_hq;
GRANT USAGE ON SCHEMA sis TO fn_sis_transfers;
GRANT SELECT, INSERT ON sis.transfers TO fn_sis_transfers;
GRANT UPDATE (status, sender_comment_code, sender_commented_by, sender_commented_at, accepted_by,
              accepted_at, receiving_authorization_id, approved_by, approved_at, effective_at,
              completed_at, completion_checked_at, decided_by, decided_at, decision_reason_code)
  ON sis.transfers TO fn_sis_transfers;
GRANT SELECT, INSERT ON sis.transfer_events TO fn_sis_transfers;
GRANT SELECT, INSERT ON sis.transfer_notices TO fn_sis_transfers;
GRANT UPDATE (published_at) ON sis.transfer_notices TO fn_sis_transfers;
GRANT SELECT ON sis.transfers TO fn_sis_links;
