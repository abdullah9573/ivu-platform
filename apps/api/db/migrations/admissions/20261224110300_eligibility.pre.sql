-- Eligibility decisions, their checks and identity confirmations
-- (Milestone 1 task 26; SRS CMS-ADM-02, CMS-ADM-03, CMS-ADM-06, OPS-03;
-- milestone Q-16, Decisions 17, 21 and 51; data model 2.6; database design
-- D2 kind H, D3, D8, D9; decision log 2026-12-24).
--
-- Who decides (Q-16, OPS-03; AGENTS.md section 4 "AI proposes, services
-- decide"; no AI in this milestone):
--   1. The franchise counsellor of the handling tenant verifies each check
--      of the rule in force (curriculum.eligibility_rule_versions, HQ's
--      approved rule): from an uploaded document of the check's evidence
--      kind, or in a video call or by post (the accessible alternative,
--      CMS-ADM-02); each finding is a new row, the latest per check counts.
--   2. The rule decides first: admissions.evaluate_eligibility() computes
--      the outcome in the database from those findings (every check met:
--      eligible; any not met or borderline: not_eligible). Nobody writes
--      `eligible` by hand, so a franchise cannot override `not_eligible`.
--      A foreign credential is never decided here: it waits for the
--      approved equivalence workflow (CMS-ADM-06, Decisions 21, task 56),
--      and once recorded the application takes no further finding (sticky).
--   3. After a rule's `not_eligible`, the counsellor may request an
--      exception (a reason code); only HQ admissions officers
--      (`admissions.eligibility_exception.decide` on HQ) decide it: two
--      different officers approve it (exception_first_approval, then
--      exception_approved; owner decision 2026-12-24), and either refuses
--      it (a person's not_eligible); never the requester. Every decision
--      carries a reason code. Any other step is refused: the chain is
--      final (appeals are task 27).
--   4. The HQ admissions officer (`admissions.identity.confirm`) confirms the
--      applicant's identity by document check, video call or in person,
--      with the method (Decisions 51); an offer needs it
--      (admissions.offer_blockers(), for task 27).
--
-- admissions.eligibility_checks, eligibility_decisions and
-- identity_confirmations are kind H children of applications: append-only
-- (D8), readable by whoever may read the application (its policies), and
-- written only by the definers below (owner fn_admissions_eligibility),
-- which check the caller's permission again in the database
-- (core.caller_holds_admissions_permission()), never trust a person or a
-- tenant from a parameter, and serialise the writes of one application
-- under advisory key 33 (keyed class 73868533, hashtext(application id)).
--
-- Staff documents: admissions.staff_document_file() answers the stored
-- object of one document of an application to the counsellor of the
-- handling tenant or, for an open application with an exception request,
-- the HQ exception officer (academic evidence), and only to the HQ identity
-- officer while the application is open (identity documents, the audited
-- reader that task 24 left for this task); the file must be the applicant's own clean
-- upload of the document's purpose. The API audits every download.
--
-- Squawk: sequence numbers are small bounded integers, not keys.
-- squawk-ignore-file prefer-bigint-over-int
--
-- migration-safety: allow AUDIT_SCHEMA -- reason: the text gate reads `BEFORE TRUNCATE ON` and the functions' `SELECT ... INTO` as unqualified DML or TRUNCATE in a file whose functions set search_path; every table is schema-qualified and nothing touches the audit schema
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: definers owned by the NOLOGIN fn_admissions_eligibility (D3), executable only by app_api as FUNCTION_GRANTS lists; exact grants of the RLS manifest entries; an exact column read grant on core.files for the staff document reader (the applicant uploads on the HQ tenant only)

-- ---------------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------------

CREATE TABLE admissions.eligibility_checks (
  id uuid PRIMARY KEY DEFAULT app.uuidv7(),
  application_id uuid NOT NULL REFERENCES admissions.applications (id),
  -- The rule version the check belongs to (curriculum, loose) and its code.
  rule_version_id uuid NOT NULL,
  check_code text NOT NULL
    CONSTRAINT eligibility_checks_code_format CHECK (check_code ~ '^[a-z][a-z0-9_]{0,39}$'),
  finding text NOT NULL CONSTRAINT eligibility_checks_finding_known
    CHECK (finding IN ('met', 'not_met', 'borderline', 'foreign_credential')),
  -- From an uploaded document (named), or the accessible alternative: a
  -- video call or documents sent by post (CMS-ADM-02, Decisions 17).
  method text NOT NULL CONSTRAINT eligibility_checks_method_known
    CHECK (method IN ('document', 'video_call', 'post')),
  document_id uuid REFERENCES admissions.application_documents (id),
  -- The counsellor, and the tenant whose role they used (the handling one).
  recorded_by uuid NOT NULL,
  recorded_for_tenant_id uuid NOT NULL,
  -- The statement clock, so later findings in one transaction sort later.
  created_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  CONSTRAINT eligibility_checks_document_method
    CHECK ((method = 'document') = (document_id IS NOT NULL))
);
COMMENT ON TABLE admissions.eligibility_checks IS
  'Counsellor findings per check of the eligibility rule (CMS-ADM-02/03; task 26): append-only, the latest per check counts.';
COMMENT ON COLUMN admissions.eligibility_checks.id IS 'class=internal';
COMMENT ON COLUMN admissions.eligibility_checks.application_id IS 'class=internal';
COMMENT ON COLUMN admissions.eligibility_checks.rule_version_id IS 'class=internal';
COMMENT ON COLUMN admissions.eligibility_checks.check_code IS 'class=internal';
COMMENT ON COLUMN admissions.eligibility_checks.finding IS 'class=confidential';
COMMENT ON COLUMN admissions.eligibility_checks.method IS 'class=internal';
COMMENT ON COLUMN admissions.eligibility_checks.document_id IS 'class=internal';
COMMENT ON COLUMN admissions.eligibility_checks.recorded_by IS 'class=internal';
COMMENT ON COLUMN admissions.eligibility_checks.recorded_for_tenant_id IS 'class=internal';
COMMENT ON COLUMN admissions.eligibility_checks.created_at IS 'class=internal';
CREATE INDEX eligibility_checks_application_idx
  ON admissions.eligibility_checks (application_id, created_at);
CREATE INDEX eligibility_checks_document_idx
  ON admissions.eligibility_checks (document_id) WHERE document_id IS NOT NULL;

CREATE TABLE admissions.eligibility_decisions (
  id uuid PRIMARY KEY DEFAULT app.uuidv7(),
  application_id uuid NOT NULL REFERENCES admissions.applications (id),
  -- The decision's place in the application's chain, and the one before it.
  sequence_no integer NOT NULL
    CONSTRAINT eligibility_decisions_sequence_positive CHECK (sequence_no >= 1),
  follows_decision_id uuid REFERENCES admissions.eligibility_decisions (id),
  -- The rule version that decided first (curriculum, loose); repeated on
  -- the exception steps that follow it.
  rule_version_id uuid NOT NULL,
  outcome text NOT NULL CONSTRAINT eligibility_decisions_outcome_known
    CHECK (outcome IN ('eligible', 'not_eligible', 'exception_requested',
                       'exception_first_approval', 'exception_approved')),
  decided_by_kind text NOT NULL CONSTRAINT eligibility_decisions_kind_known
    CHECK (decided_by_kind IN ('rule', 'person')),
  -- The person who ran the rule or decided, and the tenant whose role they
  -- used (the handling tenant for the counsellor, HQ for the officer).
  decided_by uuid NOT NULL,
  acting_tenant_id uuid NOT NULL,
  reason_code text NOT NULL
    CONSTRAINT eligibility_decisions_reason_format CHECK (reason_code ~ '^[a-z][a-z0-9_]{0,63}$'),
  -- The program authorization the enrollment gate allowed (task 16; kept
  -- with every positive decision, REG-02).
  program_authorization_id uuid,
  -- The findings a rule decision used (eligibility_checks ids).
  check_ids uuid[],
  created_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  CONSTRAINT eligibility_decisions_sequence_unique UNIQUE (application_id, sequence_no),
  CONSTRAINT eligibility_decisions_chain CHECK ((sequence_no = 1) = (follows_decision_id IS NULL)),
  -- The rule decides eligible or not eligible; a person only steps an
  -- exception (request, approval, or refusal as a person's not_eligible),
  -- never first.
  CONSTRAINT eligibility_decisions_kind_outcome CHECK (
    (decided_by_kind = 'rule' AND outcome IN ('eligible', 'not_eligible') AND sequence_no = 1
     AND check_ids IS NOT NULL)
    OR (decided_by_kind = 'person'
        AND outcome IN ('exception_requested', 'exception_first_approval', 'exception_approved',
                        'not_eligible')
        AND sequence_no > 1 AND check_ids IS NULL)),
  CONSTRAINT eligibility_decisions_positive_authorized CHECK (
    (outcome IN ('eligible', 'exception_approved')) = (program_authorization_id IS NOT NULL))
);
COMMENT ON TABLE admissions.eligibility_decisions IS
  'Append-only eligibility decisions (CMS-ADM-03, OPS-03; task 26): the rule first, exceptions only by HQ; never AI.';
COMMENT ON COLUMN admissions.eligibility_decisions.id IS 'class=internal';
COMMENT ON COLUMN admissions.eligibility_decisions.application_id IS 'class=internal';
COMMENT ON COLUMN admissions.eligibility_decisions.sequence_no IS 'class=internal';
COMMENT ON COLUMN admissions.eligibility_decisions.follows_decision_id IS 'class=internal';
COMMENT ON COLUMN admissions.eligibility_decisions.rule_version_id IS 'class=internal';
COMMENT ON COLUMN admissions.eligibility_decisions.outcome IS 'class=confidential';
COMMENT ON COLUMN admissions.eligibility_decisions.decided_by_kind IS 'class=internal';
COMMENT ON COLUMN admissions.eligibility_decisions.decided_by IS 'class=internal';
COMMENT ON COLUMN admissions.eligibility_decisions.acting_tenant_id IS 'class=internal';
COMMENT ON COLUMN admissions.eligibility_decisions.reason_code IS 'class=confidential';
COMMENT ON COLUMN admissions.eligibility_decisions.program_authorization_id IS 'class=internal';
COMMENT ON COLUMN admissions.eligibility_decisions.check_ids IS 'class=internal';
COMMENT ON COLUMN admissions.eligibility_decisions.created_at IS 'class=internal';
-- The HQ queue of open exception requests reads the latest decision of
-- each application through the sequence.
CREATE INDEX eligibility_decisions_outcome_idx
  ON admissions.eligibility_decisions (outcome, application_id);
CREATE INDEX eligibility_decisions_follows_idx
  ON admissions.eligibility_decisions (follows_decision_id) WHERE follows_decision_id IS NOT NULL;

CREATE TABLE admissions.identity_confirmations (
  id uuid PRIMARY KEY DEFAULT app.uuidv7(),
  application_id uuid NOT NULL REFERENCES admissions.applications (id),
  method text NOT NULL CONSTRAINT identity_confirmations_method_known
    CHECK (method IN ('document_check', 'video_call', 'in_person')),
  result text NOT NULL CONSTRAINT identity_confirmations_result_known
    CHECK (result IN ('confirmed', 'not_confirmed')),
  -- A negative result says why (a code, never free text).
  reason_code text CONSTRAINT identity_confirmations_reason_known CHECK (reason_code IN (
    'document_mismatch', 'document_unreadable', 'applicant_unavailable', 'other_concern')),
  -- The identity document checked (kind `id`), for a document check.
  document_id uuid REFERENCES admissions.application_documents (id),
  confirmed_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  CONSTRAINT identity_confirmations_document_method
    CHECK ((method = 'document_check') = (document_id IS NOT NULL)),
  CONSTRAINT identity_confirmations_reason_result
    CHECK ((result = 'not_confirmed') = (reason_code IS NOT NULL))
);
COMMENT ON TABLE admissions.identity_confirmations IS
  'Append-only identity confirmations by the HQ admissions officer, with the method (CMS-ADM-02, Decisions 51; task 26).';
COMMENT ON COLUMN admissions.identity_confirmations.id IS 'class=internal';
COMMENT ON COLUMN admissions.identity_confirmations.application_id IS 'class=internal';
COMMENT ON COLUMN admissions.identity_confirmations.method IS 'class=internal';
COMMENT ON COLUMN admissions.identity_confirmations.result IS 'class=confidential';
COMMENT ON COLUMN admissions.identity_confirmations.reason_code IS 'class=confidential';
COMMENT ON COLUMN admissions.identity_confirmations.document_id IS 'class=internal';
COMMENT ON COLUMN admissions.identity_confirmations.confirmed_by IS 'class=internal';
COMMENT ON COLUMN admissions.identity_confirmations.created_at IS 'class=internal';
CREATE INDEX identity_confirmations_application_idx
  ON admissions.identity_confirmations (application_id, created_at);
CREATE INDEX identity_confirmations_document_idx
  ON admissions.identity_confirmations (document_id) WHERE document_id IS NOT NULL;

-- Append-only (D8): no update, delete or truncate by any role.
CREATE TRIGGER append_only_row BEFORE UPDATE OR DELETE ON admissions.eligibility_checks
  FOR EACH ROW EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER append_only_truncate BEFORE TRUNCATE ON admissions.eligibility_checks
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER append_only_row BEFORE UPDATE OR DELETE ON admissions.eligibility_decisions
  FOR EACH ROW EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER append_only_truncate BEFORE TRUNCATE ON admissions.eligibility_decisions
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER append_only_row BEFORE UPDATE OR DELETE ON admissions.identity_confirmations
  FOR EACH ROW EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER append_only_truncate BEFORE TRUNCATE ON admissions.identity_confirmations
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();

-- ---------------------------------------------------------------------------
-- The decision chain (guard trigger, for every writer)
-- ---------------------------------------------------------------------------

-- Each decision follows the application's latest one by exactly one step:
--   (none)                      -> rule: eligible | not_eligible
--   rule: not_eligible          -> person: exception_requested
--   person: exception_requested -> person: exception_first_approval | not_eligible
--                                  (an HQ officer, never the requester)
--   person: exception_first_approval -> person: exception_approved | not_eligible
--                                  (a second HQ officer: never the requester
--                                  nor the first approver; owner decision
--                                  2026-12-24 on PR #103)
-- Anything after eligible, exception_approved or a person's not_eligible is
-- refused: `not_eligible` is never overridden locally (OPS-03) and the
-- chain ends there (appeals: task 27). The decider is always the signed-in
-- caller; the trigger sets the place in the chain itself.
CREATE FUNCTION admissions.guard_eligibility_decision() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
  v_last admissions.eligibility_decisions%ROWTYPE;
  v_requester uuid;
BEGIN
  IF v_me IS NULL OR NEW.decided_by IS DISTINCT FROM v_me THEN
    RAISE EXCEPTION 'admissions.permission_denied: a decision is the signed-in caller''s'
      USING ERRCODE = '42501';
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(73868533, pg_catalog.hashtext(NEW.application_id::text));
  SELECT d.* INTO v_last
    FROM admissions.eligibility_decisions d
   WHERE d.application_id = NEW.application_id
   ORDER BY d.sequence_no DESC
   LIMIT 1;
  IF NOT FOUND THEN
    IF NEW.decided_by_kind <> 'rule' THEN
      RAISE EXCEPTION 'admissions.eligibility_step_invalid: the rule decides first'
        USING ERRCODE = 'check_violation';
    END IF;
    NEW.sequence_no := 1;
    NEW.follows_decision_id := NULL;
  ELSE
    IF NEW.decided_by_kind <> 'person' THEN
      RAISE EXCEPTION 'admissions.eligibility_decided: the rule has decided already'
        USING ERRCODE = 'check_violation';
    END IF;
    IF v_last.decided_by_kind = 'rule' AND v_last.outcome = 'not_eligible' THEN
      IF NEW.outcome <> 'exception_requested' THEN
        RAISE EXCEPTION 'admissions.eligibility_step_invalid: only an exception request follows the rule''s refusal'
          USING ERRCODE = 'check_violation';
      END IF;
    ELSIF v_last.outcome = 'exception_requested' THEN
      IF NEW.outcome NOT IN ('exception_first_approval', 'not_eligible') THEN
        RAISE EXCEPTION 'admissions.eligibility_step_invalid: an exception request is approved first or refused'
          USING ERRCODE = 'check_violation';
      END IF;
      IF v_last.decided_by = v_me THEN
        RAISE EXCEPTION 'admissions.eligibility_self_decision: the requester never decides the exception'
          USING ERRCODE = '42501';
      END IF;
    ELSIF v_last.outcome = 'exception_first_approval' THEN
      -- Two different HQ officers approve (owner decision 2026-12-24): the
      -- second step is never the first approver's nor the requester's.
      IF NEW.outcome NOT IN ('exception_approved', 'not_eligible') THEN
        RAISE EXCEPTION 'admissions.eligibility_step_invalid: a first approval is completed or refused'
          USING ERRCODE = 'check_violation';
      END IF;
      SELECT d.decided_by INTO v_requester
        FROM admissions.eligibility_decisions d
       WHERE d.id = v_last.follows_decision_id;
      IF v_last.decided_by = v_me THEN
        RAISE EXCEPTION 'admissions.eligibility_second_approver_required: a second, different officer completes the approval'
          USING ERRCODE = '42501';
      END IF;
      IF v_requester IS NOT DISTINCT FROM v_me THEN
        RAISE EXCEPTION 'admissions.eligibility_self_decision: the requester never decides the exception'
          USING ERRCODE = '42501';
      END IF;
    ELSE
      RAISE EXCEPTION 'admissions.eligibility_decided: the eligibility chain has ended'
        USING ERRCODE = 'check_violation';
    END IF;
    NEW.sequence_no := v_last.sequence_no + 1;
    NEW.follows_decision_id := v_last.id;
    NEW.rule_version_id := v_last.rule_version_id;
  END IF;
  NEW.created_at := pg_catalog.clock_timestamp();
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION admissions.guard_eligibility_decision() IS
  'The eligibility decision chain: the rule first, exceptions only as HQ steps by two different officers, never by the requester (task 26, OPS-03, D8).';
-- A trigger function: triggers run it without an EXECUTE check.
REVOKE ALL ON FUNCTION admissions.guard_eligibility_decision() FROM PUBLIC;
CREATE TRIGGER guard_decision BEFORE INSERT ON admissions.eligibility_decisions
  FOR EACH ROW EXECUTE FUNCTION admissions.guard_eligibility_decision();

-- ---------------------------------------------------------------------------
-- Row-level security
-- ---------------------------------------------------------------------------

ALTER TABLE admissions.eligibility_checks ENABLE ROW LEVEL SECURITY;
ALTER TABLE admissions.eligibility_checks FORCE ROW LEVEL SECURITY;
ALTER TABLE admissions.eligibility_decisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE admissions.eligibility_decisions FORCE ROW LEVEL SECURITY;
ALTER TABLE admissions.identity_confirmations ENABLE ROW LEVEL SECURITY;
ALTER TABLE admissions.identity_confirmations FORCE ROW LEVEL SECURITY;

-- The rows follow their application's visibility (data model 2.6 child
-- policy): the applicant, the handling tenant's staff (never a withdrawn
-- application) and HQ through all-tenant scope. Only the owner writes.
CREATE POLICY parent_select ON admissions.eligibility_checks FOR SELECT TO app_api
  USING (application_id IN (SELECT a.id FROM admissions.applications a));
CREATE POLICY hq_select ON admissions.eligibility_checks FOR SELECT TO app_api_hq
  USING ((SELECT app.scope_all())
         AND application_id IN (SELECT a.id FROM admissions.applications a));
CREATE POLICY eligibility_select ON admissions.eligibility_checks FOR SELECT
  TO fn_admissions_eligibility USING (true);
CREATE POLICY eligibility_insert ON admissions.eligibility_checks FOR INSERT
  TO fn_admissions_eligibility WITH CHECK (recorded_by = (SELECT app.person_id()));

CREATE POLICY parent_select ON admissions.eligibility_decisions FOR SELECT TO app_api
  USING (application_id IN (SELECT a.id FROM admissions.applications a));
CREATE POLICY hq_select ON admissions.eligibility_decisions FOR SELECT TO app_api_hq
  USING ((SELECT app.scope_all())
         AND application_id IN (SELECT a.id FROM admissions.applications a));
CREATE POLICY eligibility_select ON admissions.eligibility_decisions FOR SELECT
  TO fn_admissions_eligibility USING (true);
CREATE POLICY eligibility_insert ON admissions.eligibility_decisions FOR INSERT
  TO fn_admissions_eligibility WITH CHECK (decided_by = (SELECT app.person_id()));

CREATE POLICY parent_select ON admissions.identity_confirmations FOR SELECT TO app_api
  USING (application_id IN (SELECT a.id FROM admissions.applications a));
CREATE POLICY hq_select ON admissions.identity_confirmations FOR SELECT TO app_api_hq
  USING ((SELECT app.scope_all())
         AND application_id IN (SELECT a.id FROM admissions.applications a));
CREATE POLICY eligibility_select ON admissions.identity_confirmations FOR SELECT
  TO fn_admissions_eligibility USING (true);
CREATE POLICY eligibility_insert ON admissions.identity_confirmations FOR INSERT
  TO fn_admissions_eligibility WITH CHECK (confirmed_by = (SELECT app.person_id()));

-- The owner reads submitted applications and their documents (never a
-- draft), and the applicant's uploads of the two admissions purposes on the
-- HQ tenant (the restrictive identity policy is app_api's only).
CREATE POLICY eligibility_select ON admissions.applications FOR SELECT
  TO fn_admissions_eligibility USING (submitted_at IS NOT NULL);
CREATE POLICY eligibility_select ON admissions.application_documents FOR SELECT
  TO fn_admissions_eligibility USING (true);
CREATE POLICY eligibility_select ON admissions.catalog_entries FOR SELECT
  TO fn_admissions_eligibility USING (true);
CREATE POLICY admissions_eligibility_select ON core.files FOR SELECT
  TO fn_admissions_eligibility
  USING (tenant_id = app.hq_tenant_id()
         AND purpose IN ('admissions.evidence', 'admissions.identity_document'));

-- ---------------------------------------------------------------------------
-- Owner-only helpers (no EXECUTE for anyone else)
-- ---------------------------------------------------------------------------

-- The application an eligibility step acts on, with its writes serialised
-- (advisory key 33), or `admissions.application_not_found`. Only open
-- applications (submitted, under review, waitlisted) take eligibility
-- steps; a withdrawn, rejected or declined one answers not open.
CREATE FUNCTION admissions.eligibility_application(p_application_id uuid)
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
  SELECT a.* INTO v_app FROM admissions.applications a WHERE a.id = p_application_id;
  IF NOT FOUND OR v_app.handling_tenant_id IS NULL THEN
    RAISE EXCEPTION 'admissions.application_not_found: no such submitted application'
      USING ERRCODE = 'P0002';
  END IF;
  RETURN v_app;
END
$fn$;
COMMENT ON FUNCTION admissions.eligibility_application(uuid) IS
  'The submitted application of an eligibility step, under advisory key 33 (task 26); owner only.';
REVOKE ALL ON FUNCTION admissions.eligibility_application(uuid) FROM PUBLIC;

-- The counsellor's wall: the handling tenant is in the caller's scope and
-- the caller holds `admissions.application.review` on it (checked in the
-- database, not only by the route); a staff member never acts on their
-- own application (conflict of interest). Outside the scope: not found.
CREATE FUNCTION admissions.assert_counsellor(p_app admissions.applications)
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
  IF NOT core.caller_holds_admissions_permission(p_app.handling_tenant_id,
                                                 'admissions.application.review') THEN
    RAISE EXCEPTION 'admissions.permission_denied: the counsellor of the handling tenant acts'
      USING ERRCODE = '42501';
  END IF;
  IF p_app.person_id = app.person_id() THEN
    RAISE EXCEPTION 'admissions.eligibility_self_decision: never on one''s own application'
      USING ERRCODE = '42501';
  END IF;
END
$fn$;
COMMENT ON FUNCTION admissions.assert_counsellor(admissions.applications) IS
  'The caller is a counsellor of the handling tenant, in scope, not the applicant (task 26); owner only.';
REVOKE ALL ON FUNCTION admissions.assert_counsellor(admissions.applications) FROM PUBLIC;

-- The HQ officer's wall: HQ is in the caller's scope and the caller holds
-- the code on HQ; never on their own application.
CREATE FUNCTION admissions.assert_hq_officer(p_app admissions.applications, p_code text)
  RETURNS void
  LANGUAGE plpgsql
  STABLE
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF NOT (app.hq_tenant_id() = ANY (app.tenant_ids())) THEN
    RAISE EXCEPTION 'admissions.application_not_found: HQ is not in the caller''s scope'
      USING ERRCODE = 'P0002';
  END IF;
  IF NOT core.caller_holds_admissions_permission(app.hq_tenant_id(), p_code) THEN
    RAISE EXCEPTION 'admissions.permission_denied: an HQ admissions officer acts'
      USING ERRCODE = '42501';
  END IF;
  IF p_app.person_id = app.person_id() THEN
    RAISE EXCEPTION 'admissions.eligibility_self_decision: never on one''s own application'
      USING ERRCODE = '42501';
  END IF;
END
$fn$;
COMMENT ON FUNCTION admissions.assert_hq_officer(admissions.applications, text) IS
  'The caller holds the HQ admissions code on HQ, in scope, and is not the applicant (task 26); owner only.';
REVOKE ALL ON FUNCTION admissions.assert_hq_officer(admissions.applications, text) FROM PUBLIC;

-- An eligibility step needs an open application.
CREATE FUNCTION admissions.assert_open_for_eligibility(p_app admissions.applications)
  RETURNS void
  LANGUAGE plpgsql
  IMMUTABLE
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF p_app.status NOT IN ('submitted', 'under_review', 'waitlisted') THEN
    RAISE EXCEPTION 'admissions.application_not_open: eligibility needs an open application'
      USING ERRCODE = 'check_violation';
  END IF;
END
$fn$;
COMMENT ON FUNCTION admissions.assert_open_for_eligibility(admissions.applications) IS
  'Eligibility steps only on submitted, under-review or waitlisted applications (task 26); owner only.';
REVOKE ALL ON FUNCTION admissions.assert_open_for_eligibility(admissions.applications) FROM PUBLIC;

-- ---------------------------------------------------------------------------
-- The rule in force (definer: app_api reads it without reading curriculum
-- in an admissions transaction, D9)
-- ---------------------------------------------------------------------------

-- The approved rule version of a program version with the latest effective
-- date on or before today (UTC), then the highest version number; no row
-- when the program version has none.
CREATE FUNCTION admissions.eligibility_rule_in_force(p_program_version_id uuid)
  RETURNS TABLE (id uuid, version_no integer, effective_from date, checks jsonb)
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
  SELECT r.id, r.version_no, r.effective_from, r.checks
    FROM curriculum.eligibility_rule_versions r
   WHERE r.program_version_id = p_program_version_id
     AND r.status = 'approved'
     AND r.effective_from <= (pg_catalog.now() AT TIME ZONE 'UTC')::date
   ORDER BY r.effective_from DESC, r.version_no DESC
   LIMIT 1
$fn$;
COMMENT ON FUNCTION admissions.eligibility_rule_in_force(uuid) IS
  'The approved eligibility rule version in force for a program version (CMS-ADM-03; task 26).';

-- What the enrollment gate needs for an application's eligibility step
-- (task 16; REG-01, REG-02): the handling tenant, the program version and
-- the market of the catalog entry it was started from (after an HQ
-- reassignment the entry belongs to another tenant, which the counsellor
-- cannot read). Codes and IDs only, to a caller whose scope holds the
-- handling tenant or HQ.
CREATE FUNCTION admissions.eligibility_gate_facts(p_application_id uuid)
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
     AND (a.handling_tenant_id = ANY (app.tenant_ids())
          OR app.hq_tenant_id() = ANY (app.tenant_ids()))
$fn$;
COMMENT ON FUNCTION admissions.eligibility_gate_facts(uuid) IS
  'The handling tenant, program and market of an application, for the enrollment gate of an eligibility step (task 26).';

-- ---------------------------------------------------------------------------
-- Counsellor steps (definers, owner fn_admissions_eligibility)
-- ---------------------------------------------------------------------------

-- One finding for one check of the rule in force. A document finding names
-- one of the application's documents of the check's evidence kind (never
-- an identity document: those are the HQ officer's alone); the video-call
-- and postal alternatives name none. Refused once the rule has decided:
-- a finding can no longer change an outcome (OPS-03).
CREATE FUNCTION admissions.record_eligibility_check(p_application_id uuid, p_check_code text,
                                                    p_finding text, p_method text,
                                                    p_document_id uuid)
  RETURNS uuid
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_app admissions.applications%ROWTYPE;
  v_rule record;
  v_evidence text;
  v_kind text;
  v_id uuid;
BEGIN
  v_app := admissions.eligibility_application(p_application_id);
  PERFORM admissions.assert_counsellor(v_app);
  PERFORM admissions.assert_open_for_eligibility(v_app);
  IF EXISTS (SELECT 1 FROM admissions.eligibility_decisions d
              WHERE d.application_id = v_app.id) THEN
    RAISE EXCEPTION 'admissions.eligibility_decided: the rule has decided already'
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT r.id, r.checks INTO v_rule
    FROM admissions.eligibility_rule_in_force(v_app.program_version_id) r;
  IF v_rule.id IS NULL THEN
    RAISE EXCEPTION 'admissions.eligibility_rule_missing: the program version has no rule in force'
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT e.value ->> 'evidence' INTO v_evidence
    FROM pg_catalog.jsonb_array_elements(v_rule.checks) e
   WHERE e.value ->> 'code' = p_check_code;
  IF v_evidence IS NULL THEN
    RAISE EXCEPTION 'admissions.eligibility_check_unknown: not a check of the rule in force'
      USING ERRCODE = 'check_violation';
  END IF;
  IF p_finding IS NULL OR p_finding NOT IN ('met', 'not_met', 'borderline', 'foreign_credential')
     OR p_method IS NULL OR p_method NOT IN ('document', 'video_call', 'post')
     OR ((p_method = 'document') <> (p_document_id IS NOT NULL)) THEN
    RAISE EXCEPTION 'admissions.eligibility_check_invalid: finding, method and document'
      USING ERRCODE = 'check_violation';
  END IF;
  -- A foreign credential is sticky and belongs to the application
  -- (security reviews of task 26): once one is recorded, under any rule
  -- version, no further finding is taken, so neither a newer finding nor a
  -- newer rule version can hide it and skip the equivalence workflow
  -- (CMS-ADM-06). TODO(M1-56): clear it only through an approved
  -- equivalence decision, or an HQ-authorized correction by two people.
  IF EXISTS (SELECT 1 FROM admissions.eligibility_checks c
              WHERE c.application_id = v_app.id AND c.finding = 'foreign_credential') THEN
    RAISE EXCEPTION 'admissions.foreign_credential_recorded: a foreign credential goes to the equivalence workflow'
      USING ERRCODE = 'check_violation';
  END IF;
  -- Bounded history (security review of task 26): at most 10 findings per
  -- check and 200 per application, so the view always shows every finding
  -- and no counsellor can grow the table without limit.
  IF (SELECT pg_catalog.count(*) FROM admissions.eligibility_checks c
       WHERE c.application_id = v_app.id) >= 200
     OR (SELECT pg_catalog.count(*) FROM admissions.eligibility_checks c
          WHERE c.application_id = v_app.id AND c.check_code = p_check_code) >= 10 THEN
    RAISE EXCEPTION 'admissions.eligibility_check_limit: too many findings for this application'
      USING ERRCODE = 'check_violation';
  END IF;
  IF p_document_id IS NOT NULL THEN
    SELECT d.kind INTO v_kind FROM admissions.application_documents d
     WHERE d.id = p_document_id AND d.application_id = v_app.id;
    IF v_kind IS NULL OR v_kind = 'id' OR v_kind <> v_evidence THEN
      RAISE EXCEPTION 'admissions.eligibility_document_invalid: a document of the check''s evidence kind'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  INSERT INTO admissions.eligibility_checks (application_id, rule_version_id, check_code, finding,
                                             method, document_id, recorded_by,
                                             recorded_for_tenant_id)
  VALUES (v_app.id, v_rule.id, p_check_code, p_finding, p_method, p_document_id,
          app.person_id(), v_app.handling_tenant_id)
  RETURNING id INTO v_id;
  RETURN v_id;
END
$fn$;
COMMENT ON FUNCTION admissions.record_eligibility_check(uuid, text, text, text, uuid) IS
  'The counsellor records one finding of the rule in force, before the rule decides (CMS-ADM-02/03; task 26).';

-- The rule decides (CMS-ADM-03): from the latest finding of every check of
-- the rule in force, computed here and never taken from the caller. Every
-- check needs a finding; a foreign credential waits for the approved
-- equivalence workflow (CMS-ADM-06, Decisions 21; task 56) and is never
-- decided here. An eligible outcome needs the program authorization the
-- enrollment gate allowed (the API runs the gate first, task 16).
CREATE FUNCTION admissions.evaluate_eligibility(p_application_id uuid,
                                                p_program_authorization_id uuid)
  RETURNS uuid
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_app admissions.applications%ROWTYPE;
  v_rule record;
  v_missing integer;
  v_findings text[];
  v_check_ids uuid[];
  v_outcome text;
  v_reason text;
  v_id uuid;
BEGIN
  v_app := admissions.eligibility_application(p_application_id);
  PERFORM admissions.assert_counsellor(v_app);
  PERFORM admissions.assert_open_for_eligibility(v_app);
  IF EXISTS (SELECT 1 FROM admissions.eligibility_decisions d
              WHERE d.application_id = v_app.id) THEN
    RAISE EXCEPTION 'admissions.eligibility_decided: the rule has decided already'
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT r.id, r.checks INTO v_rule
    FROM admissions.eligibility_rule_in_force(v_app.program_version_id) r;
  IF v_rule.id IS NULL THEN
    RAISE EXCEPTION 'admissions.eligibility_rule_missing: the program version has no rule in force'
      USING ERRCODE = 'check_violation';
  END IF;
  WITH codes AS (
    SELECT e.value ->> 'code' AS code FROM pg_catalog.jsonb_array_elements(v_rule.checks) e
  ), latest AS (
    SELECT DISTINCT ON (c.check_code) c.id, c.check_code, c.finding
      FROM admissions.eligibility_checks c
     WHERE c.application_id = v_app.id AND c.rule_version_id = v_rule.id
     ORDER BY c.check_code, c.created_at DESC, c.id DESC
  )
  SELECT pg_catalog.count(*) FILTER (WHERE l.id IS NULL),
         pg_catalog.array_agg(l.finding) FILTER (WHERE l.id IS NOT NULL),
         pg_catalog.array_agg(l.id ORDER BY codes.code) FILTER (WHERE l.id IS NOT NULL)
    INTO v_missing, v_findings, v_check_ids
    FROM codes LEFT JOIN latest l ON l.check_code = codes.code;
  IF v_missing > 0 THEN
    RAISE EXCEPTION 'admissions.eligibility_checks_missing: every check needs a finding'
      USING ERRCODE = 'check_violation';
  END IF;
  -- Any foreign-credential finding of the application, not only the
  -- latest and under any rule version, keeps the rule from deciding
  -- (sticky; TODO(M1-56)).
  IF 'foreign_credential' = ANY (v_findings)
     OR EXISTS (SELECT 1 FROM admissions.eligibility_checks c
                 WHERE c.application_id = v_app.id AND c.finding = 'foreign_credential') THEN
    RAISE EXCEPTION 'admissions.equivalence_required: a foreign credential needs an approved equivalence decision'
      USING ERRCODE = 'check_violation';
  END IF;
  IF 'not_met' = ANY (v_findings) THEN
    v_outcome := 'not_eligible';
    v_reason := 'checks_not_met';
  ELSIF 'borderline' = ANY (v_findings) THEN
    v_outcome := 'not_eligible';
    v_reason := 'checks_borderline';
  ELSE
    v_outcome := 'eligible';
    v_reason := 'all_checks_met';
    IF p_program_authorization_id IS NULL THEN
      RAISE EXCEPTION 'admissions.gate_required: an eligible outcome keeps the gate''s authorization'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  INSERT INTO admissions.eligibility_decisions (application_id, sequence_no, rule_version_id,
                                                outcome, decided_by_kind, decided_by,
                                                acting_tenant_id, reason_code,
                                                program_authorization_id, check_ids)
  VALUES (v_app.id, 1, v_rule.id, v_outcome, 'rule', app.person_id(), v_app.handling_tenant_id,
          v_reason, CASE WHEN v_outcome = 'eligible' THEN p_program_authorization_id END,
          v_check_ids)
  RETURNING id INTO v_id;
  RETURN v_id;
END
$fn$;
COMMENT ON FUNCTION admissions.evaluate_eligibility(uuid, uuid) IS
  'The rule decides eligibility from the counsellor''s findings, computed in the database (CMS-ADM-03, OPS-03; task 26).';

-- After the rule's not_eligible, the counsellor asks HQ for an exception
-- (Q-16), with a reason code.
CREATE FUNCTION admissions.request_eligibility_exception(p_application_id uuid,
                                                         p_reason_code text)
  RETURNS uuid
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_app admissions.applications%ROWTYPE;
  v_id uuid;
BEGIN
  v_app := admissions.eligibility_application(p_application_id);
  PERFORM admissions.assert_counsellor(v_app);
  PERFORM admissions.assert_open_for_eligibility(v_app);
  IF p_reason_code IS NULL OR p_reason_code NOT IN (
       'borderline_result', 'equivalent_experience', 'alternative_evidence',
       'other_circumstances') THEN
    RAISE EXCEPTION 'admissions.eligibility_reason_invalid: not a request reason'
      USING ERRCODE = 'check_violation';
  END IF;
  -- The guard trigger keeps the chain (only after the rule's refusal) and
  -- repeats the rule version.
  INSERT INTO admissions.eligibility_decisions (application_id, sequence_no, rule_version_id,
                                                outcome, decided_by_kind, decided_by,
                                                acting_tenant_id, reason_code)
  VALUES (v_app.id, 2, '00000000-0000-0000-0000-000000000000', 'exception_requested', 'person',
          app.person_id(), v_app.handling_tenant_id, p_reason_code)
  RETURNING id INTO v_id;
  RETURN v_id;
END
$fn$;
COMMENT ON FUNCTION admissions.request_eligibility_exception(uuid, text) IS
  'The counsellor requests an HQ exception after the rule''s not_eligible (CMS-ADM-03, Q-16; task 26).';

-- ---------------------------------------------------------------------------
-- HQ steps (definers, owner fn_admissions_eligibility)
-- ---------------------------------------------------------------------------

-- The HQ admissions officer approves or refuses an open exception request
-- (Q-16), never their own request; an approval keeps the gate's
-- authorization like a rule's eligible.
CREATE FUNCTION admissions.decide_eligibility_exception(p_application_id uuid, p_approve boolean,
                                                        p_reason_code text,
                                                        p_program_authorization_id uuid)
  RETURNS uuid
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_app admissions.applications%ROWTYPE;
  v_last text;
  v_outcome text;
  v_id uuid;
BEGIN
  v_app := admissions.eligibility_application(p_application_id);
  PERFORM admissions.assert_hq_officer(v_app, 'admissions.eligibility_exception.decide');
  PERFORM admissions.assert_open_for_eligibility(v_app);
  IF p_approve IS NULL OR p_reason_code IS NULL
     OR (p_approve AND p_reason_code NOT IN (
           'meets_program_intent', 'equivalent_experience', 'alternative_evidence'))
     OR (NOT p_approve AND p_reason_code NOT IN (
           'does_not_meet_criteria', 'insufficient_evidence')) THEN
    RAISE EXCEPTION 'admissions.eligibility_reason_invalid: not a decision reason'
      USING ERRCODE = 'check_violation';
  END IF;
  IF p_approve AND p_program_authorization_id IS NULL THEN
    RAISE EXCEPTION 'admissions.gate_required: an approval keeps the gate''s authorization'
      USING ERRCODE = 'check_violation';
  END IF;
  -- An approval is first recorded, then completed by a second officer
  -- (owner decision 2026-12-24); the guard keeps who may take each step.
  SELECT d.outcome INTO v_last FROM admissions.eligibility_decisions d
   WHERE d.application_id = v_app.id ORDER BY d.sequence_no DESC LIMIT 1;
  v_outcome := CASE
    WHEN NOT p_approve THEN 'not_eligible'
    WHEN v_last = 'exception_first_approval' THEN 'exception_approved'
    ELSE 'exception_first_approval' END;
  INSERT INTO admissions.eligibility_decisions (application_id, sequence_no, rule_version_id,
                                                outcome, decided_by_kind, decided_by,
                                                acting_tenant_id, reason_code,
                                                program_authorization_id)
  VALUES (v_app.id, 2, '00000000-0000-0000-0000-000000000000', v_outcome, 'person',
          app.person_id(), app.hq_tenant_id(), p_reason_code,
          CASE WHEN v_outcome = 'exception_approved' THEN p_program_authorization_id END)
  RETURNING id INTO v_id;
  RETURN v_id;
END
$fn$;
COMMENT ON FUNCTION admissions.decide_eligibility_exception(uuid, boolean, text, uuid) IS
  'An HQ admissions officer approves (first, then a second officer completes) or refuses an exception request, never their own (CMS-ADM-03, Q-16; task 26).';

-- The HQ admissions officer records an identity confirmation with its
-- method (Decisions 51): a document check names the application's identity
-- document; a video call or an in-person check names none. The latest
-- confirmation counts.
CREATE FUNCTION admissions.confirm_applicant_identity(p_application_id uuid, p_method text,
                                                      p_result text, p_reason_code text,
                                                      p_document_id uuid)
  RETURNS uuid
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_app admissions.applications%ROWTYPE;
  v_kind text;
  v_id uuid;
BEGIN
  v_app := admissions.eligibility_application(p_application_id);
  PERFORM admissions.assert_hq_officer(v_app, 'admissions.identity.confirm');
  PERFORM admissions.assert_open_for_eligibility(v_app);
  -- Bounded history, as for findings: at most 20 confirmations.
  IF (SELECT pg_catalog.count(*) FROM admissions.identity_confirmations c
       WHERE c.application_id = v_app.id) >= 20 THEN
    RAISE EXCEPTION 'admissions.eligibility_check_limit: too many identity confirmations'
      USING ERRCODE = 'check_violation';
  END IF;
  IF p_document_id IS NOT NULL THEN
    SELECT d.kind INTO v_kind FROM admissions.application_documents d
     WHERE d.id = p_document_id AND d.application_id = v_app.id;
    IF v_kind IS DISTINCT FROM 'id' THEN
      RAISE EXCEPTION 'admissions.identity_document_invalid: the application''s identity document'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  INSERT INTO admissions.identity_confirmations (application_id, method, result, reason_code,
                                                 document_id, confirmed_by)
  VALUES (v_app.id, p_method, p_result, p_reason_code, p_document_id, app.person_id())
  RETURNING id INTO v_id;
  RETURN v_id;
END
$fn$;
COMMENT ON FUNCTION admissions.confirm_applicant_identity(uuid, text, text, text, uuid) IS
  'The HQ admissions officer confirms an applicant''s identity with the method (CMS-ADM-02, Decisions 51; task 26).';

-- ---------------------------------------------------------------------------
-- Staff documents (definer, owner fn_admissions_eligibility)
-- ---------------------------------------------------------------------------

-- The stored object of one document of a submitted application, for a
-- download the API audits: academic evidence to the counsellor of the
-- handling tenant or the HQ exception officer, an identity document only to
-- the HQ identity officer (Decisions 51: limited access). The file must be
-- the applicant's own upload of the document's purpose on the HQ tenant,
-- checked clean with a pinned version (D11); anything else answers not
-- available. A withdrawn application's documents are never served.
CREATE FUNCTION admissions.staff_document_file(p_application_id uuid, p_document_id uuid)
  RETURNS TABLE (file_id uuid, object_key text, version_id text, content_type text, kind text)
  LANGUAGE plpgsql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_app admissions.applications%ROWTYPE;
  v_doc admissions.application_documents%ROWTYPE;
  v_allowed boolean := false;
BEGIN
  SELECT a.* INTO v_app FROM admissions.applications a
   WHERE a.id = p_application_id AND a.status <> 'withdrawn';
  IF NOT FOUND OR v_app.handling_tenant_id IS NULL THEN
    RAISE EXCEPTION 'admissions.document_not_found: no such document' USING ERRCODE = 'P0002';
  END IF;
  SELECT d.* INTO v_doc FROM admissions.application_documents d
   WHERE d.id = p_document_id AND d.application_id = v_app.id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'admissions.document_not_found: no such document' USING ERRCODE = 'P0002';
  END IF;
  IF v_app.person_id = app.person_id() THEN
    -- The applicant reads their own uploads through the files routes.
    RAISE EXCEPTION 'admissions.document_not_found: no such document' USING ERRCODE = 'P0002';
  END IF;
  -- HQ reads a document only while it serves its purpose (security review
  -- of task 26; Decisions 51 "limited access"): an identity document while
  -- the application is open (the identity step's statuses), academic
  -- evidence while an exception request is part of an open application.
  IF v_doc.kind = 'id' THEN
    v_allowed := v_app.status IN ('submitted', 'under_review', 'waitlisted')
      AND app.hq_tenant_id() = ANY (app.tenant_ids())
      AND core.caller_holds_admissions_permission(app.hq_tenant_id(),
                                                  'admissions.identity.confirm');
  ELSE
    v_allowed := (v_app.handling_tenant_id = ANY (app.tenant_ids())
                  AND core.caller_holds_admissions_permission(v_app.handling_tenant_id,
                                                              'admissions.application.review'))
      OR (v_app.status IN ('submitted', 'under_review', 'waitlisted')
          AND EXISTS (SELECT 1 FROM admissions.eligibility_decisions d
                       WHERE d.application_id = v_app.id
                         AND d.outcome = 'exception_requested')
          AND app.hq_tenant_id() = ANY (app.tenant_ids())
          AND core.caller_holds_admissions_permission(app.hq_tenant_id(),
                                                      'admissions.eligibility_exception.decide'));
  END IF;
  IF NOT v_allowed THEN
    RAISE EXCEPTION 'admissions.document_not_found: no such document' USING ERRCODE = 'P0002';
  END IF;
  RETURN QUERY
    SELECT f.id, f.s3_key, f.s3_version_id, f.content_type, v_doc.kind
      FROM core.files f
     WHERE f.tenant_id = app.hq_tenant_id() AND f.id = v_doc.file_id
       AND f.purpose = v_doc.file_purpose AND f.uploaded_by = v_app.person_id
       AND f.status = 'available' AND f.scan_status = 'clean' AND f.s3_version_id IS NOT NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'admissions.document_not_available: the file is not checked and clean'
      USING ERRCODE = 'check_violation';
  END IF;
END
$fn$;
COMMENT ON FUNCTION admissions.staff_document_file(uuid, uuid) IS
  'The checked object of one application document for an audited staff download (CMS-ADM-02, Decisions 51; task 26).';

-- ---------------------------------------------------------------------------
-- Offer readiness (invoker: the caller's own RLS decides what it sees)
-- ---------------------------------------------------------------------------

-- What still stands between an application and an offer (CMS-ADM-04,
-- Decisions 51), for task 27's offer path: `eligibility_not_positive`
-- unless the latest decision is eligible or exception_approved, and
-- `identity_not_confirmed` unless the latest identity confirmation is
-- `confirmed`. An empty array means no eligibility blocker.
CREATE FUNCTION admissions.offer_blockers(p_application_id uuid)
  RETURNS text[]
  LANGUAGE sql
  STABLE
  SET search_path = pg_catalog, pg_temp
AS $fn$
  SELECT pg_catalog.array_remove(ARRAY[
      CASE WHEN COALESCE((SELECT d.outcome FROM admissions.eligibility_decisions d
                           WHERE d.application_id = p_application_id
                           ORDER BY d.sequence_no DESC LIMIT 1), '')
                NOT IN ('eligible', 'exception_approved')
           THEN 'eligibility_not_positive' END,
      CASE WHEN COALESCE((SELECT c.result FROM admissions.identity_confirmations c
                           WHERE c.application_id = p_application_id
                           ORDER BY c.created_at DESC, c.id DESC LIMIT 1), '')
                <> 'confirmed'
           THEN 'identity_not_confirmed' END
    ]::text[], NULL)
$fn$;
COMMENT ON FUNCTION admissions.offer_blockers(uuid) IS
  'Eligibility and identity blockers of an offer, as the caller may see them (CMS-ADM-04, Decisions 51; task 26).';

-- ---------------------------------------------------------------------------
-- Grants (they must match apps/api/src/platform/db/checks/rls-manifest.ts)
-- ---------------------------------------------------------------------------

GRANT SELECT ON admissions.eligibility_checks, admissions.eligibility_decisions,
  admissions.identity_confirmations TO app_api, app_api_hq;

GRANT USAGE ON SCHEMA admissions TO fn_admissions_eligibility;
GRANT USAGE ON SCHEMA app TO fn_admissions_eligibility;
GRANT EXECUTE ON FUNCTION app.person_id(), app.tenant_ids(), app.hq_tenant_id(), app.uuidv7()
  TO fn_admissions_eligibility;
GRANT SELECT ON admissions.eligibility_checks, admissions.eligibility_decisions,
  admissions.identity_confirmations, admissions.applications, admissions.application_documents
  TO fn_admissions_eligibility;
GRANT INSERT (application_id, rule_version_id, check_code, finding, method, document_id,
              recorded_by, recorded_for_tenant_id)
  ON admissions.eligibility_checks TO fn_admissions_eligibility;
GRANT INSERT (application_id, sequence_no, rule_version_id, outcome, decided_by_kind, decided_by,
              acting_tenant_id, reason_code, program_authorization_id, check_ids)
  ON admissions.eligibility_decisions TO fn_admissions_eligibility;
GRANT INSERT (application_id, method, result, reason_code, document_id, confirmed_by)
  ON admissions.identity_confirmations TO fn_admissions_eligibility;
GRANT SELECT (tenant_id, id, purpose, uploaded_by, status, scan_status, s3_key, s3_version_id,
              content_type)
  ON core.files TO fn_admissions_eligibility;
GRANT SELECT (id, country_code, delivery_mode) ON admissions.catalog_entries
  TO fn_admissions_eligibility;

REVOKE ALL ON FUNCTION admissions.eligibility_rule_in_force(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION admissions.eligibility_gate_facts(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION admissions.record_eligibility_check(uuid, text, text, text, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION admissions.evaluate_eligibility(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION admissions.request_eligibility_exception(uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION admissions.decide_eligibility_exception(uuid, boolean, text, uuid)
  FROM PUBLIC;
REVOKE ALL ON FUNCTION admissions.confirm_applicant_identity(uuid, text, text, text, uuid)
  FROM PUBLIC;
REVOKE ALL ON FUNCTION admissions.staff_document_file(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION admissions.offer_blockers(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION admissions.eligibility_rule_in_force(uuid),
  admissions.eligibility_gate_facts(uuid),
  admissions.record_eligibility_check(uuid, text, text, text, uuid),
  admissions.evaluate_eligibility(uuid, uuid),
  admissions.request_eligibility_exception(uuid, text),
  admissions.decide_eligibility_exception(uuid, boolean, text, uuid),
  admissions.confirm_applicant_identity(uuid, text, text, text, uuid),
  admissions.staff_document_file(uuid, uuid),
  admissions.offer_blockers(uuid) TO app_api;

-- Hand-overs. ALTER ... OWNER TO needs CREATE on the schema for the new
-- owner; granted only for the hand-over and revoked right after. The
-- owner-only helpers move too, so the definers call them as their owner.
GRANT CREATE ON SCHEMA admissions TO fn_admissions_eligibility;
ALTER FUNCTION admissions.eligibility_application(uuid) OWNER TO fn_admissions_eligibility;
ALTER FUNCTION admissions.assert_counsellor(admissions.applications)
  OWNER TO fn_admissions_eligibility;
ALTER FUNCTION admissions.assert_hq_officer(admissions.applications, text)
  OWNER TO fn_admissions_eligibility;
ALTER FUNCTION admissions.assert_open_for_eligibility(admissions.applications)
  OWNER TO fn_admissions_eligibility;
ALTER FUNCTION admissions.eligibility_rule_in_force(uuid) OWNER TO fn_admissions_eligibility;
ALTER FUNCTION admissions.eligibility_gate_facts(uuid) OWNER TO fn_admissions_eligibility;
ALTER FUNCTION admissions.record_eligibility_check(uuid, text, text, text, uuid)
  OWNER TO fn_admissions_eligibility;
ALTER FUNCTION admissions.evaluate_eligibility(uuid, uuid) OWNER TO fn_admissions_eligibility;
ALTER FUNCTION admissions.request_eligibility_exception(uuid, text)
  OWNER TO fn_admissions_eligibility;
ALTER FUNCTION admissions.decide_eligibility_exception(uuid, boolean, text, uuid)
  OWNER TO fn_admissions_eligibility;
ALTER FUNCTION admissions.confirm_applicant_identity(uuid, text, text, text, uuid)
  OWNER TO fn_admissions_eligibility;
ALTER FUNCTION admissions.staff_document_file(uuid, uuid) OWNER TO fn_admissions_eligibility;
REVOKE CREATE ON SCHEMA admissions FROM fn_admissions_eligibility;
