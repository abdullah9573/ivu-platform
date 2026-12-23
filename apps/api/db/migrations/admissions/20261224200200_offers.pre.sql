-- Offers, conditions, waitlisting, rejections and decision appeals
-- (Milestone 1 task 27; SRS CMS-ADM-04; milestone Q-16, Decisions 17, 50 and
-- 51; data model 2.6; database design D2 kind H, D3, D8, D9; decision log
-- 2026-12-24).
--
-- Who acts (Q-16; owner decision 2026-12-21 on counsellor powers; Decisions
-- 17 and 50):
--   - The counsellor of the handling tenant (`admissions.application.review`)
--     starts the review, puts the applicant on the waitlist, rejects, issues
--     an offer (conditional or not), decides each condition and withdraws an
--     issued offer. Every waitlisting, rejection and withdrawal carries a
--     reason code (the reason the applicant reads, never free text: data
--     minimisation, as eligibility in task 26) and is audited by the API.
--     The applicant can never waitlist themselves: no applicant path writes
--     a decision (Decisions 17).
--   - An offer needs `admissions.offer_blockers()` to be empty (a positive
--     eligibility decision and a confirmed identity, task 26, Decisions 51)
--     and the enrollment gate's authorization (task 16), which the API runs
--     first and the offer keeps.
--   - Only the signed-in applicant accepts or declines their own issued
--     offer before it expires; the gate runs again before an acceptance and
--     the offer keeps that authorization too. A declined offer ends the
--     application as `declined`, which is final (Decisions 50); a new
--     application for the same intake is refused (20261224200300).
--   - The worker expires issued offers whose response window has passed
--     (admissions.expire_offers()).
--   - The applicant may appeal a rejection once, within 30 days, with a
--     grounds code; an HQ admissions officer (`admissions.appeal.decide`)
--     decides it, never one who took any earlier decision on the
--     application (Decisions 50: a different person from the original
--     decider). An upheld appeal returns the application to review. When
--     the appealed rejection was for `not_eligible` (and that is still the
--     latest eligibility outcome), upholding it sets the eligibility aside,
--     so it needs two different independent officers, as an eligibility
--     exception does (owner decision 2026-12-24): the first is recorded as
--     `first_upheld`, the second completes it and records `appeal_upheld`
--     on the eligibility chain with the gate's authorization
--     (20261224200300); either may dismiss it. A foreign credential still
--     waits for the equivalence workflow (CMS-ADM-06, task 56).
--   - A condition of an accepted offer found failed lets the counsellor
--     withdraw the accepted offer (`conditions_cannot_be_met`); the
--     application is then rejected for `conditions_not_met` (appealable).
--
-- Every write is a definer owned by fn_admissions_offers that checks the
-- caller's permission again in the database
-- (core.caller_holds_offer_permission(), 20261224200100) and serialises the
-- writes of one application under advisory key 33 (keyed class 73868533,
-- hashtext(application id)), the same lock as the eligibility writes, so an
-- offer never races an eligibility or identity step of its application.
--
-- Every offer and appeal status joins the shared timeline
-- (admissions.status_history, entity types widened in 20261224200300) and
-- every change the applicant must hear about queues one
-- admissions.applicant_notices row in the same transaction; the worker
-- publishes each as a core outbox event on the handling tenant in its own
-- transaction (D9) and task 7's notification triggers send it once per
-- notice.
--
-- Squawk: day counts and row versions are small bounded integers, not keys.
-- squawk-ignore-file prefer-bigint-over-int
--
-- migration-safety: allow AUDIT_SCHEMA -- reason: the text gate reads `BEFORE TRUNCATE ON` and the functions' `SELECT ... INTO` as unqualified DML or TRUNCATE in a file whose functions set search_path; every table is schema-qualified and nothing touches the audit schema
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: definers owned by the NOLOGIN fn_admissions_offers (D3), executable only by app_api or app_worker as FUNCTION_GRANTS lists; exact grants of the RLS manifest entries

-- ---------------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------------

-- The counsellor's (and, for an upheld appeal, HQ's) status decisions on an
-- application, each with its reason code (append-only, D8).
CREATE TABLE admissions.application_decisions (
  id uuid PRIMARY KEY DEFAULT app.uuidv7(),
  application_id uuid NOT NULL REFERENCES admissions.applications (id),
  from_status text NOT NULL CONSTRAINT application_decisions_from_known CHECK (from_status IN (
    'submitted', 'under_review', 'waitlisted', 'offer_made', 'accepted', 'rejected')),
  to_status text NOT NULL CONSTRAINT application_decisions_to_known
    CHECK (to_status IN ('under_review', 'waitlisted', 'rejected')),
  reason_code text NOT NULL,
  decided_by uuid NOT NULL,
  -- The tenant whose role the decider used: the handling tenant, or HQ for
  -- an upheld appeal.
  acting_tenant_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  CONSTRAINT application_decisions_reason_known CHECK (
    (to_status = 'under_review'
     AND reason_code IN ('review_started', 'removed_from_waitlist', 'offer_ended',
                         'appeal_upheld'))
    OR (to_status = 'waitlisted'
        AND reason_code IN ('cohort_full', 'awaiting_capacity', 'late_application'))
    OR (to_status = 'rejected'
        AND reason_code IN ('not_eligible', 'identity_not_confirmed', 'cohort_full',
                            'incomplete_evidence', 'offer_not_taken_up', 'conditions_not_met')))
);
COMMENT ON TABLE admissions.application_decisions IS
  'Append-only staff status decisions on an application with their reason codes (CMS-ADM-04; task 27).';
COMMENT ON COLUMN admissions.application_decisions.id IS 'class=internal';
COMMENT ON COLUMN admissions.application_decisions.application_id IS 'class=internal';
COMMENT ON COLUMN admissions.application_decisions.from_status IS 'class=internal';
COMMENT ON COLUMN admissions.application_decisions.to_status IS 'class=internal';
COMMENT ON COLUMN admissions.application_decisions.reason_code IS 'class=confidential';
COMMENT ON COLUMN admissions.application_decisions.decided_by IS 'class=internal';
COMMENT ON COLUMN admissions.application_decisions.acting_tenant_id IS 'class=internal';
COMMENT ON COLUMN admissions.application_decisions.created_at IS 'class=internal';
CREATE INDEX application_decisions_application_idx
  ON admissions.application_decisions (application_id, created_at);

CREATE TABLE admissions.offers (
  id uuid PRIMARY KEY DEFAULT app.uuidv7(),
  application_id uuid NOT NULL REFERENCES admissions.applications (id),
  kind text NOT NULL CONSTRAINT offers_kind_known CHECK (kind IN ('conditional', 'unconditional')),
  status text NOT NULL DEFAULT 'issued' CONSTRAINT offers_status_known
    CHECK (status IN ('issued', 'accepted', 'declined', 'expired', 'withdrawn')),
  -- The applicant's response window (7 to 60 days) and its end.
  response_days integer NOT NULL
    CONSTRAINT offers_response_days_range CHECK (response_days BETWEEN 7 AND 60),
  expires_at timestamptz NOT NULL,
  -- The counsellor and the tenant whose role they used.
  issued_by uuid NOT NULL,
  issued_for_tenant_id uuid NOT NULL,
  -- The program authorization the enrollment gate allowed at the offer
  -- (task 16; REG-02), and again at the acceptance.
  program_authorization_id uuid NOT NULL,
  accepted_authorization_id uuid,
  issued_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  -- The end of the offer: who (the applicant, the counsellor; nobody for an
  -- expiry), when, and the withdrawal's reason.
  decided_at timestamptz,
  decided_by uuid,
  withdrawal_reason_code text CONSTRAINT offers_withdrawal_reason_known CHECK (
    withdrawal_reason_code IN ('issued_in_error', 'conditions_cannot_be_met',
                               'programme_cancelled', 'applicant_request')),
  row_version integer NOT NULL DEFAULT 1
    CONSTRAINT offers_row_version_positive CHECK (row_version > 0),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  CONSTRAINT offers_decided_set CHECK ((status = 'issued') = (decided_at IS NULL)),
  CONSTRAINT offers_decider_set CHECK ((status IN ('issued', 'expired')) = (decided_by IS NULL)),
  -- An accepted offer keeps its acceptance's authorization, also once it is
  -- withdrawn for a failed condition.
  CONSTRAINT offers_accepted_authorized CHECK (
    (status <> 'accepted' OR accepted_authorization_id IS NOT NULL)
    AND (accepted_authorization_id IS NULL OR status IN ('accepted', 'withdrawn'))),
  CONSTRAINT offers_withdrawal_reason_set
    CHECK ((status = 'withdrawn') = (withdrawal_reason_code IS NOT NULL)),
  CONSTRAINT offers_expiry_after_issue CHECK (expires_at > issued_at)
);
COMMENT ON TABLE admissions.offers IS
  'Offers of admission (CMS-ADM-04; task 27): issued only to eligible, identity-confirmed applicants; answered only by the applicant.';
COMMENT ON COLUMN admissions.offers.id IS 'class=internal';
COMMENT ON COLUMN admissions.offers.application_id IS 'class=internal';
COMMENT ON COLUMN admissions.offers.kind IS 'class=internal';
COMMENT ON COLUMN admissions.offers.status IS 'class=internal';
COMMENT ON COLUMN admissions.offers.response_days IS 'class=internal';
COMMENT ON COLUMN admissions.offers.expires_at IS 'class=internal';
COMMENT ON COLUMN admissions.offers.issued_by IS 'class=internal';
COMMENT ON COLUMN admissions.offers.issued_for_tenant_id IS 'class=internal';
COMMENT ON COLUMN admissions.offers.program_authorization_id IS 'class=internal';
COMMENT ON COLUMN admissions.offers.accepted_authorization_id IS 'class=internal';
COMMENT ON COLUMN admissions.offers.issued_at IS 'class=internal';
COMMENT ON COLUMN admissions.offers.decided_at IS 'class=internal';
COMMENT ON COLUMN admissions.offers.decided_by IS 'class=internal';
COMMENT ON COLUMN admissions.offers.withdrawal_reason_code IS 'class=confidential';
COMMENT ON COLUMN admissions.offers.row_version IS 'class=internal';
COMMENT ON COLUMN admissions.offers.updated_at IS 'class=internal';
-- One live offer per application: a new one only after the last ended.
CREATE UNIQUE INDEX offers_one_live_per_application ON admissions.offers (application_id)
  WHERE status IN ('issued', 'accepted');
CREATE INDEX offers_application_idx ON admissions.offers (application_id, issued_at);
-- The expiry job's work list.
CREATE INDEX offers_issued_expiry_idx ON admissions.offers (expires_at, id)
  WHERE status = 'issued';

CREATE TABLE admissions.offer_conditions (
  id uuid PRIMARY KEY DEFAULT app.uuidv7(),
  offer_id uuid NOT NULL REFERENCES admissions.offers (id),
  -- What must be shown (a code, never free text).
  code text NOT NULL CONSTRAINT offer_conditions_code_known CHECK (code IN (
    'final_transcript', 'english_test_result', 'qualification_completion',
    'original_documents')),
  status text NOT NULL DEFAULT 'pending' CONSTRAINT offer_conditions_status_known
    CHECK (status IN ('pending', 'met', 'failed')),
  -- How the counsellor verified it: one of the application's documents, or
  -- the accessible alternative (video call, post; CMS-ADM-02).
  method text CONSTRAINT offer_conditions_method_known
    CHECK (method IN ('document', 'video_call', 'post')),
  document_id uuid REFERENCES admissions.application_documents (id),
  decided_by uuid,
  decided_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  CONSTRAINT offer_conditions_code_once UNIQUE (offer_id, code),
  CONSTRAINT offer_conditions_decided_set CHECK (
    (status = 'pending') = (decided_by IS NULL)
    AND (status = 'pending') = (decided_at IS NULL)
    AND (status = 'pending') = (method IS NULL)),
  CONSTRAINT offer_conditions_document_method
    CHECK ((method IS NOT DISTINCT FROM 'document') = (document_id IS NOT NULL))
);
COMMENT ON TABLE admissions.offer_conditions IS
  'Conditions of a conditional offer (CMS-ADM-04; task 27): pending until the counsellor finds them met or failed.';
COMMENT ON COLUMN admissions.offer_conditions.id IS 'class=internal';
COMMENT ON COLUMN admissions.offer_conditions.offer_id IS 'class=internal';
COMMENT ON COLUMN admissions.offer_conditions.code IS 'class=internal';
COMMENT ON COLUMN admissions.offer_conditions.status IS 'class=confidential';
COMMENT ON COLUMN admissions.offer_conditions.method IS 'class=internal';
COMMENT ON COLUMN admissions.offer_conditions.document_id IS 'class=internal';
COMMENT ON COLUMN admissions.offer_conditions.decided_by IS 'class=internal';
COMMENT ON COLUMN admissions.offer_conditions.decided_at IS 'class=internal';
COMMENT ON COLUMN admissions.offer_conditions.created_at IS 'class=internal';
CREATE INDEX offer_conditions_document_idx
  ON admissions.offer_conditions (document_id) WHERE document_id IS NOT NULL;

CREATE TABLE admissions.decision_appeals (
  id uuid PRIMARY KEY DEFAULT app.uuidv7(),
  application_id uuid NOT NULL REFERENCES admissions.applications (id),
  -- The rejection appealed: one appeal per rejection.
  decision_id uuid NOT NULL REFERENCES admissions.application_decisions (id),
  grounds_code text NOT NULL CONSTRAINT decision_appeals_grounds_known CHECK (grounds_code IN (
    'decision_error', 'new_evidence', 'procedure_not_followed', 'personal_circumstances')),
  status text NOT NULL DEFAULT 'submitted' CONSTRAINT decision_appeals_status_known
    CHECK (status IN ('submitted', 'first_upheld', 'upheld', 'dismissed')),
  filed_by uuid NOT NULL,
  filed_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  -- The first of two officers upholding an eligibility appeal, and why.
  first_upheld_by uuid,
  first_upheld_at timestamptz,
  first_upheld_reason_code text CONSTRAINT decision_appeals_first_reason_known
    CHECK (first_upheld_reason_code IN ('decision_error_found', 'new_evidence_accepted',
                                        'procedure_not_followed')),
  decided_by uuid,
  decided_at timestamptz,
  outcome_reason_code text,
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  CONSTRAINT decision_appeals_once UNIQUE (decision_id),
  CONSTRAINT decision_appeals_decided_set CHECK (
    (status IN ('submitted', 'first_upheld')) = (decided_by IS NULL)
    AND (status IN ('submitted', 'first_upheld')) = (decided_at IS NULL)
    AND (status IN ('submitted', 'first_upheld')) = (outcome_reason_code IS NULL)),
  CONSTRAINT decision_appeals_first_set CHECK (
    (first_upheld_by IS NULL) = (first_upheld_at IS NULL)
    AND (first_upheld_by IS NULL) = (first_upheld_reason_code IS NULL)
    AND (status <> 'first_upheld' OR first_upheld_by IS NOT NULL)),
  -- Two different officers (owner decision 2026-12-24).
  CONSTRAINT decision_appeals_two_officers CHECK (
    status <> 'upheld' OR first_upheld_by IS NULL OR first_upheld_by <> decided_by),
  CONSTRAINT decision_appeals_outcome_known CHECK (
    outcome_reason_code IS NULL
    OR (status = 'upheld'
        AND outcome_reason_code IN ('decision_error_found', 'new_evidence_accepted',
                                    'procedure_not_followed'))
    OR (status = 'dismissed' AND outcome_reason_code IN ('decision_stands', 'grounds_not_shown')))
);
COMMENT ON TABLE admissions.decision_appeals IS
  'Appeals of a rejection (CMS-ADM-04; Decisions 50; task 27): decided by an HQ admissions officer who took no earlier decision on the application.';
COMMENT ON COLUMN admissions.decision_appeals.id IS 'class=internal';
COMMENT ON COLUMN admissions.decision_appeals.application_id IS 'class=internal';
COMMENT ON COLUMN admissions.decision_appeals.decision_id IS 'class=internal';
COMMENT ON COLUMN admissions.decision_appeals.grounds_code IS 'class=confidential';
COMMENT ON COLUMN admissions.decision_appeals.status IS 'class=internal';
COMMENT ON COLUMN admissions.decision_appeals.filed_by IS 'class=internal';
COMMENT ON COLUMN admissions.decision_appeals.filed_at IS 'class=internal';
COMMENT ON COLUMN admissions.decision_appeals.first_upheld_by IS 'class=internal';
COMMENT ON COLUMN admissions.decision_appeals.first_upheld_at IS 'class=internal';
COMMENT ON COLUMN admissions.decision_appeals.first_upheld_reason_code IS 'class=confidential';
COMMENT ON COLUMN admissions.decision_appeals.decided_by IS 'class=internal';
COMMENT ON COLUMN admissions.decision_appeals.decided_at IS 'class=internal';
COMMENT ON COLUMN admissions.decision_appeals.outcome_reason_code IS 'class=confidential';
COMMENT ON COLUMN admissions.decision_appeals.updated_at IS 'class=internal';
CREATE INDEX decision_appeals_application_idx
  ON admissions.decision_appeals (application_id, filed_at);
-- The HQ queue of open appeals, oldest first.
CREATE INDEX decision_appeals_open_idx ON admissions.decision_appeals (id)
  WHERE status IN ('submitted', 'first_upheld');

-- One message the applicant must get, queued in the transition's own
-- transaction; the worker publishes it (published_at) as a core outbox
-- event, and the notification trigger re-reads it (IDs and codes only).
-- The message goes out on the handling tenant at the time (`tenant_id`):
-- the applicant's person link to it (core.link_applicant(), task 24) is
-- what lets the email job read their address; the applicant has no HQ link.
CREATE TABLE admissions.applicant_notices (
  id uuid PRIMARY KEY DEFAULT app.uuidv7(),
  application_id uuid NOT NULL REFERENCES admissions.applications (id),
  tenant_id uuid NOT NULL,
  person_id uuid NOT NULL,
  kind text NOT NULL CONSTRAINT applicant_notices_kind_known CHECK (kind IN (
    'offer_issued', 'offer_accepted', 'offer_declined', 'offer_expired', 'offer_withdrawn',
    'condition_decided', 'application_under_review', 'application_waitlisted',
    'application_rejected', 'appeal_received', 'appeal_upheld', 'appeal_dismissed')),
  -- The offer, decision or appeal the message is about.
  subject_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  published_at timestamptz,
  CONSTRAINT applicant_notices_subject_once UNIQUE (kind, subject_id)
);
COMMENT ON TABLE admissions.applicant_notices IS
  'Messages owed to an applicant about offers, decisions and appeals (task 27); published once by the worker through the core outbox.';
COMMENT ON COLUMN admissions.applicant_notices.id IS 'class=internal';
COMMENT ON COLUMN admissions.applicant_notices.application_id IS 'class=internal';
COMMENT ON COLUMN admissions.applicant_notices.tenant_id IS 'class=internal';
COMMENT ON COLUMN admissions.applicant_notices.person_id IS 'class=internal';
COMMENT ON COLUMN admissions.applicant_notices.kind IS 'class=internal';
COMMENT ON COLUMN admissions.applicant_notices.subject_id IS 'class=internal';
COMMENT ON COLUMN admissions.applicant_notices.created_at IS 'class=internal';
COMMENT ON COLUMN admissions.applicant_notices.published_at IS 'class=internal';
CREATE INDEX applicant_notices_pending_idx ON admissions.applicant_notices (created_at, id)
  WHERE published_at IS NULL;
CREATE INDEX applicant_notices_application_idx ON admissions.applicant_notices (application_id);

-- Decisions are append-only (D8).
CREATE TRIGGER append_only_row BEFORE UPDATE OR DELETE ON admissions.application_decisions
  FOR EACH ROW EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER append_only_truncate BEFORE TRUNCATE ON admissions.application_decisions
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();

-- ---------------------------------------------------------------------------
-- Guards (run as the writing role, for every writer but the table owner)
-- ---------------------------------------------------------------------------

-- An offer starts issued; it then ends once: accepted or declined (by the
-- applicant), expired (by the worker) or withdrawn (by the counsellor). Its
-- terms never change. Who may take each step is the definers' check.
CREATE FUNCTION admissions.guard_offer_change() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF CURRENT_USER = (SELECT pg_catalog.pg_get_userbyid(c.relowner)
                         FROM pg_catalog.pg_class c WHERE c.oid = TG_RELID) THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'issued'
       OR pg_catalog.num_nonnulls(NEW.decided_at, NEW.decided_by, NEW.withdrawal_reason_code,
                                  NEW.accepted_authorization_id) > 0 THEN
      RAISE EXCEPTION 'admissions.offer_step_invalid: an offer starts issued'
        USING ERRCODE = 'check_violation';
    END IF;
    NEW.issued_at := pg_catalog.now();
    NEW.expires_at := NEW.issued_at + pg_catalog.make_interval(days => NEW.response_days);
    NEW.row_version := 1;
    NEW.updated_at := pg_catalog.now();
    RETURN NEW;
  END IF;
  IF (pg_catalog.to_jsonb(NEW) - ARRAY['status', 'decided_at', 'decided_by',
                                       'withdrawal_reason_code', 'accepted_authorization_id',
                                       'row_version', 'updated_at'])
     IS DISTINCT FROM
     (pg_catalog.to_jsonb(OLD) - ARRAY['status', 'decided_at', 'decided_by',
                                       'withdrawal_reason_code', 'accepted_authorization_id',
                                       'row_version', 'updated_at']) THEN
    RAISE EXCEPTION 'admissions.offer_field_locked: the terms of an offer never change'
      USING ERRCODE = '42501';
  END IF;
  -- An accepted offer ends only by a withdrawal for a failed condition
  -- (withdraw_offer() checks the condition).
  IF NOT ((OLD.status = 'issued'
           AND NEW.status IN ('accepted', 'declined', 'expired', 'withdrawn'))
          OR (OLD.status = 'accepted' AND NEW.status = 'withdrawn')) THEN
    RAISE EXCEPTION 'admissions.offer_not_open: % to % is not an offer step', OLD.status, NEW.status
      USING ERRCODE = 'check_violation';
  END IF;
  -- The decider is the signed-in caller; an expiry has none (second wall
  -- behind the definers; security review of task 27).
  IF (NEW.status = 'expired') <> (NEW.decided_by IS NULL)
     OR (NEW.decided_by IS NOT NULL AND NEW.decided_by IS DISTINCT FROM app.person_id()) THEN
    RAISE EXCEPTION 'admissions.offer_step_invalid: the decider is the signed-in caller'
      USING ERRCODE = '42501';
  END IF;
  NEW.decided_at := pg_catalog.now();
  NEW.row_version := OLD.row_version + 1;
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION admissions.guard_offer_change() IS
  'Offer guard: issued first, then one end (accepted, declined, expired, withdrawn; an accepted one only withdrawn); the terms never change (task 27).';
REVOKE ALL ON FUNCTION admissions.guard_offer_change() FROM PUBLIC;
CREATE TRIGGER guard_change BEFORE INSERT OR UPDATE ON admissions.offers
  FOR EACH ROW EXECUTE FUNCTION admissions.guard_offer_change();

-- A condition starts pending with its offer and is decided once.
CREATE FUNCTION admissions.guard_offer_condition_change() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF CURRENT_USER = (SELECT pg_catalog.pg_get_userbyid(c.relowner)
                         FROM pg_catalog.pg_class c WHERE c.oid = TG_RELID) THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'pending' THEN
      RAISE EXCEPTION 'admissions.condition_step_invalid: a condition starts pending'
        USING ERRCODE = 'check_violation';
    END IF;
    NEW.created_at := pg_catalog.now();
    RETURN NEW;
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.offer_id IS DISTINCT FROM OLD.offer_id
     OR NEW.code IS DISTINCT FROM OLD.code OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'admissions.offer_field_locked: a condition''s terms never change'
      USING ERRCODE = '42501';
  END IF;
  IF NOT (OLD.status = 'pending' AND NEW.status IN ('met', 'failed')) THEN
    RAISE EXCEPTION 'admissions.condition_decided: a condition is decided once'
      USING ERRCODE = 'check_violation';
  END IF;
  NEW.decided_at := pg_catalog.now();
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION admissions.guard_offer_condition_change() IS
  'Offer condition guard: pending first, then met or failed once (task 27).';
REVOKE ALL ON FUNCTION admissions.guard_offer_condition_change() FROM PUBLIC;
CREATE TRIGGER guard_change BEFORE INSERT OR UPDATE ON admissions.offer_conditions
  FOR EACH ROW EXECUTE FUNCTION admissions.guard_offer_condition_change();

-- An appeal starts submitted and is decided once; its grounds never change.
CREATE FUNCTION admissions.guard_decision_appeal_change() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF CURRENT_USER = (SELECT pg_catalog.pg_get_userbyid(c.relowner)
                         FROM pg_catalog.pg_class c WHERE c.oid = TG_RELID) THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'submitted' THEN
      RAISE EXCEPTION 'admissions.appeal_step_invalid: an appeal starts submitted'
        USING ERRCODE = 'check_violation';
    END IF;
    NEW.filed_at := pg_catalog.now();
    NEW.updated_at := pg_catalog.now();
    RETURN NEW;
  END IF;
  IF (pg_catalog.to_jsonb(NEW) - ARRAY['status', 'decided_by', 'decided_at',
                                       'outcome_reason_code', 'first_upheld_by',
                                       'first_upheld_at', 'first_upheld_reason_code',
                                       'updated_at'])
     IS DISTINCT FROM
     (pg_catalog.to_jsonb(OLD) - ARRAY['status', 'decided_by', 'decided_at',
                                       'outcome_reason_code', 'first_upheld_by',
                                       'first_upheld_at', 'first_upheld_reason_code',
                                       'updated_at']) THEN
    RAISE EXCEPTION 'admissions.appeal_field_locked: an appeal''s grounds never change'
      USING ERRCODE = '42501';
  END IF;
  IF OLD.status = 'submitted' AND NEW.status = 'first_upheld' THEN
    NEW.first_upheld_at := pg_catalog.now();
  ELSIF OLD.status IN ('submitted', 'first_upheld') AND NEW.status IN ('upheld', 'dismissed')
        AND NEW.first_upheld_by IS NOT DISTINCT FROM OLD.first_upheld_by
        AND NEW.first_upheld_at IS NOT DISTINCT FROM OLD.first_upheld_at
        AND NEW.first_upheld_reason_code IS NOT DISTINCT FROM OLD.first_upheld_reason_code THEN
    NEW.decided_at := pg_catalog.now();
  ELSE
    RAISE EXCEPTION 'admissions.appeal_decided: an appeal is decided once'
      USING ERRCODE = 'check_violation';
  END IF;
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION admissions.guard_decision_appeal_change() IS
  'Appeal guard: submitted first, then upheld or dismissed once, an eligibility uphold after a first officer''s approval (task 27).';
REVOKE ALL ON FUNCTION admissions.guard_decision_appeal_change() FROM PUBLIC;
CREATE TRIGGER guard_change BEFORE INSERT OR UPDATE ON admissions.decision_appeals
  FOR EACH ROW EXECUTE FUNCTION admissions.guard_decision_appeal_change();

-- ---------------------------------------------------------------------------
-- Timeline (definer, owner fn_admissions_offers)
-- ---------------------------------------------------------------------------

-- Every offer and appeal status, the first one and each step, joins the
-- module's timeline on the HQ tenant (HQ owns the record), by the signed-in
-- person or, for the worker's expiry, the system.
CREATE FUNCTION admissions.record_offer_status() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.status IS NOT DISTINCT FROM OLD.status THEN
    RETURN NULL;
  END IF;
  INSERT INTO admissions.status_history (tenant_id, entity_type, entity_id, from_status,
                                         to_status, reason_code, actor_type, actor_id)
  VALUES (app.hq_tenant_id(),
          CASE TG_TABLE_NAME WHEN 'offers' THEN 'admissions.offer'
                             ELSE 'admissions.decision_appeal' END,
          NEW.id, CASE WHEN TG_OP = 'UPDATE' THEN OLD.status END, NEW.status,
          -- One function for both tables: the reason column differs.
          COALESCE(pg_catalog.to_jsonb(NEW) ->> 'withdrawal_reason_code',
                   pg_catalog.to_jsonb(NEW) ->> 'outcome_reason_code'),
          CASE WHEN v_me IS NULL THEN 'system' ELSE 'person' END, v_me);
  RETURN NULL;
END
$fn$;
COMMENT ON FUNCTION admissions.record_offer_status() IS
  'Writes the timeline row of every offer and appeal status (D8, task 27).';
REVOKE ALL ON FUNCTION admissions.record_offer_status() FROM PUBLIC;
CREATE TRIGGER record_status AFTER INSERT ON admissions.offers
  FOR EACH ROW EXECUTE FUNCTION admissions.record_offer_status();
CREATE TRIGGER record_status_change AFTER UPDATE OF status ON admissions.offers
  FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status)
  EXECUTE FUNCTION admissions.record_offer_status();
CREATE TRIGGER record_status AFTER INSERT ON admissions.decision_appeals
  FOR EACH ROW EXECUTE FUNCTION admissions.record_offer_status();
CREATE TRIGGER record_status_change AFTER UPDATE OF status ON admissions.decision_appeals
  FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status)
  EXECUTE FUNCTION admissions.record_offer_status();

-- ---------------------------------------------------------------------------
-- Row-level security
-- ---------------------------------------------------------------------------

ALTER TABLE admissions.application_decisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE admissions.application_decisions FORCE ROW LEVEL SECURITY;
ALTER TABLE admissions.offers ENABLE ROW LEVEL SECURITY;
ALTER TABLE admissions.offers FORCE ROW LEVEL SECURITY;
ALTER TABLE admissions.offer_conditions ENABLE ROW LEVEL SECURITY;
ALTER TABLE admissions.offer_conditions FORCE ROW LEVEL SECURITY;
ALTER TABLE admissions.decision_appeals ENABLE ROW LEVEL SECURITY;
ALTER TABLE admissions.decision_appeals FORCE ROW LEVEL SECURITY;
ALTER TABLE admissions.applicant_notices ENABLE ROW LEVEL SECURITY;
ALTER TABLE admissions.applicant_notices FORCE ROW LEVEL SECURITY;

-- The rows follow their application's visibility (data model 2.6 child
-- policy): the applicant, the handling tenant's staff (never a withdrawn
-- application) and HQ through all-tenant scope. Only the owner writes.
CREATE POLICY parent_select ON admissions.application_decisions FOR SELECT TO app_api
  USING (application_id IN (SELECT a.id FROM admissions.applications a));
CREATE POLICY hq_select ON admissions.application_decisions FOR SELECT TO app_api_hq
  USING ((SELECT app.scope_all())
         AND application_id IN (SELECT a.id FROM admissions.applications a));
CREATE POLICY offers_select ON admissions.application_decisions FOR SELECT
  TO fn_admissions_offers USING (true);
CREATE POLICY offers_insert ON admissions.application_decisions FOR INSERT
  TO fn_admissions_offers WITH CHECK (decided_by = (SELECT app.person_id()));

CREATE POLICY parent_select ON admissions.offers FOR SELECT TO app_api
  USING (application_id IN (SELECT a.id FROM admissions.applications a));
CREATE POLICY hq_select ON admissions.offers FOR SELECT TO app_api_hq
  USING ((SELECT app.scope_all())
         AND application_id IN (SELECT a.id FROM admissions.applications a));
CREATE POLICY offers_select ON admissions.offers FOR SELECT TO fn_admissions_offers USING (true);
CREATE POLICY offers_insert ON admissions.offers FOR INSERT TO fn_admissions_offers
  WITH CHECK (issued_by = (SELECT app.person_id()));
CREATE POLICY offers_update ON admissions.offers FOR UPDATE TO fn_admissions_offers
  USING (status IN ('issued', 'accepted'))
  WITH CHECK (status <> 'issued'
              AND (decided_by IS NULL OR decided_by = (SELECT app.person_id())));

CREATE POLICY parent_select ON admissions.offer_conditions FOR SELECT TO app_api
  USING (offer_id IN (SELECT o.id FROM admissions.offers o));
CREATE POLICY hq_select ON admissions.offer_conditions FOR SELECT TO app_api_hq
  USING ((SELECT app.scope_all()) AND offer_id IN (SELECT o.id FROM admissions.offers o));
CREATE POLICY offers_select ON admissions.offer_conditions FOR SELECT
  TO fn_admissions_offers USING (true);
CREATE POLICY offers_insert ON admissions.offer_conditions FOR INSERT
  TO fn_admissions_offers WITH CHECK (status = 'pending');
CREATE POLICY offers_update ON admissions.offer_conditions FOR UPDATE
  TO fn_admissions_offers
  USING (status = 'pending') WITH CHECK (decided_by = (SELECT app.person_id()));

CREATE POLICY parent_select ON admissions.decision_appeals FOR SELECT TO app_api
  USING (application_id IN (SELECT a.id FROM admissions.applications a));
CREATE POLICY hq_select ON admissions.decision_appeals FOR SELECT TO app_api_hq
  USING ((SELECT app.scope_all())
         AND application_id IN (SELECT a.id FROM admissions.applications a));
CREATE POLICY offers_select ON admissions.decision_appeals FOR SELECT
  TO fn_admissions_offers USING (true);
CREATE POLICY offers_insert ON admissions.decision_appeals FOR INSERT
  TO fn_admissions_offers WITH CHECK (filed_by = (SELECT app.person_id()));
CREATE POLICY offers_update ON admissions.decision_appeals FOR UPDATE
  TO fn_admissions_offers
  USING (status IN ('submitted', 'first_upheld'))
  WITH CHECK ((status = 'first_upheld' AND first_upheld_by = (SELECT app.person_id()))
              OR decided_by = (SELECT app.person_id()));

-- Notices: only the owner reads and writes them (the worker and the
-- notification trigger go through its definers).
CREATE POLICY offers_select ON admissions.applicant_notices FOR SELECT
  TO fn_admissions_offers USING (true);
CREATE POLICY offers_insert ON admissions.applicant_notices FOR INSERT
  TO fn_admissions_offers WITH CHECK (published_at IS NULL);
CREATE POLICY offers_update ON admissions.applicant_notices FOR UPDATE
  TO fn_admissions_offers USING (published_at IS NULL) WITH CHECK (published_at IS NOT NULL);

-- What the owner reads and changes elsewhere in the schema: submitted
-- applications (their status only, through the application guard), their
-- documents, the eligibility chain and identity confirmations (the offer
-- blockers, the appeal's independence and foreign-credential checks), the
-- market of the catalog entry (the gate facts), and the timeline rows of
-- offers and appeals.
CREATE POLICY offers_select ON admissions.applications FOR SELECT
  TO fn_admissions_offers USING (submitted_at IS NOT NULL);
CREATE POLICY offers_update ON admissions.applications FOR UPDATE
  TO fn_admissions_offers
  USING (submitted_at IS NOT NULL) WITH CHECK (submitted_at IS NOT NULL);
CREATE POLICY offers_select ON admissions.application_documents FOR SELECT
  TO fn_admissions_offers USING (true);
CREATE POLICY offers_select ON admissions.eligibility_checks FOR SELECT
  TO fn_admissions_offers USING (true);
CREATE POLICY offers_select ON admissions.eligibility_decisions FOR SELECT
  TO fn_admissions_offers USING (true);
CREATE POLICY offers_insert ON admissions.eligibility_decisions FOR INSERT
  TO fn_admissions_offers
  WITH CHECK (decided_by = (SELECT app.person_id()) AND outcome = 'appeal_upheld');
CREATE POLICY offers_select ON admissions.identity_confirmations FOR SELECT
  TO fn_admissions_offers USING (true);
CREATE POLICY offers_select ON admissions.catalog_entries FOR SELECT
  TO fn_admissions_offers USING (true);
CREATE POLICY offers_history_insert ON admissions.status_history FOR INSERT
  TO fn_admissions_offers
  WITH CHECK (entity_type IN ('admissions.offer', 'admissions.decision_appeal')
              AND tenant_id = app.hq_tenant_id()
              AND ((actor_type = 'person' AND actor_id = (SELECT app.person_id()))
                   OR (actor_type = 'system' AND actor_id IS NULL
                       AND (SELECT app.person_id()) IS NULL)));

-- ---------------------------------------------------------------------------
-- Owner-only helpers (no EXECUTE for anyone else)
-- ---------------------------------------------------------------------------

-- The submitted application of an offer or appeal step, with the writes of
-- one application serialised (advisory key 33, shared with eligibility),
-- or `admissions.application_not_found`.
CREATE FUNCTION admissions.offers_application(p_application_id uuid)
  RETURNS admissions.applications
  LANGUAGE plpgsql
  VOLATILE
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_app admissions.applications%ROWTYPE;
BEGIN
  IF p_application_id IS NULL THEN
    RAISE EXCEPTION 'admissions.application_not_found: no application' USING ERRCODE = 'P0002';
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(73868533, pg_catalog.hashtext(p_application_id::text));
  SELECT a.* INTO v_app FROM admissions.applications a
   WHERE a.id = p_application_id FOR NO KEY UPDATE;
  IF NOT FOUND OR v_app.handling_tenant_id IS NULL OR v_app.status = 'withdrawn' THEN
    RAISE EXCEPTION 'admissions.application_not_found: no such submitted application'
      USING ERRCODE = 'P0002';
  END IF;
  RETURN v_app;
END
$fn$;
COMMENT ON FUNCTION admissions.offers_application(uuid) IS
  'The submitted application of an offer or appeal step, under advisory key 33 (task 27); owner only.';
REVOKE ALL ON FUNCTION admissions.offers_application(uuid) FROM PUBLIC;

-- The counsellor's wall: the handling tenant is in the caller's scope and
-- the caller holds `admissions.application.review` on it (checked in the
-- database, not only by the route); a staff member never decides their own
-- application. Outside the scope: not found.
CREATE FUNCTION admissions.assert_offer_counsellor(p_app admissions.applications)
  RETURNS void
  LANGUAGE plpgsql
  STABLE
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF NOT (p_app.handling_tenant_id = ANY (app.tenant_ids())) THEN
    RAISE EXCEPTION 'admissions.application_not_found: not handled in the caller''s scope'
      USING ERRCODE = 'P0002';
  END IF;
  IF NOT core.caller_holds_offer_permission(p_app.handling_tenant_id,
                                            'admissions.application.review') THEN
    RAISE EXCEPTION 'admissions.permission_denied: the counsellor of the handling tenant acts'
      USING ERRCODE = '42501';
  END IF;
  IF p_app.person_id = app.person_id() THEN
    RAISE EXCEPTION 'admissions.offer_self_decision: never on one''s own application'
      USING ERRCODE = '42501';
  END IF;
END
$fn$;
COMMENT ON FUNCTION admissions.assert_offer_counsellor(admissions.applications) IS
  'The caller is a counsellor of the handling tenant, in scope, not the applicant (task 27); owner only.';
REVOKE ALL ON FUNCTION admissions.assert_offer_counsellor(admissions.applications) FROM PUBLIC;

-- Whether the application has a live (issued or accepted) offer.
CREATE FUNCTION admissions.has_live_offer(p_application_id uuid)
  RETURNS boolean
  LANGUAGE sql
  STABLE
  SET search_path = pg_catalog, pg_temp
AS $fn$
  SELECT EXISTS (SELECT 1 FROM admissions.offers o
                  WHERE o.application_id = p_application_id
                    AND o.status IN ('issued', 'accepted'))
$fn$;
COMMENT ON FUNCTION admissions.has_live_offer(uuid) IS
  'Whether an application has an issued or accepted offer (task 27); owner only.';
REVOKE ALL ON FUNCTION admissions.has_live_offer(uuid) FROM PUBLIC;

-- Queues one message to the applicant in the step's own transaction.
CREATE FUNCTION admissions.queue_applicant_notice(p_app admissions.applications, p_kind text,
                                                  p_subject_id uuid)
  RETURNS void
  LANGUAGE sql
  VOLATILE
  SET search_path = pg_catalog, pg_temp
AS $fn$
  INSERT INTO admissions.applicant_notices (application_id, tenant_id, person_id, kind,
                                            subject_id)
  VALUES (p_app.id, p_app.handling_tenant_id, p_app.person_id, p_kind, p_subject_id)
$fn$;
COMMENT ON FUNCTION admissions.queue_applicant_notice(admissions.applications, text, uuid) IS
  'Queues one applicant notice in the transition''s transaction (task 27); owner only.';
REVOKE ALL ON FUNCTION admissions.queue_applicant_notice(admissions.applications, text, uuid)
  FROM PUBLIC;

-- ---------------------------------------------------------------------------
-- The enrollment gate's facts (definer)
-- ---------------------------------------------------------------------------

-- What the enrollment gate needs before an offer, an acceptance or an
-- upheld appeal (task 16; REG-01, REG-02): the handling tenant, the program
-- version and the market of the catalog entry the application was started
-- from. Codes and IDs only, to the applicant themself or a caller whose
-- scope holds the handling tenant or HQ.
CREATE FUNCTION admissions.application_gate_facts(p_application_id uuid)
  RETURNS TABLE (handling_tenant_id uuid, program_version_id uuid, country_code text,
                 delivery_mode text)
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
  SELECT a.handling_tenant_id, a.program_version_id, e.country_code, e.delivery_mode
    FROM admissions.applications a
    JOIN admissions.catalog_entries e ON e.id = a.catalog_entry_id
   WHERE a.id = p_application_id
     AND a.handling_tenant_id IS NOT NULL
     AND a.status <> 'withdrawn'
     AND (a.person_id = app.person_id()
          OR a.handling_tenant_id = ANY (app.tenant_ids())
          OR app.hq_tenant_id() = ANY (app.tenant_ids()))
$fn$;
COMMENT ON FUNCTION admissions.application_gate_facts(uuid) IS
  'The handling tenant, program and market of an application, for the gate of an offer, acceptance or appeal (task 27).';

-- ---------------------------------------------------------------------------
-- Counsellor steps (definers, owner fn_admissions_offers)
-- ---------------------------------------------------------------------------

-- Starts the review, waitlists or rejects (CMS-ADM-04): one decision with
-- its reason code, and the application's status with it. The review's
-- reason follows from where the application stands; a waitlisting or a
-- rejection names its reason, and a rejection for `not_eligible` or
-- `identity_not_confirmed` needs that to be the latest finding (no
-- rejection while an eligibility exception is open at HQ). An application
-- with a live offer is changed only by its offer.
CREATE FUNCTION admissions.decide_application(p_application_id uuid, p_to_status text,
                                              p_reason_code text)
  RETURNS uuid
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_app admissions.applications%ROWTYPE;
  v_reason text := p_reason_code;
  v_eligibility text;
  v_identity text;
  v_id uuid;
BEGIN
  v_app := admissions.offers_application(p_application_id);
  PERFORM admissions.assert_offer_counsellor(v_app);
  IF v_app.status = 'offer_made' AND admissions.has_live_offer(v_app.id) THEN
    RAISE EXCEPTION 'admissions.offer_live: the application has a live offer'
      USING ERRCODE = 'check_violation';
  END IF;
  -- Bounded history: at most 50 decisions per application.
  IF (SELECT pg_catalog.count(*) FROM admissions.application_decisions d
       WHERE d.application_id = v_app.id) >= 50 THEN
    RAISE EXCEPTION 'admissions.decision_limit: too many decisions for this application'
      USING ERRCODE = 'check_violation';
  END IF;
  IF p_to_status = 'under_review' THEN
    v_reason := CASE v_app.status
      WHEN 'submitted' THEN 'review_started'
      WHEN 'waitlisted' THEN 'removed_from_waitlist'
      WHEN 'offer_made' THEN 'offer_ended' END;
    IF v_reason IS NULL OR p_reason_code IS NOT NULL THEN
      RAISE EXCEPTION 'admissions.application_status_invalid: the review starts from a submitted, waitlisted or ended-offer application'
        USING ERRCODE = 'check_violation';
    END IF;
  ELSIF p_to_status = 'waitlisted' THEN
    IF v_app.status NOT IN ('submitted', 'under_review', 'offer_made') THEN
      RAISE EXCEPTION 'admissions.application_status_invalid: % cannot be waitlisted', v_app.status
        USING ERRCODE = 'check_violation';
    END IF;
    IF p_reason_code IS NULL
       OR p_reason_code NOT IN ('cohort_full', 'awaiting_capacity', 'late_application') THEN
      RAISE EXCEPTION 'admissions.decision_reason_invalid: not a waitlist reason'
        USING ERRCODE = 'check_violation';
    END IF;
  ELSIF p_to_status = 'rejected' THEN
    IF v_app.status NOT IN ('submitted', 'under_review', 'waitlisted', 'offer_made') THEN
      RAISE EXCEPTION 'admissions.application_status_invalid: % cannot be rejected', v_app.status
        USING ERRCODE = 'check_violation';
    END IF;
    IF p_reason_code IS NULL
       OR p_reason_code NOT IN ('not_eligible', 'identity_not_confirmed', 'cohort_full',
                                'incomplete_evidence', 'offer_not_taken_up') THEN
      RAISE EXCEPTION 'admissions.decision_reason_invalid: not a rejection reason'
        USING ERRCODE = 'check_violation';
    END IF;
    SELECT d.outcome INTO v_eligibility FROM admissions.eligibility_decisions d
     WHERE d.application_id = v_app.id ORDER BY d.sequence_no DESC LIMIT 1;
    SELECT c.result INTO v_identity FROM admissions.identity_confirmations c
     WHERE c.application_id = v_app.id ORDER BY c.created_at DESC, c.id DESC LIMIT 1;
    -- HQ is deciding an exception (Q-16): the franchise waits for it.
    IF v_eligibility IN ('exception_requested', 'exception_first_approval') THEN
      RAISE EXCEPTION 'admissions.exception_pending: an eligibility exception is open at HQ'
        USING ERRCODE = 'check_violation';
    END IF;
    IF (p_reason_code = 'not_eligible' AND v_eligibility IS DISTINCT FROM 'not_eligible')
       OR (p_reason_code = 'identity_not_confirmed'
           AND v_identity IS DISTINCT FROM 'not_confirmed')
       OR (p_reason_code = 'offer_not_taken_up' AND v_app.status <> 'offer_made') THEN
      RAISE EXCEPTION 'admissions.decision_reason_invalid: the reason does not match the record'
        USING ERRCODE = 'check_violation';
    END IF;
  ELSE
    RAISE EXCEPTION 'admissions.application_status_invalid: not a staff decision'
      USING ERRCODE = 'check_violation';
  END IF;
  IF v_app.status = p_to_status THEN
    RAISE EXCEPTION 'admissions.application_status_invalid: the application is % already', v_app.status
      USING ERRCODE = 'check_violation';
  END IF;
  UPDATE admissions.applications a SET status = p_to_status WHERE a.id = v_app.id;
  INSERT INTO admissions.application_decisions (application_id, from_status, to_status,
                                                reason_code, decided_by, acting_tenant_id)
  VALUES (v_app.id, v_app.status, p_to_status, v_reason, app.person_id(),
          v_app.handling_tenant_id)
  RETURNING id INTO v_id;
  -- Every status decision is told to the applicant (CMS-ADM-04).
  PERFORM admissions.queue_applicant_notice(v_app, 'application_' || p_to_status, v_id);
  RETURN v_id;
END
$fn$;
COMMENT ON FUNCTION admissions.decide_application(uuid, text, text) IS
  'The counsellor starts the review, waitlists or rejects an application with a reason code (CMS-ADM-04; task 27).';

-- Issues an offer (CMS-ADM-04): only while nothing blocks it
-- (admissions.offer_blockers(): a positive eligibility decision and a
-- confirmed identity, Decisions 51), with the gate's authorization (the API
-- runs the gate first, task 16), when no other offer is live. Conditions
-- make it conditional. The application moves to `offer_made`.
CREATE FUNCTION admissions.issue_offer(p_application_id uuid, p_conditions text[],
                                       p_response_days integer,
                                       p_program_authorization_id uuid)
  RETURNS uuid
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_app admissions.applications%ROWTYPE;
  v_conditions text[] := COALESCE(p_conditions, ARRAY[]::text[]);
  v_id uuid;
BEGIN
  v_app := admissions.offers_application(p_application_id);
  PERFORM admissions.assert_offer_counsellor(v_app);
  IF v_app.status NOT IN ('submitted', 'under_review', 'waitlisted', 'offer_made') THEN
    RAISE EXCEPTION 'admissions.application_not_open: an offer needs an open application'
      USING ERRCODE = 'check_violation';
  END IF;
  IF admissions.has_live_offer(v_app.id) THEN
    RAISE EXCEPTION 'admissions.offer_live: the application has a live offer'
      USING ERRCODE = 'check_violation';
  END IF;
  -- Only an eligible applicant whose identity is confirmed gets an offer
  -- (CMS-ADM-04, OPS-03, Decisions 51).
  IF pg_catalog.cardinality(admissions.offer_blockers(v_app.id)) > 0 THEN
    RAISE EXCEPTION 'admissions.offer_blocked: eligibility or identity is not settled'
      USING ERRCODE = 'check_violation';
  END IF;
  IF p_program_authorization_id IS NULL THEN
    RAISE EXCEPTION 'admissions.gate_required: an offer keeps the gate''s authorization'
      USING ERRCODE = 'check_violation';
  END IF;
  IF p_response_days IS NULL OR p_response_days NOT BETWEEN 7 AND 60
     OR pg_catalog.cardinality(v_conditions) > 4
     OR EXISTS (SELECT 1 FROM pg_catalog.unnest(v_conditions) c(code)
                 WHERE c.code IS NULL
                    OR c.code NOT IN ('final_transcript', 'english_test_result',
                                      'qualification_completion', 'original_documents'))
     OR (SELECT pg_catalog.count(DISTINCT c.code) FROM pg_catalog.unnest(v_conditions) c(code))
        <> pg_catalog.cardinality(v_conditions) THEN
    RAISE EXCEPTION 'admissions.offer_invalid: response window or conditions'
      USING ERRCODE = 'check_violation';
  END IF;
  -- Bounded history: at most 5 offers per application.
  IF (SELECT pg_catalog.count(*) FROM admissions.offers o WHERE o.application_id = v_app.id) >= 5 THEN
    RAISE EXCEPTION 'admissions.offer_limit: too many offers for this application'
      USING ERRCODE = 'check_violation';
  END IF;
  INSERT INTO admissions.offers (application_id, kind, response_days, expires_at, issued_by,
                                 issued_for_tenant_id, program_authorization_id)
  VALUES (v_app.id,
          CASE WHEN pg_catalog.cardinality(v_conditions) > 0 THEN 'conditional'
               ELSE 'unconditional' END,
          p_response_days, pg_catalog.now() + pg_catalog.make_interval(days => p_response_days),
          app.person_id(), v_app.handling_tenant_id, p_program_authorization_id)
  RETURNING id INTO v_id;
  INSERT INTO admissions.offer_conditions (offer_id, code)
  SELECT v_id, c.code FROM pg_catalog.unnest(v_conditions) c(code);
  IF v_app.status <> 'offer_made' THEN
    UPDATE admissions.applications a SET status = 'offer_made' WHERE a.id = v_app.id;
  END IF;
  PERFORM admissions.queue_applicant_notice(v_app, 'offer_issued', v_id);
  RETURN v_id;
END
$fn$;
COMMENT ON FUNCTION admissions.issue_offer(uuid, text[], integer, uuid) IS
  'The counsellor issues an offer to an eligible, identity-confirmed applicant with the gate''s authorization (CMS-ADM-04; task 27).';

-- The application an offer belongs to (owner only), or not found.
CREATE FUNCTION admissions.offer_application_id(p_offer_id uuid)
  RETURNS uuid
  LANGUAGE plpgsql
  STABLE
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_application uuid;
BEGIN
  SELECT o.application_id INTO v_application FROM admissions.offers o WHERE o.id = p_offer_id;
  IF v_application IS NULL THEN
    RAISE EXCEPTION 'admissions.offer_not_found: no such offer' USING ERRCODE = 'P0002';
  END IF;
  RETURN v_application;
END
$fn$;
COMMENT ON FUNCTION admissions.offer_application_id(uuid) IS
  'The application of an offer (task 27); owner only.';
REVOKE ALL ON FUNCTION admissions.offer_application_id(uuid) FROM PUBLIC;

-- The counsellor withdraws an issued offer with a reason code (owner
-- decision 2026-12-21); the application stays `offer_made` until the next
-- decision (a new offer, the review, the waitlist or a rejection). An
-- accepted offer is withdrawn only for a condition found failed
-- (`conditions_cannot_be_met`); its application is then rejected for
-- `conditions_not_met`, which the applicant may appeal.
-- TODO(M1-28): refuse once the acceptance has created the student.
CREATE FUNCTION admissions.withdraw_offer(p_offer_id uuid, p_reason_code text)
  RETURNS uuid
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_app admissions.applications%ROWTYPE;
  v_status text;
  v_decision uuid;
BEGIN
  v_app := admissions.offers_application(admissions.offer_application_id(p_offer_id));
  PERFORM admissions.assert_offer_counsellor(v_app);
  SELECT o.status INTO v_status FROM admissions.offers o WHERE o.id = p_offer_id;
  IF v_status IS NULL OR v_status NOT IN ('issued', 'accepted') THEN
    RAISE EXCEPTION 'admissions.offer_not_open: only an issued or accepted offer is withdrawn'
      USING ERRCODE = 'check_violation';
  END IF;
  IF p_reason_code IS NULL
     OR p_reason_code NOT IN ('issued_in_error', 'conditions_cannot_be_met',
                              'programme_cancelled', 'applicant_request') THEN
    RAISE EXCEPTION 'admissions.decision_reason_invalid: not a withdrawal reason'
      USING ERRCODE = 'check_violation';
  END IF;
  IF v_status = 'accepted'
     AND (p_reason_code <> 'conditions_cannot_be_met'
          OR NOT EXISTS (SELECT 1 FROM admissions.offer_conditions c
                          WHERE c.offer_id = p_offer_id AND c.status = 'failed')) THEN
    RAISE EXCEPTION 'admissions.offer_not_open: an accepted offer is withdrawn only for a failed condition'
      USING ERRCODE = 'check_violation';
  END IF;
  UPDATE admissions.offers o
     SET status = 'withdrawn', decided_by = app.person_id(), withdrawal_reason_code = p_reason_code
   WHERE o.id = p_offer_id AND o.status = v_status;
  -- An expiry the worker committed in between (it takes no application lock).
  IF NOT FOUND THEN
    RAISE EXCEPTION 'admissions.offer_not_open: only an issued or accepted offer is withdrawn'
      USING ERRCODE = 'check_violation';
  END IF;
  PERFORM admissions.queue_applicant_notice(v_app, 'offer_withdrawn', p_offer_id);
  IF v_status = 'accepted' THEN
    UPDATE admissions.applications a SET status = 'rejected' WHERE a.id = v_app.id;
    INSERT INTO admissions.application_decisions (application_id, from_status, to_status,
                                                  reason_code, decided_by, acting_tenant_id)
    VALUES (v_app.id, 'accepted', 'rejected', 'conditions_not_met', app.person_id(),
            v_app.handling_tenant_id)
    RETURNING id INTO v_decision;
    PERFORM admissions.queue_applicant_notice(v_app, 'application_rejected', v_decision);
  END IF;
  RETURN p_offer_id;
END
$fn$;
COMMENT ON FUNCTION admissions.withdraw_offer(uuid, text) IS
  'The counsellor withdraws an issued offer with a reason code, or an accepted one for a failed condition (CMS-ADM-04; task 27).';

-- The counsellor finds one pending condition of an issued or accepted offer
-- met or failed: from one of the application's documents (never an
-- identity document) or by video call or post (CMS-ADM-02).
CREATE FUNCTION admissions.decide_offer_condition(p_condition_id uuid, p_status text,
                                                  p_method text, p_document_id uuid)
  RETURNS uuid
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_offer uuid;
  v_app admissions.applications%ROWTYPE;
  v_offer_status text;
  v_kind text;
BEGIN
  SELECT c.offer_id INTO v_offer FROM admissions.offer_conditions c WHERE c.id = p_condition_id;
  IF v_offer IS NULL THEN
    RAISE EXCEPTION 'admissions.offer_not_found: no such condition' USING ERRCODE = 'P0002';
  END IF;
  v_app := admissions.offers_application(admissions.offer_application_id(v_offer));
  PERFORM admissions.assert_offer_counsellor(v_app);
  SELECT o.status INTO v_offer_status FROM admissions.offers o WHERE o.id = v_offer;
  IF v_offer_status IS NULL OR v_offer_status NOT IN ('issued', 'accepted') THEN
    RAISE EXCEPTION 'admissions.offer_not_open: conditions of an ended offer are not decided'
      USING ERRCODE = 'check_violation';
  END IF;
  IF p_status IS NULL OR p_status NOT IN ('met', 'failed')
     OR p_method IS NULL OR p_method NOT IN ('document', 'video_call', 'post')
     OR ((p_method = 'document') <> (p_document_id IS NOT NULL)) THEN
    RAISE EXCEPTION 'admissions.condition_invalid: status, method and document'
      USING ERRCODE = 'check_violation';
  END IF;
  IF p_document_id IS NOT NULL THEN
    SELECT d.kind INTO v_kind FROM admissions.application_documents d
     WHERE d.id = p_document_id AND d.application_id = v_app.id;
    IF v_kind IS NULL OR v_kind = 'id' THEN
      RAISE EXCEPTION 'admissions.condition_invalid: one of the application''s academic documents'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  UPDATE admissions.offer_conditions c
     SET status = p_status, method = p_method, document_id = p_document_id,
         decided_by = app.person_id(), decided_at = pg_catalog.now()
   WHERE c.id = p_condition_id AND c.status = 'pending';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'admissions.condition_decided: a condition is decided once'
      USING ERRCODE = 'check_violation';
  END IF;
  PERFORM admissions.queue_applicant_notice(v_app, 'condition_decided', p_condition_id);
  RETURN p_condition_id;
END
$fn$;
COMMENT ON FUNCTION admissions.decide_offer_condition(uuid, text, text, uuid) IS
  'The counsellor finds an offer condition met or failed, with the method (CMS-ADM-04; task 27).';

-- ---------------------------------------------------------------------------
-- Applicant steps (definers, owner fn_admissions_offers)
-- ---------------------------------------------------------------------------

-- Only the signed-in applicant answers their own issued offer before it
-- expires (CMS-ADM-04, CMS-ADM-05). An acceptance keeps the gate's
-- authorization (the API runs the gate again first) and the application
-- becomes `accepted`; a decline ends it as `declined`, which is final
-- (Decisions 50). Anyone else: not found.
CREATE FUNCTION admissions.respond_to_offer(p_offer_id uuid, p_accept boolean,
                                            p_program_authorization_id uuid)
  RETURNS uuid
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_app admissions.applications%ROWTYPE;
  v_offer admissions.offers%ROWTYPE;
BEGIN
  IF app.person_id() IS NULL THEN
    RAISE EXCEPTION 'admissions.offer_not_found: no such offer' USING ERRCODE = 'P0002';
  END IF;
  v_app := admissions.offers_application(admissions.offer_application_id(p_offer_id));
  IF v_app.person_id IS DISTINCT FROM app.person_id() THEN
    RAISE EXCEPTION 'admissions.offer_not_found: no such offer of yours' USING ERRCODE = 'P0002';
  END IF;
  -- Read without a lock first: the owner's update policy admits issued
  -- offers only, so a locking read would hide an answered one.
  SELECT o.* INTO v_offer FROM admissions.offers o WHERE o.id = p_offer_id;
  IF v_offer.status IS DISTINCT FROM 'issued' OR v_app.status <> 'offer_made' THEN
    RAISE EXCEPTION 'admissions.offer_not_open: the offer is no longer open'
      USING ERRCODE = 'check_violation';
  END IF;
  -- The statement clock: an acceptance that waited for a lock past the
  -- window is refused (security review of task 27).
  IF v_offer.expires_at <= pg_catalog.clock_timestamp() THEN
    RAISE EXCEPTION 'admissions.offer_expired: the response window has passed'
      USING ERRCODE = 'check_violation';
  END IF;
  IF p_accept IS NULL THEN
    RAISE EXCEPTION 'admissions.offer_invalid: accept or decline' USING ERRCODE = 'check_violation';
  END IF;
  IF p_accept THEN
    IF p_program_authorization_id IS NULL THEN
      RAISE EXCEPTION 'admissions.gate_required: an acceptance keeps the gate''s authorization'
        USING ERRCODE = 'check_violation';
    END IF;
    UPDATE admissions.offers o
       SET status = 'accepted', decided_by = app.person_id(),
           accepted_authorization_id = p_program_authorization_id
     WHERE o.id = p_offer_id AND o.status = 'issued';
    IF NOT FOUND THEN
      RAISE EXCEPTION 'admissions.offer_not_open: the offer is no longer open'
        USING ERRCODE = 'check_violation';
    END IF;
    UPDATE admissions.applications a SET status = 'accepted' WHERE a.id = v_app.id;
    PERFORM admissions.queue_applicant_notice(v_app, 'offer_accepted', p_offer_id);
  ELSE
    UPDATE admissions.offers o SET status = 'declined', decided_by = app.person_id()
     WHERE o.id = p_offer_id AND o.status = 'issued';
    IF NOT FOUND THEN
      RAISE EXCEPTION 'admissions.offer_not_open: the offer is no longer open'
        USING ERRCODE = 'check_violation';
    END IF;
    UPDATE admissions.applications a SET status = 'declined' WHERE a.id = v_app.id;
    PERFORM admissions.queue_applicant_notice(v_app, 'offer_declined', p_offer_id);
  END IF;
  RETURN p_offer_id;
END
$fn$;
COMMENT ON FUNCTION admissions.respond_to_offer(uuid, boolean, uuid) IS
  'The applicant accepts (with the gate''s authorization) or declines their own issued offer before it expires (CMS-ADM-04; task 27).';

-- The applicant appeals a rejection (CMS-ADM-04, Decisions 50): once per
-- rejection, within 30 days of it, with a grounds code.
CREATE FUNCTION admissions.file_appeal(p_application_id uuid, p_grounds_code text)
  RETURNS uuid
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_app admissions.applications%ROWTYPE;
  v_decision admissions.application_decisions%ROWTYPE;
  v_id uuid;
BEGIN
  IF app.person_id() IS NULL THEN
    RAISE EXCEPTION 'admissions.application_not_found: no application' USING ERRCODE = 'P0002';
  END IF;
  v_app := admissions.offers_application(p_application_id);
  IF v_app.person_id IS DISTINCT FROM app.person_id() THEN
    RAISE EXCEPTION 'admissions.application_not_found: no such application of yours'
      USING ERRCODE = 'P0002';
  END IF;
  IF v_app.status <> 'rejected' THEN
    RAISE EXCEPTION 'admissions.appeal_not_open: only a rejection is appealed'
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT d.* INTO v_decision FROM admissions.application_decisions d
   WHERE d.application_id = v_app.id
   ORDER BY d.created_at DESC, d.id DESC LIMIT 1;
  IF NOT FOUND OR v_decision.to_status <> 'rejected' THEN
    RAISE EXCEPTION 'admissions.appeal_not_open: no rejection to appeal'
      USING ERRCODE = 'check_violation';
  END IF;
  IF v_decision.created_at <= pg_catalog.now() - interval '30 days' THEN
    RAISE EXCEPTION 'admissions.appeal_window_closed: appeals within 30 days of the rejection'
      USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (SELECT 1 FROM admissions.decision_appeals p WHERE p.decision_id = v_decision.id) THEN
    RAISE EXCEPTION 'admissions.appeal_exists: this rejection was appealed already'
      USING ERRCODE = 'check_violation';
  END IF;
  IF p_grounds_code IS NULL
     OR p_grounds_code NOT IN ('decision_error', 'new_evidence', 'procedure_not_followed',
                               'personal_circumstances') THEN
    RAISE EXCEPTION 'admissions.appeal_invalid: not appeal grounds'
      USING ERRCODE = 'check_violation';
  END IF;
  INSERT INTO admissions.decision_appeals (application_id, decision_id, grounds_code, filed_by)
  VALUES (v_app.id, v_decision.id, p_grounds_code, app.person_id())
  RETURNING id INTO v_id;
  PERFORM admissions.queue_applicant_notice(v_app, 'appeal_received', v_id);
  RETURN v_id;
END
$fn$;
COMMENT ON FUNCTION admissions.file_appeal(uuid, text) IS
  'The applicant appeals a rejection once, within 30 days, with a grounds code (CMS-ADM-04; Decisions 50; task 27).';

-- ---------------------------------------------------------------------------
-- HQ step (definer, owner fn_admissions_offers)
-- ---------------------------------------------------------------------------

-- An HQ admissions officer (`admissions.appeal.decide` on HQ, Q-16) upholds
-- or dismisses an open appeal, never one who took any earlier decision on
-- the application (Decisions 50: a different person from the original
-- decider; here, from every decider of its record) and never the
-- applicant. Upheld: the application returns to review. An eligibility
-- appeal (the appealed rejection was for `not_eligible`, still the latest
-- eligibility outcome) sets the eligibility aside, so it needs two
-- different officers as an exception does (owner decision 2026-12-24): the
-- first approval is recorded (`first_upheld`), the second completes it and
-- records `appeal_upheld` on the eligibility chain with the gate's
-- authorization; a foreign credential still waits for the equivalence
-- workflow (CMS-ADM-06). Either officer may dismiss it.
CREATE FUNCTION admissions.decide_appeal(p_appeal_id uuid, p_uphold boolean, p_reason_code text,
                                         p_program_authorization_id uuid)
  RETURNS uuid
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
  v_application uuid;
  v_app admissions.applications%ROWTYPE;
  v_appeal admissions.decision_appeals%ROWTYPE;
  v_rejection_reason text;
  v_eligibility text;
  v_eligibility_appeal boolean;
BEGIN
  SELECT p.application_id INTO v_application FROM admissions.decision_appeals p
   WHERE p.id = p_appeal_id;
  IF v_application IS NULL THEN
    RAISE EXCEPTION 'admissions.appeal_not_found: no such appeal' USING ERRCODE = 'P0002';
  END IF;
  v_app := admissions.offers_application(v_application);
  IF v_me IS NULL OR NOT (app.hq_tenant_id() = ANY (app.tenant_ids())) THEN
    RAISE EXCEPTION 'admissions.appeal_not_found: HQ is not in the caller''s scope'
      USING ERRCODE = 'P0002';
  END IF;
  IF NOT core.caller_holds_offer_permission(app.hq_tenant_id(), 'admissions.appeal.decide') THEN
    RAISE EXCEPTION 'admissions.permission_denied: an HQ admissions officer decides appeals'
      USING ERRCODE = '42501';
  END IF;
  IF v_app.person_id = v_me THEN
    RAISE EXCEPTION 'admissions.offer_self_decision: never on one''s own application'
      USING ERRCODE = '42501';
  END IF;
  -- Independence (Decisions 50): nobody who decided anything on this
  -- application's record decides its appeal.
  IF EXISTS (SELECT 1 FROM admissions.application_decisions d
              WHERE d.application_id = v_app.id AND d.decided_by = v_me)
     OR EXISTS (SELECT 1 FROM admissions.eligibility_decisions d
                 WHERE d.application_id = v_app.id AND d.decided_by = v_me)
     OR EXISTS (SELECT 1 FROM admissions.eligibility_checks c
                 WHERE c.application_id = v_app.id AND c.recorded_by = v_me)
     OR EXISTS (SELECT 1 FROM admissions.identity_confirmations c
                 WHERE c.application_id = v_app.id AND c.confirmed_by = v_me)
     OR EXISTS (SELECT 1 FROM admissions.offers o
                 WHERE o.application_id = v_app.id
                   AND (o.issued_by = v_me OR o.decided_by = v_me))
     OR EXISTS (SELECT 1 FROM admissions.offer_conditions c
                  JOIN admissions.offers o ON o.id = c.offer_id
                 WHERE o.application_id = v_app.id AND c.decided_by = v_me)
     -- An earlier appeal of the same application (its first approval or
     -- its decision); this appeal's own first approval is checked below.
     OR EXISTS (SELECT 1 FROM admissions.decision_appeals p
                 WHERE p.application_id = v_app.id AND p.id <> p_appeal_id
                   AND (p.first_upheld_by = v_me OR p.decided_by = v_me)) THEN
    RAISE EXCEPTION 'admissions.appeal_independence_required: a person with no earlier decision on the application decides the appeal'
      USING ERRCODE = '42501';
  END IF;
  -- The application lock (key 33) serialises the decisions of one appeal.
  SELECT p.* INTO v_appeal FROM admissions.decision_appeals p WHERE p.id = p_appeal_id;
  IF v_appeal.status IS NULL OR v_appeal.status NOT IN ('submitted', 'first_upheld') THEN
    RAISE EXCEPTION 'admissions.appeal_decided: an appeal is decided once'
      USING ERRCODE = 'check_violation';
  END IF;
  IF p_uphold IS NULL OR p_reason_code IS NULL
     OR (p_uphold AND p_reason_code NOT IN ('decision_error_found', 'new_evidence_accepted',
                                            'procedure_not_followed'))
     OR (NOT p_uphold AND p_reason_code NOT IN ('decision_stands', 'grounds_not_shown')) THEN
    RAISE EXCEPTION 'admissions.decision_reason_invalid: not an appeal outcome reason'
      USING ERRCODE = 'check_violation';
  END IF;
  -- The first approver never completes the uphold; either officer may
  -- dismiss (owner decision 2026-12-24 pattern).
  IF p_uphold AND v_appeal.first_upheld_by = v_me THEN
    RAISE EXCEPTION 'admissions.appeal_second_officer_required: a second, different officer completes the decision'
      USING ERRCODE = '42501';
  END IF;
  IF p_uphold THEN
    IF v_app.status <> 'rejected' THEN
      RAISE EXCEPTION 'admissions.appeal_not_open: the application is no longer rejected'
        USING ERRCODE = 'check_violation';
    END IF;
    -- An eligibility appeal only when the appealed rejection itself was for
    -- not_eligible (security and domain reviews of task 27).
    SELECT d.reason_code INTO v_rejection_reason FROM admissions.application_decisions d
     WHERE d.id = v_appeal.decision_id;
    SELECT d.outcome INTO v_eligibility FROM admissions.eligibility_decisions d
     WHERE d.application_id = v_app.id ORDER BY d.sequence_no DESC LIMIT 1;
    v_eligibility_appeal := v_rejection_reason = 'not_eligible'
      AND v_eligibility IS NOT DISTINCT FROM 'not_eligible';
    IF v_eligibility_appeal THEN
      -- An appeal never skips the equivalence workflow (CMS-ADM-06,
      -- Decisions 21; the foreign credential is sticky, task 26).
      IF EXISTS (SELECT 1 FROM admissions.eligibility_checks c
                  WHERE c.application_id = v_app.id AND c.finding = 'foreign_credential') THEN
        RAISE EXCEPTION 'admissions.equivalence_required: a foreign credential needs an approved equivalence decision'
          USING ERRCODE = 'check_violation';
      END IF;
      IF v_appeal.status = 'submitted' THEN
        -- The first of two officers (owner decision 2026-12-24).
        UPDATE admissions.decision_appeals p
           SET status = 'first_upheld', first_upheld_by = v_me,
               first_upheld_reason_code = p_reason_code
         WHERE p.id = p_appeal_id AND p.status = 'submitted';
        RETURN p_appeal_id;
      END IF;
      IF p_program_authorization_id IS NULL THEN
        RAISE EXCEPTION 'admissions.gate_required: an upheld eligibility appeal keeps the gate''s authorization'
          USING ERRCODE = 'check_violation';
      END IF;
      -- The eligibility guard keeps the chain: appeal_upheld only after a
      -- not_eligible, only from this owner, nothing after it.
      INSERT INTO admissions.eligibility_decisions (application_id, sequence_no, rule_version_id,
                                                    outcome, decided_by_kind, decided_by,
                                                    acting_tenant_id, reason_code,
                                                    program_authorization_id)
      VALUES (v_app.id, 2, '00000000-0000-0000-0000-000000000000', 'appeal_upheld', 'person',
              v_me, app.hq_tenant_id(), 'appeal_upheld', p_program_authorization_id);
    ELSIF v_appeal.status = 'first_upheld' THEN
      -- The record changed since the first approval: it no longer sets the
      -- eligibility aside, so the first approval does not count.
      RAISE EXCEPTION 'admissions.appeal_not_open: the record changed since the first approval'
        USING ERRCODE = 'check_violation';
    END IF;
    UPDATE admissions.applications a SET status = 'under_review' WHERE a.id = v_app.id;
    INSERT INTO admissions.application_decisions (application_id, from_status, to_status,
                                                  reason_code, decided_by, acting_tenant_id)
    VALUES (v_app.id, 'rejected', 'under_review', 'appeal_upheld', v_me, app.hq_tenant_id());
  END IF;
  UPDATE admissions.decision_appeals p
     SET status = CASE WHEN p_uphold THEN 'upheld' ELSE 'dismissed' END,
         decided_by = v_me, decided_at = pg_catalog.now(), outcome_reason_code = p_reason_code
   WHERE p.id = p_appeal_id AND p.status IN ('submitted', 'first_upheld');
  IF NOT FOUND THEN
    RAISE EXCEPTION 'admissions.appeal_decided: an appeal is decided once'
      USING ERRCODE = 'check_violation';
  END IF;
  PERFORM admissions.queue_applicant_notice(
    v_app, CASE WHEN p_uphold THEN 'appeal_upheld' ELSE 'appeal_dismissed' END, p_appeal_id);
  RETURN p_appeal_id;
END
$fn$;
COMMENT ON FUNCTION admissions.decide_appeal(uuid, boolean, text, uuid) IS
  'An independent HQ admissions officer upholds or dismisses an appeal of a rejection; an eligibility appeal is upheld by two different officers (CMS-ADM-04, Q-16, Decisions 50; task 27).';

-- ---------------------------------------------------------------------------
-- Worker steps (definers, owner fn_admissions_offers)
-- ---------------------------------------------------------------------------

-- Expires issued offers whose response window has passed, oldest first, at
-- most p_limit per call; an offer an acceptance is holding is skipped and
-- taken by the next run (it then finds it answered). The application stays
-- `offer_made` until the counsellor's next decision. Returns the expired
-- offers, for the worker's audit events.
CREATE FUNCTION admissions.expire_offers(p_limit integer)
  RETURNS TABLE (offer_id uuid, application_id uuid)
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_offer record;
  v_app admissions.applications%ROWTYPE;
BEGIN
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 500 THEN
    RAISE EXCEPTION 'admissions.expiry_limit: the batch size is 1 to 500'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  FOR v_offer IN
    SELECT o.id, o.application_id FROM admissions.offers o
     WHERE o.status = 'issued' AND o.expires_at <= pg_catalog.now()
     ORDER BY o.expires_at, o.id
     LIMIT p_limit
     FOR UPDATE SKIP LOCKED
  LOOP
    UPDATE admissions.offers o SET status = 'expired' WHERE o.id = v_offer.id;
    SELECT a.* INTO v_app FROM admissions.applications a WHERE a.id = v_offer.application_id;
    PERFORM admissions.queue_applicant_notice(v_app, 'offer_expired', v_offer.id);
    offer_id := v_offer.id;
    application_id := v_offer.application_id;
    RETURN NEXT;
  END LOOP;
END
$fn$;
COMMENT ON FUNCTION admissions.expire_offers(integer) IS
  'The worker expires issued offers past their response window (CMS-ADM-04; task 27).';

-- The notices still to publish, oldest first (the worker's work list).
CREATE FUNCTION admissions.pending_applicant_notices(p_limit integer)
  RETURNS TABLE (notice_id uuid, tenant_id uuid, kind text)
  LANGUAGE plpgsql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 500 THEN
    RAISE EXCEPTION 'admissions.notice_limit: the batch size is 1 to 500'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  RETURN QUERY
    SELECT n.id, n.tenant_id, n.kind FROM admissions.applicant_notices n
     WHERE n.published_at IS NULL
     ORDER BY n.created_at, n.id
     LIMIT p_limit;
END
$fn$;
COMMENT ON FUNCTION admissions.pending_applicant_notices(integer) IS
  'Applicant notices not yet published to the core outbox, oldest first (task 27).';

-- Marks one notice published, after its outbox event committed (a crash in
-- between publishes it again; the delivery key sends it once).
CREATE FUNCTION admissions.mark_applicant_notice_published(p_notice_id uuid)
  RETURNS void
  LANGUAGE sql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
  UPDATE admissions.applicant_notices n SET published_at = pg_catalog.now()
   WHERE n.id = p_notice_id AND n.published_at IS NULL
$fn$;
COMMENT ON FUNCTION admissions.mark_applicant_notice_published(uuid) IS
  'Marks an applicant notice published to the core outbox (task 27).';

-- One notice as the notification trigger re-reads it (IDs and codes only),
-- in a transaction whose scope holds the notice's tenant (the event's).
CREATE FUNCTION admissions.applicant_notice(p_notice_id uuid)
  RETURNS TABLE (notice_id uuid, tenant_id uuid, kind text, person_id uuid,
                 application_id uuid, application_number text)
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
  SELECT n.id, n.tenant_id, n.kind, n.person_id, n.application_id, a.application_number
    FROM admissions.applicant_notices n
    JOIN admissions.applications a ON a.id = n.application_id
   WHERE n.id = p_notice_id
     AND n.tenant_id = ANY (app.tenant_ids())
$fn$;
COMMENT ON FUNCTION admissions.applicant_notice(uuid) IS
  'One applicant notice for its notification job, on the notice''s tenant (task 27).';

-- ---------------------------------------------------------------------------
-- Grants (they must match apps/api/src/platform/db/checks/rls-manifest.ts)
-- ---------------------------------------------------------------------------

GRANT SELECT ON admissions.application_decisions, admissions.offers, admissions.offer_conditions,
  admissions.decision_appeals TO app_api, app_api_hq;

GRANT USAGE ON SCHEMA admissions TO fn_admissions_offers;
GRANT USAGE ON SCHEMA app TO fn_admissions_offers;
GRANT EXECUTE ON FUNCTION app.person_id(), app.tenant_ids(), app.hq_tenant_id(), app.uuidv7()
  TO fn_admissions_offers;
GRANT SELECT ON admissions.application_decisions, admissions.offers, admissions.offer_conditions,
  admissions.decision_appeals, admissions.applicant_notices, admissions.applications,
  admissions.application_documents, admissions.eligibility_checks,
  admissions.eligibility_decisions, admissions.identity_confirmations
  TO fn_admissions_offers;
GRANT INSERT (application_id, from_status, to_status, reason_code, decided_by, acting_tenant_id)
  ON admissions.application_decisions TO fn_admissions_offers;
GRANT INSERT (application_id, kind, response_days, expires_at, issued_by, issued_for_tenant_id,
              program_authorization_id),
      UPDATE (status, decided_by, withdrawal_reason_code, accepted_authorization_id)
  ON admissions.offers TO fn_admissions_offers;
GRANT INSERT (offer_id, code),
      UPDATE (status, method, document_id, decided_by, decided_at)
  ON admissions.offer_conditions TO fn_admissions_offers;
GRANT INSERT (application_id, decision_id, grounds_code, filed_by),
      UPDATE (status, decided_by, decided_at, outcome_reason_code, first_upheld_by,
              first_upheld_reason_code)
  ON admissions.decision_appeals TO fn_admissions_offers;
GRANT INSERT (application_id, tenant_id, person_id, kind, subject_id), UPDATE (published_at)
  ON admissions.applicant_notices TO fn_admissions_offers;
GRANT UPDATE (status) ON admissions.applications TO fn_admissions_offers;
GRANT INSERT (application_id, sequence_no, rule_version_id, outcome, decided_by_kind, decided_by,
              acting_tenant_id, reason_code, program_authorization_id)
  ON admissions.eligibility_decisions TO fn_admissions_offers;
GRANT INSERT (tenant_id, entity_type, entity_id, from_status, to_status, reason_code, actor_type,
              actor_id)
  ON admissions.status_history TO fn_admissions_offers;
GRANT SELECT (id, country_code, delivery_mode) ON admissions.catalog_entries
  TO fn_admissions_offers;

REVOKE ALL ON FUNCTION admissions.application_gate_facts(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION admissions.decide_application(uuid, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION admissions.issue_offer(uuid, text[], integer, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION admissions.withdraw_offer(uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION admissions.decide_offer_condition(uuid, text, text, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION admissions.respond_to_offer(uuid, boolean, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION admissions.file_appeal(uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION admissions.decide_appeal(uuid, boolean, text, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION admissions.expire_offers(integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION admissions.pending_applicant_notices(integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION admissions.mark_applicant_notice_published(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION admissions.applicant_notice(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION admissions.application_gate_facts(uuid),
  admissions.decide_application(uuid, text, text),
  admissions.issue_offer(uuid, text[], integer, uuid),
  admissions.withdraw_offer(uuid, text),
  admissions.decide_offer_condition(uuid, text, text, uuid),
  admissions.respond_to_offer(uuid, boolean, uuid),
  admissions.file_appeal(uuid, text),
  admissions.decide_appeal(uuid, boolean, text, uuid) TO app_api;
GRANT EXECUTE ON FUNCTION admissions.expire_offers(integer),
  admissions.pending_applicant_notices(integer),
  admissions.mark_applicant_notice_published(uuid),
  admissions.applicant_notice(uuid) TO app_worker;
-- The offer blockers (task 26, an invoker function) run inside issue_offer().
GRANT EXECUTE ON FUNCTION admissions.offer_blockers(uuid) TO fn_admissions_offers;

-- Hand-overs. ALTER ... OWNER TO needs CREATE on the schema for the new
-- owner; granted only for the hand-over and revoked right after. The
-- owner-only helpers move too, so the definers call them as their owner.
GRANT CREATE ON SCHEMA admissions TO fn_admissions_offers;
ALTER FUNCTION admissions.record_offer_status() OWNER TO fn_admissions_offers;
ALTER FUNCTION admissions.offers_application(uuid) OWNER TO fn_admissions_offers;
ALTER FUNCTION admissions.assert_offer_counsellor(admissions.applications)
  OWNER TO fn_admissions_offers;
ALTER FUNCTION admissions.has_live_offer(uuid) OWNER TO fn_admissions_offers;
ALTER FUNCTION admissions.queue_applicant_notice(admissions.applications, text, uuid)
  OWNER TO fn_admissions_offers;
ALTER FUNCTION admissions.offer_application_id(uuid) OWNER TO fn_admissions_offers;
ALTER FUNCTION admissions.application_gate_facts(uuid) OWNER TO fn_admissions_offers;
ALTER FUNCTION admissions.decide_application(uuid, text, text) OWNER TO fn_admissions_offers;
ALTER FUNCTION admissions.issue_offer(uuid, text[], integer, uuid) OWNER TO fn_admissions_offers;
ALTER FUNCTION admissions.withdraw_offer(uuid, text) OWNER TO fn_admissions_offers;
ALTER FUNCTION admissions.decide_offer_condition(uuid, text, text, uuid)
  OWNER TO fn_admissions_offers;
ALTER FUNCTION admissions.respond_to_offer(uuid, boolean, uuid) OWNER TO fn_admissions_offers;
ALTER FUNCTION admissions.file_appeal(uuid, text) OWNER TO fn_admissions_offers;
ALTER FUNCTION admissions.decide_appeal(uuid, boolean, text, uuid) OWNER TO fn_admissions_offers;
ALTER FUNCTION admissions.expire_offers(integer) OWNER TO fn_admissions_offers;
ALTER FUNCTION admissions.pending_applicant_notices(integer) OWNER TO fn_admissions_offers;
ALTER FUNCTION admissions.mark_applicant_notice_published(uuid) OWNER TO fn_admissions_offers;
ALTER FUNCTION admissions.applicant_notice(uuid) OWNER TO fn_admissions_offers;
REVOKE CREATE ON SCHEMA admissions FROM fn_admissions_offers;
