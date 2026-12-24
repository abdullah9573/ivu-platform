-- Offer condition waivers (Milestone 1 task 27b; SRS CMS-ADM-03 "route
-- exceptions to authorized officer", CMS-ADM-04 "conditional offers ...
-- with reasons", CMS-ADM-05, §18 "agents shall not ... approve admissions
-- exceptions", OPS-03 "central program rules"; milestone Decisions 55;
-- owner decision 2026-12-24; database design D2 kind H, D3, D8, D9;
-- decision log 2026-12-24).
--
-- A waiver sets one pending condition of a live (issued or accepted) offer
-- aside. It is an admissions exception, decided the way an eligibility
-- exception is (task 26):
--   1. the counsellor of the handling tenant (`admissions.application.review`)
--      requests it with a reason code (`requested`);
--   2. an HQ admissions officer (`admissions.eligibility_exception.decide` on
--      HQ, core.caller_holds_waiver_permission()) records the first approval
--      (`first_approval`);
--   3. a second, different HQ officer completes it (`approved`) with the
--      enrollment gate's authorization (REG-02; the API runs the gate first,
--      as for every positive step);
--   either officer step may refuse instead (`refused`), which ends the
--   waiver. The requester and the applicant never decide; the first
--   approver never takes the second step; a person is always the decider
--   (app.person_id(): no service principal, so no AI agent, §18); a
--   franchise has no HQ permission, so it cannot decide one (OPS-03, HQ owns
--   the academic record). One waiver per condition: a refused one is final.
--
-- The steps are append-only rows (D8) of admissions.condition_waiver_decisions,
-- a kind H child of applications like offer_conditions; the waiver's id is
-- the id of its `requested` row. A guard trigger keeps the chain and the
-- separations of duty for every writer but the table owner. Reason codes
-- only, never free text (SEC-08 minimisation, as task 26).
--
-- The approved waiver finds its condition `met` with the method `waiver`
-- (a new method value; the narrower check gives way in
-- 20261230200200_condition_waivers_widen.post.sql), so the student record of
-- task 28 counts it as met: admissions.enrollment_facts() (fn_admissions_offers,
-- which cannot be replaced, 20261222110300) waits only for conditions that
-- are not `met`. A trigger refuses the `waiver` method unless an `approved`
-- waiver step of that condition exists, so no other path can use it. The
-- applicant is told through the condition's existing `condition_decided`
-- notice; the request and the first approval are internal steps.
--
-- Every write is a definer owned by fn_admissions_offers that checks the
-- caller's permission again in the database and runs under the offers lock
-- of the application (advisory key 33, admissions.offers_application(), the
-- same lock as every offer, condition and eligibility write and
-- admissions.enrollment_facts()).
--
-- No existing fn_* function is replaced.
--
-- Squawk: sequence numbers are small bounded integers, not keys.
-- squawk-ignore-file prefer-bigint-over-int
--
-- migration-safety: allow AUDIT_SCHEMA -- reason: the text gate reads `BEFORE TRUNCATE ON` and the functions' `SELECT ... INTO` as unqualified DML or TRUNCATE in a file whose functions set search_path; every table is schema-qualified and nothing touches the audit schema
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: definers owned by the NOLOGIN fn_admissions_offers (D3), executable only by app_api as FUNCTION_GRANTS lists; exact grants of the RLS manifest entry

-- ---------------------------------------------------------------------------
-- The new condition method (pre-deploy half; validated after the deploy)
-- ---------------------------------------------------------------------------

ALTER TABLE admissions.offer_conditions
  ADD CONSTRAINT offer_conditions_method_known_v2
  CHECK (method IN ('document', 'video_call', 'post', 'waiver')) NOT VALID;

-- ---------------------------------------------------------------------------
-- Table
-- ---------------------------------------------------------------------------

CREATE TABLE admissions.condition_waiver_decisions (
  id uuid PRIMARY KEY DEFAULT app.uuidv7(),
  condition_id uuid NOT NULL REFERENCES admissions.offer_conditions (id),
  -- The application of the condition's offer (the guard checks it): the
  -- row's visibility and the advisory lock follow it.
  application_id uuid NOT NULL REFERENCES admissions.applications (id),
  -- The step's place in the condition's chain, and the step before it.
  sequence_no integer NOT NULL
    CONSTRAINT condition_waiver_decisions_sequence_range CHECK (sequence_no BETWEEN 1 AND 3),
  follows_step_id uuid REFERENCES admissions.condition_waiver_decisions (id),
  step text NOT NULL CONSTRAINT condition_waiver_decisions_step_known
    CHECK (step IN ('requested', 'first_approval', 'approved', 'refused')),
  reason_code text NOT NULL,
  -- The person who took the step and the tenant whose role they used (the
  -- handling tenant for the request, HQ for the decisions).
  decided_by uuid NOT NULL,
  acting_tenant_id uuid NOT NULL,
  -- The program authorization the enrollment gate allowed (task 16; kept
  -- with the approval, REG-02).
  program_authorization_id uuid,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  -- One waiver per condition (its request is step 1).
  CONSTRAINT condition_waiver_decisions_sequence_unique UNIQUE (condition_id, sequence_no),
  CONSTRAINT condition_waiver_decisions_chain CHECK (
    (sequence_no = 1) = (follows_step_id IS NULL)
    AND (sequence_no = 1) = (step = 'requested')
    AND (step <> 'approved' OR sequence_no = 3)),
  CONSTRAINT condition_waiver_decisions_authorized CHECK (
    (step = 'approved') = (program_authorization_id IS NOT NULL)),
  CONSTRAINT condition_waiver_decisions_reason_known CHECK (
    (step = 'requested'
     AND reason_code IN ('equivalent_evidence_held', 'condition_not_applicable',
                         'issued_in_error', 'exceptional_circumstances'))
    OR (step IN ('first_approval', 'approved')
        AND reason_code IN ('equivalent_evidence_accepted', 'condition_not_required',
                            'exceptional_circumstances_accepted'))
    OR (step = 'refused'
        AND reason_code IN ('condition_required', 'insufficient_evidence')))
);
COMMENT ON TABLE admissions.condition_waiver_decisions IS
  'Append-only steps of offer condition waivers (CMS-ADM-04, Decisions 55; task 27b): requested by the counsellor, approved by two different HQ admissions officers; never AI.';
COMMENT ON COLUMN admissions.condition_waiver_decisions.id IS 'class=internal';
COMMENT ON COLUMN admissions.condition_waiver_decisions.condition_id IS 'class=internal';
COMMENT ON COLUMN admissions.condition_waiver_decisions.application_id IS 'class=internal';
COMMENT ON COLUMN admissions.condition_waiver_decisions.sequence_no IS 'class=internal';
COMMENT ON COLUMN admissions.condition_waiver_decisions.follows_step_id IS 'class=internal';
COMMENT ON COLUMN admissions.condition_waiver_decisions.step IS 'class=confidential';
COMMENT ON COLUMN admissions.condition_waiver_decisions.reason_code IS 'class=confidential';
COMMENT ON COLUMN admissions.condition_waiver_decisions.decided_by IS 'class=internal';
COMMENT ON COLUMN admissions.condition_waiver_decisions.acting_tenant_id IS 'class=internal';
COMMENT ON COLUMN admissions.condition_waiver_decisions.program_authorization_id IS 'class=internal';
COMMENT ON COLUMN admissions.condition_waiver_decisions.created_at IS 'class=internal';
CREATE INDEX condition_waiver_decisions_application_idx
  ON admissions.condition_waiver_decisions (application_id, created_at);
CREATE INDEX condition_waiver_decisions_follows_idx
  ON admissions.condition_waiver_decisions (follows_step_id) WHERE follows_step_id IS NOT NULL;
-- The HQ queue reads the open requests in id order.
CREATE INDEX condition_waiver_decisions_requested_idx
  ON admissions.condition_waiver_decisions (id) WHERE step = 'requested';

-- The steps are append-only (D8).
CREATE TRIGGER append_only_row BEFORE UPDATE OR DELETE ON admissions.condition_waiver_decisions
  FOR EACH ROW EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER append_only_truncate BEFORE TRUNCATE ON admissions.condition_waiver_decisions
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();

-- ---------------------------------------------------------------------------
-- Guards (run as the writing role, for every writer but the table owner)
-- ---------------------------------------------------------------------------

-- The waiver chain: a request first (on a pending condition of a live offer
-- of the row's application), then a first approval or a refusal by someone
-- other than the requester, then the approval or a refusal by someone who
-- is neither the requester nor the first approver (two different HQ people,
-- owner decision 2026-12-24); nothing after an approval or a refusal. The
-- decider is the signed-in caller. Who may take each step (the codes, HQ
-- scope) is the definers' check; the separations of duty hold here too.
CREATE FUNCTION admissions.guard_condition_waiver_decision() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
  v_last admissions.condition_waiver_decisions%ROWTYPE;
  v_requester uuid;
  v_condition_status text;
  v_offer_status text;
  v_offer_application uuid;
BEGIN
  IF CURRENT_USER = (SELECT pg_catalog.pg_get_userbyid(c.relowner)
                         FROM pg_catalog.pg_class c WHERE c.oid = TG_RELID) THEN
    RETURN NEW;
  END IF;
  IF v_me IS NULL OR NEW.decided_by IS DISTINCT FROM v_me THEN
    RAISE EXCEPTION 'admissions.permission_denied: a waiver step is the signed-in caller''s'
      USING ERRCODE = '42501';
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(73868533, pg_catalog.hashtext(NEW.application_id::text));
  SELECT c.status, o.status, o.application_id
    INTO v_condition_status, v_offer_status, v_offer_application
    FROM admissions.offer_conditions c
    JOIN admissions.offers o ON o.id = c.offer_id
   WHERE c.id = NEW.condition_id;
  IF v_offer_application IS DISTINCT FROM NEW.application_id THEN
    RAISE EXCEPTION 'admissions.waiver_invalid: the condition belongs to another application'
      USING ERRCODE = 'check_violation';
  END IF;
  IF v_condition_status IS DISTINCT FROM 'pending'
     OR v_offer_status NOT IN ('issued', 'accepted') THEN
    RAISE EXCEPTION 'admissions.waiver_not_open: only a pending condition of a live offer is waived'
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT d.* INTO v_last
    FROM admissions.condition_waiver_decisions d
   WHERE d.condition_id = NEW.condition_id
   ORDER BY d.sequence_no DESC
   LIMIT 1;
  IF NOT FOUND THEN
    IF NEW.step <> 'requested' THEN
      RAISE EXCEPTION 'admissions.waiver_step_invalid: a waiver is requested first'
        USING ERRCODE = 'check_violation';
    END IF;
    NEW.sequence_no := 1;
    NEW.follows_step_id := NULL;
  ELSIF v_last.step = 'requested' THEN
    IF NEW.step NOT IN ('first_approval', 'refused') THEN
      RAISE EXCEPTION 'admissions.waiver_step_invalid: a request is approved first or refused'
        USING ERRCODE = 'check_violation';
    END IF;
    IF v_last.decided_by = v_me THEN
      RAISE EXCEPTION 'admissions.waiver_self_decision: the requester never decides the waiver'
        USING ERRCODE = '42501';
    END IF;
    NEW.sequence_no := 2;
    NEW.follows_step_id := v_last.id;
  ELSIF v_last.step = 'first_approval' THEN
    IF NEW.step NOT IN ('approved', 'refused') THEN
      RAISE EXCEPTION 'admissions.waiver_step_invalid: a first approval is completed or refused'
        USING ERRCODE = 'check_violation';
    END IF;
    IF v_last.decided_by = v_me THEN
      RAISE EXCEPTION 'admissions.waiver_second_approver_required: a second, different officer completes the waiver'
        USING ERRCODE = '42501';
    END IF;
    SELECT d.decided_by INTO v_requester
      FROM admissions.condition_waiver_decisions d
     WHERE d.id = v_last.follows_step_id;
    IF v_requester IS NOT DISTINCT FROM v_me THEN
      RAISE EXCEPTION 'admissions.waiver_self_decision: the requester never decides the waiver'
        USING ERRCODE = '42501';
    END IF;
    NEW.sequence_no := 3;
    NEW.follows_step_id := v_last.id;
  ELSE
    RAISE EXCEPTION 'admissions.waiver_decided: the waiver has been decided'
      USING ERRCODE = 'check_violation';
  END IF;
  NEW.created_at := pg_catalog.clock_timestamp();
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION admissions.guard_condition_waiver_decision() IS
  'Condition waiver guard: requested, then a first approval by another person, then the approval by a third, or a refusal; on a pending condition of a live offer (task 27b).';
REVOKE ALL ON FUNCTION admissions.guard_condition_waiver_decision() FROM PUBLIC;
CREATE TRIGGER guard_insert BEFORE INSERT ON admissions.condition_waiver_decisions
  FOR EACH ROW EXECUTE FUNCTION admissions.guard_condition_waiver_decision();

-- The `waiver` method of a condition only with an approved waiver of that
-- condition by the same person (the second approver), so neither
-- admissions.decide_offer_condition() nor any other writer can call a
-- condition waived. And no `failed` finding while HQ is deciding a waiver
-- of the condition (requested or first approved): the counsellor waits for
-- the authorized officers (CMS-ADM-03 "route exceptions to authorized
-- officer"; as no rejection while an eligibility exception is open, task
-- 27; domain review of task 27b). A `met` finding meanwhile only favours
-- the applicant and lets the waiver lapse.
CREATE FUNCTION admissions.guard_condition_waiver_method() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF CURRENT_USER = (SELECT pg_catalog.pg_get_userbyid(c.relowner)
                         FROM pg_catalog.pg_class c WHERE c.oid = TG_RELID) THEN
    RETURN NEW;
  END IF;
  IF NEW.method IS NOT DISTINCT FROM 'waiver'
     AND OLD.method IS DISTINCT FROM 'waiver'
     AND (NEW.status <> 'met'
          OR NOT EXISTS (SELECT 1 FROM admissions.condition_waiver_decisions d
                          WHERE d.condition_id = NEW.id AND d.step = 'approved'
                            AND d.decided_by = NEW.decided_by)) THEN
    RAISE EXCEPTION 'admissions.waiver_not_open: a condition is waived only by an approved waiver'
      USING ERRCODE = '42501';
  END IF;
  IF NEW.status = 'failed' AND OLD.status = 'pending'
     AND EXISTS (SELECT 1 FROM admissions.condition_waiver_decisions d
                  WHERE d.condition_id = NEW.id AND d.step = 'requested')
     AND NOT EXISTS (SELECT 1 FROM admissions.condition_waiver_decisions d
                      WHERE d.condition_id = NEW.id AND d.step IN ('approved', 'refused')) THEN
    RAISE EXCEPTION 'admissions.waiver_open: HQ is deciding a waiver of this condition'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION admissions.guard_condition_waiver_method() IS
  'Offer condition guard: the waiver method only with an approved waiver of the condition by the same person; no failed finding while a waiver is open (task 27b).';
REVOKE ALL ON FUNCTION admissions.guard_condition_waiver_method() FROM PUBLIC;
CREATE TRIGGER guard_waiver BEFORE UPDATE ON admissions.offer_conditions
  FOR EACH ROW EXECUTE FUNCTION admissions.guard_condition_waiver_method();

-- Appeal independence (Decisions 50; task 27 reads it as "no earlier
-- decision on the application"): nobody who requested, first-approved,
-- approved or refused a condition waiver of the application upholds or
-- dismisses its appeal (security review of task 27b).
-- admissions.decide_appeal() belongs to fn_admissions_offers and cannot be
-- replaced, so this trigger keeps the rule for every writer but the table
-- owner. It runs as the writer: the only writer, fn_admissions_offers,
-- reads the waiver steps through its owner policy.
CREATE FUNCTION admissions.guard_appeal_waiver_independence() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_deciders uuid[] := ARRAY[]::uuid[];
BEGIN
  IF CURRENT_USER = (SELECT pg_catalog.pg_get_userbyid(c.relowner)
                         FROM pg_catalog.pg_class c WHERE c.oid = TG_RELID) THEN
    RETURN NEW;
  END IF;
  IF NEW.first_upheld_by IS DISTINCT FROM OLD.first_upheld_by THEN
    v_deciders := v_deciders || NEW.first_upheld_by;
  END IF;
  IF NEW.decided_by IS DISTINCT FROM OLD.decided_by THEN
    v_deciders := v_deciders || NEW.decided_by;
  END IF;
  IF pg_catalog.cardinality(pg_catalog.array_remove(v_deciders, NULL)) = 0 THEN
    RETURN NEW;
  END IF;
  IF EXISTS (SELECT 1 FROM admissions.condition_waiver_decisions d
              WHERE d.application_id = NEW.application_id
                AND d.decided_by = ANY (v_deciders)) THEN
    RAISE EXCEPTION 'admissions.appeal_independence_required: a person with no part in the application''s condition waivers decides the appeal'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION admissions.guard_appeal_waiver_independence() IS
  'No one who took a condition waiver step of the application decides its appeal (Decisions 50; task 27b).';
REVOKE ALL ON FUNCTION admissions.guard_appeal_waiver_independence() FROM PUBLIC;
CREATE TRIGGER guard_waiver_independence BEFORE UPDATE ON admissions.decision_appeals
  FOR EACH ROW EXECUTE FUNCTION admissions.guard_appeal_waiver_independence();

-- ---------------------------------------------------------------------------
-- Row-level security
-- ---------------------------------------------------------------------------

ALTER TABLE admissions.condition_waiver_decisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE admissions.condition_waiver_decisions FORCE ROW LEVEL SECURITY;

-- Staff only: the rows follow their application's visibility (data model
-- 2.6 child policy) and its handling tenant must be in the caller's tenant
-- scope, so the applicant (self scope, no tenants) never reads the internal
-- request and approval steps (SEC-08). HQ through all-tenant scope. Only the
-- owner writes.
CREATE POLICY parent_select ON admissions.condition_waiver_decisions FOR SELECT TO app_api
  USING (application_id IN (
    SELECT a.id FROM admissions.applications a
     WHERE a.handling_tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])));
CREATE POLICY hq_select ON admissions.condition_waiver_decisions FOR SELECT TO app_api_hq
  USING ((SELECT app.scope_all())
         AND application_id IN (SELECT a.id FROM admissions.applications a));
CREATE POLICY offers_select ON admissions.condition_waiver_decisions FOR SELECT
  TO fn_admissions_offers USING (true);
CREATE POLICY offers_insert ON admissions.condition_waiver_decisions FOR INSERT
  TO fn_admissions_offers WITH CHECK (decided_by = (SELECT app.person_id()));

-- ---------------------------------------------------------------------------
-- Steps (definers, owner fn_admissions_offers)
-- ---------------------------------------------------------------------------

-- The application of a condition, under the offers lock (key 33), with the
-- condition's offer, or not found (owner only).
CREATE FUNCTION admissions.waiver_application(p_condition_id uuid)
  RETURNS admissions.applications
  LANGUAGE plpgsql
  VOLATILE
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_offer uuid;
BEGIN
  SELECT c.offer_id INTO v_offer FROM admissions.offer_conditions c WHERE c.id = p_condition_id;
  IF v_offer IS NULL THEN
    RAISE EXCEPTION 'admissions.offer_not_found: no such condition' USING ERRCODE = 'P0002';
  END IF;
  RETURN admissions.offers_application(admissions.offer_application_id(v_offer));
END
$fn$;
COMMENT ON FUNCTION admissions.waiver_application(uuid) IS
  'The submitted application of a condition''s offer, under advisory key 33 (task 27b); owner only.';
REVOKE ALL ON FUNCTION admissions.waiver_application(uuid) FROM PUBLIC;

-- Whether the condition's offer is still open to a waiver: issued and not
-- past its response window, or accepted (owner only).
CREATE FUNCTION admissions.assert_waivable(p_condition_id uuid)
  RETURNS void
  LANGUAGE plpgsql
  STABLE
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_condition_status text;
  v_offer_status text;
  v_expires_at timestamptz;
BEGIN
  SELECT c.status, o.status, o.expires_at INTO v_condition_status, v_offer_status, v_expires_at
    FROM admissions.offer_conditions c
    JOIN admissions.offers o ON o.id = c.offer_id
   WHERE c.id = p_condition_id;
  IF v_condition_status IS DISTINCT FROM 'pending'
     OR v_offer_status IS NULL OR v_offer_status NOT IN ('issued', 'accepted') THEN
    RAISE EXCEPTION 'admissions.waiver_not_open: only a pending condition of a live offer is waived'
      USING ERRCODE = 'check_violation';
  END IF;
  -- The statement clock, as respond_to_offer() reads it (task 27).
  IF v_offer_status = 'issued' AND v_expires_at <= pg_catalog.clock_timestamp() THEN
    RAISE EXCEPTION 'admissions.offer_expired: the response window has passed'
      USING ERRCODE = 'check_violation';
  END IF;
END
$fn$;
COMMENT ON FUNCTION admissions.assert_waivable(uuid) IS
  'A pending condition of an issued (unexpired) or accepted offer (task 27b); owner only.';
REVOKE ALL ON FUNCTION admissions.assert_waivable(uuid) FROM PUBLIC;

-- The counsellor of the handling tenant requests a waiver of one pending
-- condition, with a reason code (CMS-ADM-03 "route exceptions to authorized
-- officer"). Returns the waiver's id (its request step).
CREATE FUNCTION admissions.request_condition_waiver(p_condition_id uuid, p_reason_code text)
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
  v_app := admissions.waiver_application(p_condition_id);
  PERFORM admissions.assert_offer_counsellor(v_app);
  PERFORM admissions.assert_waivable(p_condition_id);
  IF p_reason_code IS NULL OR p_reason_code NOT IN (
       'equivalent_evidence_held', 'condition_not_applicable', 'issued_in_error',
       'exceptional_circumstances') THEN
    RAISE EXCEPTION 'admissions.waiver_reason_invalid: not a waiver request reason'
      USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (SELECT 1 FROM admissions.condition_waiver_decisions d
              WHERE d.condition_id = p_condition_id) THEN
    RAISE EXCEPTION 'admissions.waiver_exists: this condition has a waiver already'
      USING ERRCODE = 'check_violation';
  END IF;
  -- The guard keeps the chain and sets its place.
  INSERT INTO admissions.condition_waiver_decisions (condition_id, application_id, sequence_no,
                                                     step, reason_code, decided_by,
                                                     acting_tenant_id)
  VALUES (p_condition_id, v_app.id, 1, 'requested', p_reason_code, app.person_id(),
          v_app.handling_tenant_id)
  RETURNING id INTO v_id;
  RETURN v_id;
END
$fn$;
COMMENT ON FUNCTION admissions.request_condition_waiver(uuid, text) IS
  'The counsellor of the handling tenant requests an HQ waiver of a pending offer condition with a reason code (CMS-ADM-04, Decisions 55; task 27b).';

-- An HQ admissions officer (`admissions.eligibility_exception.decide` on HQ)
-- approves or refuses an open waiver (p_waiver_id: its request step). The
-- first approval is recorded; a second, different officer completes it with
-- the gate's authorization (the API runs the gate first): the condition is
-- then `met` by `waiver`, and the applicant is told. Never the requester or
-- the applicant; the first approver never takes the second step (the guard
-- holds these too). Returns the new step's id.
CREATE FUNCTION admissions.decide_condition_waiver(p_waiver_id uuid, p_approve boolean,
                                                   p_reason_code text,
                                                   p_program_authorization_id uuid)
  RETURNS uuid
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
  v_condition uuid;
  v_app admissions.applications%ROWTYPE;
  v_last text;
  v_step text;
  v_id uuid;
BEGIN
  SELECT d.condition_id INTO v_condition FROM admissions.condition_waiver_decisions d
   WHERE d.id = p_waiver_id AND d.step = 'requested';
  IF v_condition IS NULL THEN
    RAISE EXCEPTION 'admissions.waiver_not_found: no such waiver' USING ERRCODE = 'P0002';
  END IF;
  v_app := admissions.waiver_application(v_condition);
  IF v_me IS NULL OR NOT (app.hq_tenant_id() = ANY (app.tenant_ids())) THEN
    RAISE EXCEPTION 'admissions.waiver_not_found: HQ is not in the caller''s scope'
      USING ERRCODE = 'P0002';
  END IF;
  IF NOT core.caller_holds_waiver_permission(app.hq_tenant_id(),
                                             'admissions.eligibility_exception.decide') THEN
    RAISE EXCEPTION 'admissions.permission_denied: an HQ admissions officer decides waivers'
      USING ERRCODE = '42501';
  END IF;
  IF v_app.person_id = v_me THEN
    RAISE EXCEPTION 'admissions.offer_self_decision: never on one''s own application'
      USING ERRCODE = '42501';
  END IF;
  IF p_approve IS NULL OR p_reason_code IS NULL
     OR (p_approve AND p_reason_code NOT IN ('equivalent_evidence_accepted',
                                             'condition_not_required',
                                             'exceptional_circumstances_accepted'))
     OR (NOT p_approve AND p_reason_code NOT IN ('condition_required',
                                                 'insufficient_evidence')) THEN
    RAISE EXCEPTION 'admissions.waiver_reason_invalid: not a waiver decision reason'
      USING ERRCODE = 'check_violation';
  END IF;
  -- The application lock (key 33) serialises the steps of one waiver.
  SELECT d.step INTO v_last FROM admissions.condition_waiver_decisions d
   WHERE d.condition_id = v_condition ORDER BY d.sequence_no DESC LIMIT 1;
  IF v_last NOT IN ('requested', 'first_approval') THEN
    RAISE EXCEPTION 'admissions.waiver_decided: the waiver has been decided'
      USING ERRCODE = 'check_violation';
  END IF;
  PERFORM admissions.assert_waivable(v_condition);
  v_step := CASE
    WHEN NOT p_approve THEN 'refused'
    WHEN v_last = 'first_approval' THEN 'approved'
    ELSE 'first_approval' END;
  IF v_step = 'approved' AND p_program_authorization_id IS NULL THEN
    RAISE EXCEPTION 'admissions.gate_required: an approved waiver keeps the gate''s authorization'
      USING ERRCODE = 'check_violation';
  END IF;
  INSERT INTO admissions.condition_waiver_decisions (condition_id, application_id, sequence_no,
                                                     step, reason_code, decided_by,
                                                     acting_tenant_id, program_authorization_id)
  VALUES (v_condition, v_app.id, 2, v_step, p_reason_code, v_me, app.hq_tenant_id(),
          CASE WHEN v_step = 'approved' THEN p_program_authorization_id END)
  RETURNING id INTO v_id;
  IF v_step = 'approved' THEN
    -- The waived condition counts as met (task 28 waits only for conditions
    -- that are not met); the method keeps that it was waived.
    UPDATE admissions.offer_conditions c
       SET status = 'met', method = 'waiver', document_id = NULL, decided_by = v_me,
           decided_at = pg_catalog.now()
     WHERE c.id = v_condition AND c.status = 'pending';
    IF NOT FOUND THEN
      RAISE EXCEPTION 'admissions.waiver_not_open: only a pending condition of a live offer is waived'
        USING ERRCODE = 'check_violation';
    END IF;
    PERFORM admissions.queue_applicant_notice(v_app, 'condition_decided', v_condition);
  END IF;
  RETURN v_id;
END
$fn$;
COMMENT ON FUNCTION admissions.decide_condition_waiver(uuid, boolean, text, uuid) IS
  'An HQ admissions officer approves (first, then a second officer completes with the gate''s authorization) or refuses a condition waiver, never the requester or the applicant (CMS-ADM-04, Decisions 55; task 27b).';

-- ---------------------------------------------------------------------------
-- Grants (they must match apps/api/src/platform/db/checks/rls-manifest.ts)
-- ---------------------------------------------------------------------------

GRANT SELECT ON admissions.condition_waiver_decisions TO app_api, app_api_hq;
GRANT SELECT ON admissions.condition_waiver_decisions TO fn_admissions_offers;
GRANT INSERT (condition_id, application_id, sequence_no, step, reason_code, decided_by,
              acting_tenant_id, program_authorization_id)
  ON admissions.condition_waiver_decisions TO fn_admissions_offers;

REVOKE ALL ON FUNCTION admissions.request_condition_waiver(uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION admissions.decide_condition_waiver(uuid, boolean, text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION admissions.request_condition_waiver(uuid, text),
  admissions.decide_condition_waiver(uuid, boolean, text, uuid) TO app_api;

-- Hand-overs. ALTER ... OWNER TO needs CREATE on the schema for the new
-- owner; granted only for the hand-over and revoked right after. The
-- owner-only helpers move too, so the definers call them as their owner.
GRANT CREATE ON SCHEMA admissions TO fn_admissions_offers;
ALTER FUNCTION admissions.waiver_application(uuid) OWNER TO fn_admissions_offers;
ALTER FUNCTION admissions.assert_waivable(uuid) OWNER TO fn_admissions_offers;
ALTER FUNCTION admissions.request_condition_waiver(uuid, text) OWNER TO fn_admissions_offers;
ALTER FUNCTION admissions.decide_condition_waiver(uuid, boolean, text, uuid)
  OWNER TO fn_admissions_offers;
REVOKE CREATE ON SCHEMA admissions FROM fn_admissions_offers;
