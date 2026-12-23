-- The equivalence and transfer-credit workflow (Milestone 1 task 56; SRS
-- CMS-ADM-06 "route foreign credential to approved equivalence workflow",
-- HEF-02 "no automatic equivalence between frameworks; transfer credit only
-- after authorized academic approval"; milestone Decisions 21; data model
-- 2.6; database design D2 kind H, D3, D8, D9; decision log 2026-12-26).
--
-- Who decides (AGENTS.md section 4 "AI proposes, services decide", "no sole
-- AI final decision"; no AI in this milestone):
--   1. A foreign-credential finding of the counsellor (task 26) is routed
--      here at once: the routing trigger opens a `foreign_credential`
--      request for it, in the same transaction.
--   2. The counsellor of the handling tenant asks for transfer credit (a
--      course of another institution) or prior-learning recognition
--      against one course of the applicant's program version, with the
--      evidence (an academic document, or the accessible alternative: a
--      video call or post, CMS-ADM-02).
--   3. Only HQ equivalence approvers (`admissions.equivalence.decide` on HQ,
--      role `equivalence_approver`, task 65) decide: two different
--      approvers approve (first_approval, then approved); either refuses
--      (refused); never the requester, never the applicant. Every decision
--      carries a reason code. A transfer between two credit frameworks is
--      approved only through an approved curriculum.equivalence_mappings row
--      that names both (HEF-02); within one framework the approvers may
--      assess it without a mapping. The awarded credits are the target
--      course version's, never typed by a person.
--   4. The outcome of a foreign credential feeds task 26's evaluation: the
--      completing decision adds a result finding for the same check
--      (approved: met; refused: not_met, the "not equivalent" record) with
--      this request's id, and the foreign-credential finding no longer
--      blocks (see "Feeding eligibility"). The rule then decides as usual;
--      after a not_met only the HQ exception route remains (task 26).
--   5. An approved transfer credit is listed by readApprovedTransferCredits()
--      for the student record and course enrollment (tasks 28, 29), which
--      store it as sis.external_credits (no sis.students table exists yet).
--
-- admissions.credit_transfer_requests and credit_transfer_decisions are kind
-- H children of applications: append-only (D8), readable by whoever may read
-- the application (its policies), written only by the definers below (owner
-- fn_admissions_equivalence), which check the caller's permission again in
-- the database (core.caller_holds_equivalence_permission()), never trust a
-- person or a tenant from a parameter, and serialise the writes of one
-- application under advisory key 33 (keyed class 73868533, hashtext of the
-- application id), the eligibility lock: an equivalence result is an
-- eligibility write.
--
-- Feeding eligibility without replacing task 26's definers (they belong to
-- fn_admissions_eligibility, so no migration can replace their bodies):
-- - a RESTRICTIVE select policy hides a foreign-credential finding whose
--   request has its completing decision from the eligibility and offer
--   definers only (fn_admissions_eligibility, fn_admissions_offers), so
--   their sticky-block checks no longer see it; every other reader still
--   sees the whole history;
-- - a guard trigger refuses any later finding for a check with an
--   equivalence result unless it repeats that result (carried into a newer
--   rule version), so nobody can overwrite the approvers' outcome; the
--   result finding's request id is set only by fn_admissions_equivalence
--   (its column grant).
-- A foreign credential without a completed decision keeps blocking as
-- before (fail closed).
--
-- Squawk: sequence numbers and credit amounts are small bounded integers.
-- squawk-ignore-file prefer-bigint-over-int
--
-- migration-safety: allow AUDIT_SCHEMA -- reason: the text gate reads `BEFORE TRUNCATE ON` and the functions' `SELECT ... INTO` as unqualified DML or TRUNCATE in a file whose functions set search_path; every table is schema-qualified and nothing touches the audit schema
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: definers owned by the NOLOGIN fn_admissions_equivalence (D3), executable only by the roles FUNCTION_GRANTS lists; exact grants of the RLS manifest entries; an exact column read grant on core.files for the approver's document reader (the applicant uploads on the HQ tenant only)

-- ---------------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------------

CREATE TABLE admissions.credit_transfer_requests (
  id uuid PRIMARY KEY DEFAULT app.uuidv7(),
  application_id uuid NOT NULL REFERENCES admissions.applications (id),
  kind text NOT NULL CONSTRAINT credit_transfer_requests_kind_known
    CHECK (kind IN ('foreign_credential', 'transfer_credit', 'prior_learning')),
  -- A foreign credential: the finding it was routed from, its check and the
  -- rule version (curriculum, loose).
  eligibility_check_id uuid REFERENCES admissions.eligibility_checks (id),
  check_code text CONSTRAINT credit_transfer_requests_check_format
    CHECK (check_code ~ '^[a-z][a-z0-9_]{0,39}$'),
  rule_version_id uuid,
  -- Transfer credit and prior learning: the IVU course version of the
  -- applicant's program version it is asked for (curriculum, loose).
  target_course_version_id uuid,
  -- Where the credit or learning comes from (no personal data: an
  -- institution or employer and a course code, as the applicant's document
  -- names them).
  -- No control or invisible formatting characters (zero-width and
  -- direction marks), which would hide a second spelling of one source.
  source_institution text CONSTRAINT credit_transfer_requests_institution_shape
    CHECK (char_length(source_institution) BETWEEN 1 AND 200
           AND source_institution !~ '[[:cntrl:]]'
           AND source_institution !~ '[\u00ad\u200b-\u200f\u2028-\u202f\u2060-\u206f\ufeff]'),
  source_course_code text CONSTRAINT credit_transfer_requests_course_format
    CHECK (source_course_code ~ '^[A-Za-z0-9][A-Za-z0-9 ._/-]{0,39}$'),
  source_course_title text CONSTRAINT credit_transfer_requests_title_shape
    CHECK (char_length(source_course_title) BETWEEN 1 AND 200
           AND source_course_title !~ '[[:cntrl:]]'),
  source_credits_x100 integer CONSTRAINT credit_transfer_requests_credits_range
    CHECK (source_credits_x100 BETWEEN 1 AND 100000),
  source_credit_type text,
  -- The evidence: one of the application's documents, or the accessible
  -- alternative (CMS-ADM-02); a foreign credential repeats its finding's.
  method text NOT NULL CONSTRAINT credit_transfer_requests_method_known
    CHECK (method IN ('document', 'video_call', 'post')),
  document_id uuid REFERENCES admissions.application_documents (id),
  -- The counsellor, and the tenant whose role they used (the handling one).
  requested_by uuid NOT NULL,
  requested_for_tenant_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  CONSTRAINT credit_transfer_requests_document_method
    CHECK ((method = 'document') = (document_id IS NOT NULL)),
  CONSTRAINT credit_transfer_requests_kind_fields CHECK (
    (kind = 'foreign_credential'
     AND eligibility_check_id IS NOT NULL AND check_code IS NOT NULL
     AND rule_version_id IS NOT NULL AND target_course_version_id IS NULL
     AND source_institution IS NULL AND source_course_code IS NULL
     AND source_course_title IS NULL AND source_credits_x100 IS NULL
     AND source_credit_type IS NULL)
    OR (kind = 'transfer_credit'
        AND eligibility_check_id IS NULL AND check_code IS NULL AND rule_version_id IS NULL
        AND target_course_version_id IS NOT NULL AND source_institution IS NOT NULL
        AND source_course_code IS NOT NULL AND source_credits_x100 IS NOT NULL
        AND source_credit_type IS NOT NULL)
    OR (kind = 'prior_learning'
        AND eligibility_check_id IS NULL AND check_code IS NULL AND rule_version_id IS NULL
        AND target_course_version_id IS NOT NULL AND source_institution IS NOT NULL
        AND source_course_code IS NULL AND source_credits_x100 IS NULL
        AND source_credit_type IS NULL)),
  -- One request per routed finding.
  CONSTRAINT credit_transfer_requests_check_unique UNIQUE (eligibility_check_id)
);
COMMENT ON TABLE admissions.credit_transfer_requests IS
  'Equivalence, transfer-credit and prior-learning requests of an application (CMS-ADM-06, HEF-02; task 56): append-only.';
COMMENT ON COLUMN admissions.credit_transfer_requests.id IS 'class=internal';
COMMENT ON COLUMN admissions.credit_transfer_requests.application_id IS 'class=internal';
COMMENT ON COLUMN admissions.credit_transfer_requests.kind IS 'class=internal';
COMMENT ON COLUMN admissions.credit_transfer_requests.eligibility_check_id IS 'class=internal';
COMMENT ON COLUMN admissions.credit_transfer_requests.check_code IS 'class=internal';
COMMENT ON COLUMN admissions.credit_transfer_requests.rule_version_id IS 'class=internal';
COMMENT ON COLUMN admissions.credit_transfer_requests.target_course_version_id IS 'class=internal';
COMMENT ON COLUMN admissions.credit_transfer_requests.source_institution IS 'class=confidential';
COMMENT ON COLUMN admissions.credit_transfer_requests.source_course_code IS 'class=confidential';
COMMENT ON COLUMN admissions.credit_transfer_requests.source_course_title IS 'class=confidential';
COMMENT ON COLUMN admissions.credit_transfer_requests.source_credits_x100 IS 'class=confidential';
COMMENT ON COLUMN admissions.credit_transfer_requests.source_credit_type IS 'class=internal';
COMMENT ON COLUMN admissions.credit_transfer_requests.method IS 'class=internal';
COMMENT ON COLUMN admissions.credit_transfer_requests.document_id IS 'class=internal';
COMMENT ON COLUMN admissions.credit_transfer_requests.requested_by IS 'class=internal';
COMMENT ON COLUMN admissions.credit_transfer_requests.requested_for_tenant_id IS 'class=internal';
COMMENT ON COLUMN admissions.credit_transfer_requests.created_at IS 'class=internal';
CREATE INDEX credit_transfer_requests_application_idx
  ON admissions.credit_transfer_requests (application_id, created_at);
CREATE INDEX credit_transfer_requests_document_idx
  ON admissions.credit_transfer_requests (document_id) WHERE document_id IS NOT NULL;

CREATE TABLE admissions.credit_transfer_decisions (
  id uuid PRIMARY KEY DEFAULT app.uuidv7(),
  request_id uuid NOT NULL REFERENCES admissions.credit_transfer_requests (id),
  -- The decision's place in the request's chain, and the one before it.
  sequence_no integer NOT NULL
    CONSTRAINT credit_transfer_decisions_sequence_positive CHECK (sequence_no BETWEEN 1 AND 2),
  follows_decision_id uuid REFERENCES admissions.credit_transfer_decisions (id),
  outcome text NOT NULL CONSTRAINT credit_transfer_decisions_outcome_known
    CHECK (outcome IN ('first_approval', 'approved', 'refused')),
  -- The approver (always the signed-in caller; the guard checks it).
  decided_by uuid NOT NULL,
  reason_code text NOT NULL CONSTRAINT credit_transfer_decisions_reason_known CHECK (
    reason_code IN ('equivalent_qualification', 'mapping_applies', 'assessed_equivalent',
                    'learning_outcomes_met', 'not_equivalent', 'insufficient_evidence',
                    'level_not_comparable')),
  -- The approved mapping an approval rests on (curriculum, loose); the
  -- completing approval names the same one as the first.
  mapping_id uuid,
  -- The credit an approved transfer or prior-learning request awards: the
  -- target course version's credits and type, never typed by a person.
  awarded_credits_x100 integer CONSTRAINT credit_transfer_decisions_awarded_range
    CHECK (awarded_credits_x100 BETWEEN 0 AND 100000),
  awarded_credit_type text,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  CONSTRAINT credit_transfer_decisions_sequence_unique UNIQUE (request_id, sequence_no),
  CONSTRAINT credit_transfer_decisions_chain
    CHECK ((sequence_no = 1) = (follows_decision_id IS NULL)),
  CONSTRAINT credit_transfer_decisions_awarded_pair
    CHECK ((awarded_credits_x100 IS NULL) = (awarded_credit_type IS NULL)),
  CONSTRAINT credit_transfer_decisions_awarded_only_approved
    CHECK (awarded_credits_x100 IS NULL OR outcome = 'approved'),
  CONSTRAINT credit_transfer_decisions_refusal_unmapped
    CHECK (outcome <> 'refused' OR mapping_id IS NULL)
);
COMMENT ON TABLE admissions.credit_transfer_decisions IS
  'Append-only decisions of equivalence approvers: two different approvers approve, either refuses (HEF-02; task 56); never AI.';
COMMENT ON COLUMN admissions.credit_transfer_decisions.id IS 'class=internal';
COMMENT ON COLUMN admissions.credit_transfer_decisions.request_id IS 'class=internal';
COMMENT ON COLUMN admissions.credit_transfer_decisions.sequence_no IS 'class=internal';
COMMENT ON COLUMN admissions.credit_transfer_decisions.follows_decision_id IS 'class=internal';
COMMENT ON COLUMN admissions.credit_transfer_decisions.outcome IS 'class=confidential';
COMMENT ON COLUMN admissions.credit_transfer_decisions.decided_by IS 'class=internal';
COMMENT ON COLUMN admissions.credit_transfer_decisions.reason_code IS 'class=confidential';
COMMENT ON COLUMN admissions.credit_transfer_decisions.mapping_id IS 'class=internal';
COMMENT ON COLUMN admissions.credit_transfer_decisions.awarded_credits_x100 IS 'class=confidential';
COMMENT ON COLUMN admissions.credit_transfer_decisions.awarded_credit_type IS 'class=internal';
COMMENT ON COLUMN admissions.credit_transfer_decisions.created_at IS 'class=internal';
CREATE INDEX credit_transfer_decisions_follows_idx
  ON admissions.credit_transfer_decisions (follows_decision_id)
  WHERE follows_decision_id IS NOT NULL;
CREATE INDEX credit_transfer_decisions_outcome_idx
  ON admissions.credit_transfer_decisions (outcome, request_id);

-- The result finding of an equivalence decision names its request (loose:
-- set only by fn_admissions_equivalence, whose column grant alone holds it).
ALTER TABLE admissions.eligibility_checks ADD COLUMN credit_transfer_request_id uuid;
COMMENT ON COLUMN admissions.eligibility_checks.credit_transfer_request_id IS 'class=internal';

-- Append-only (D8): no update, delete or truncate by any role.
CREATE TRIGGER append_only_row BEFORE UPDATE OR DELETE ON admissions.credit_transfer_requests
  FOR EACH ROW EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER append_only_truncate BEFORE TRUNCATE ON admissions.credit_transfer_requests
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER append_only_row BEFORE UPDATE OR DELETE ON admissions.credit_transfer_decisions
  FOR EACH ROW EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER append_only_truncate BEFORE TRUNCATE ON admissions.credit_transfer_decisions
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();

-- ---------------------------------------------------------------------------
-- The decision chain (guard trigger, for every writer)
-- ---------------------------------------------------------------------------

-- Each decision follows the request's latest one by exactly one step:
--   (none)          -> first_approval | refused
--   first_approval  -> approved | refused   (a second, different approver;
--                                            an approval names the first
--                                            approval's mapping)
-- Nothing follows approved or refused. The decider is the signed-in caller,
-- never the requester; the trigger sets the place in the chain itself.
CREATE FUNCTION admissions.guard_credit_transfer_decision() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
  v_request admissions.credit_transfer_requests%ROWTYPE;
  v_last admissions.credit_transfer_decisions%ROWTYPE;
BEGIN
  IF v_me IS NULL OR NEW.decided_by IS DISTINCT FROM v_me THEN
    RAISE EXCEPTION 'admissions.permission_denied: a decision is the signed-in caller''s'
      USING ERRCODE = '42501';
  END IF;
  SELECT r.* INTO v_request FROM admissions.credit_transfer_requests r WHERE r.id = NEW.request_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'admissions.credit_transfer_not_found: no such request' USING ERRCODE = 'P0002';
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(73868533,
                                          pg_catalog.hashtext(v_request.application_id::text));
  IF v_request.requested_by = v_me THEN
    RAISE EXCEPTION 'admissions.equivalence_self_decision: the requester never decides the request'
      USING ERRCODE = '42501';
  END IF;
  SELECT d.* INTO v_last
    FROM admissions.credit_transfer_decisions d
   WHERE d.request_id = NEW.request_id
   ORDER BY d.sequence_no DESC
   LIMIT 1;
  IF NOT FOUND THEN
    IF NEW.outcome NOT IN ('first_approval', 'refused') THEN
      RAISE EXCEPTION 'admissions.credit_transfer_step_invalid: a request is approved first or refused'
        USING ERRCODE = 'check_violation';
    END IF;
    NEW.sequence_no := 1;
    NEW.follows_decision_id := NULL;
  ELSIF v_last.outcome = 'first_approval' THEN
    IF NEW.outcome NOT IN ('approved', 'refused') THEN
      RAISE EXCEPTION 'admissions.credit_transfer_step_invalid: a first approval is completed or refused'
        USING ERRCODE = 'check_violation';
    END IF;
    -- Two different approvers (HEF-02 "authorized academic approval" with
    -- a second approval, task 65).
    IF v_last.decided_by = v_me THEN
      RAISE EXCEPTION 'admissions.equivalence_second_approver_required: a second, different approver completes the approval'
        USING ERRCODE = '42501';
    END IF;
    IF NEW.outcome = 'approved' AND NEW.mapping_id IS DISTINCT FROM v_last.mapping_id THEN
      RAISE EXCEPTION 'admissions.equivalence_mapping_mismatch: the completing approval names the first approval''s mapping'
        USING ERRCODE = 'check_violation';
    END IF;
    NEW.sequence_no := 2;
    NEW.follows_decision_id := v_last.id;
  ELSE
    RAISE EXCEPTION 'admissions.credit_transfer_decided: the request has been decided'
      USING ERRCODE = 'check_violation';
  END IF;
  NEW.created_at := pg_catalog.clock_timestamp();
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION admissions.guard_credit_transfer_decision() IS
  'The credit-transfer decision chain: two different approvers approve, either refuses, never the requester (HEF-02; task 56, D8).';
-- A trigger function: triggers run it without an EXECUTE check.
REVOKE ALL ON FUNCTION admissions.guard_credit_transfer_decision() FROM PUBLIC;
CREATE TRIGGER guard_decision BEFORE INSERT ON admissions.credit_transfer_decisions
  FOR EACH ROW EXECUTE FUNCTION admissions.guard_credit_transfer_decision();

-- ---------------------------------------------------------------------------
-- Feeding eligibility (task 26)
-- ---------------------------------------------------------------------------

-- Whether a foreign-credential finding no longer blocks: its request was
-- approved (equivalent), or refused (not equivalent) while the rule in
-- force (as task 26's eligibility_rule_in_force() picks it) still has the
-- refused check, so the not_met result is what the rule evaluates. If a
-- newer rule drops or renames the refused check, the finding blocks again
-- (fail closed, commit security review of task 56): a refusal must never
-- vanish with a rule change. A definer, so the restrictive policy below
-- reads the requests and rules without the eligibility owner reading them.
CREATE FUNCTION admissions.foreign_credential_settled(p_check_id uuid)
  RETURNS boolean
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
  SELECT EXISTS (
    SELECT 1
      FROM admissions.credit_transfer_requests r
      JOIN admissions.credit_transfer_decisions d ON d.request_id = r.id
     WHERE r.eligibility_check_id = p_check_id
       AND (d.outcome = 'approved'
            OR (d.outcome = 'refused'
                AND EXISTS (
                  SELECT 1
                    FROM admissions.applications a
                    CROSS JOIN LATERAL (
                      SELECT v.checks
                        FROM curriculum.eligibility_rule_versions v
                       WHERE v.program_version_id = a.program_version_id
                         AND v.status = 'approved'
                         AND v.effective_from <= (pg_catalog.now() AT TIME ZONE 'UTC')::date
                       ORDER BY v.effective_from DESC, v.version_no DESC
                       LIMIT 1) rule
                    CROSS JOIN LATERAL pg_catalog.jsonb_array_elements(rule.checks) e
                   WHERE a.id = r.application_id
                     AND e.value ->> 'code' = r.check_code))))
$fn$;
COMMENT ON FUNCTION admissions.foreign_credential_settled(uuid) IS
  'A foreign-credential finding that no longer blocks: approved, or refused under a check of the rule in force (CMS-ADM-06; task 56).';

-- Routes a foreign-credential finding to the workflow (CMS-ADM-06
-- acceptance): one request, in the finding's own transaction, by the
-- counsellor who recorded it. A finding written outside a person's session
-- (a migration or an operator) is not routed and keeps blocking (fail
-- closed).
CREATE FUNCTION admissions.route_foreign_credential() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF app.person_id() IS NULL OR NEW.recorded_by IS DISTINCT FROM app.person_id() THEN
    RETURN NULL;
  END IF;
  INSERT INTO admissions.credit_transfer_requests (application_id, kind, eligibility_check_id,
                                                   check_code, rule_version_id, method,
                                                   document_id, requested_by,
                                                   requested_for_tenant_id)
  VALUES (NEW.application_id, 'foreign_credential', NEW.id, NEW.check_code, NEW.rule_version_id,
          NEW.method, NEW.document_id, NEW.recorded_by, NEW.recorded_for_tenant_id);
  RETURN NULL;
END
$fn$;
COMMENT ON FUNCTION admissions.route_foreign_credential() IS
  'Opens the equivalence request of a foreign-credential finding (CMS-ADM-06; task 56).';
REVOKE ALL ON FUNCTION admissions.route_foreign_credential() FROM PUBLIC;
CREATE TRIGGER route_foreign_credential AFTER INSERT ON admissions.eligibility_checks
  FOR EACH ROW WHEN (NEW.finding = 'foreign_credential')
  EXECUTE FUNCTION admissions.route_foreign_credential();

-- Once a check has an equivalence result, nobody changes it (the
-- approvers' outcome is final; only the HQ exception route of task 26
-- follows a not_met). A later finding for the check may only repeat the
-- result, so the counsellor can carry it into a rule version approved after
-- the decision (domain review of task 56), never alter or re-route it. The
-- result itself carries its request id.
CREATE FUNCTION admissions.guard_equivalence_result() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_result text;
BEGIN
  IF NEW.credit_transfer_request_id IS NOT NULL THEN
    RETURN NEW;
  END IF;
  SELECT c.finding INTO v_result
    FROM admissions.eligibility_checks c
   WHERE c.application_id = NEW.application_id
     AND c.check_code = NEW.check_code
     AND c.credit_transfer_request_id IS NOT NULL
   ORDER BY c.created_at DESC, c.id DESC
   LIMIT 1;
  IF FOUND AND NEW.finding IS DISTINCT FROM v_result THEN
    RAISE EXCEPTION 'admissions.equivalence_settled: the equivalence decision is this check''s finding'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION admissions.guard_equivalence_result() IS
  'No finding replaces an equivalence result for its check (CMS-ADM-06, HEF-02; task 56).';
REVOKE ALL ON FUNCTION admissions.guard_equivalence_result() FROM PUBLIC;
CREATE TRIGGER guard_equivalence_result BEFORE INSERT ON admissions.eligibility_checks
  FOR EACH ROW EXECUTE FUNCTION admissions.guard_equivalence_result();

-- The appeal's independence (Decisions 50, task 27): nobody who took part in
-- the application's equivalence or transfer-credit requests (as requester
-- or approver) decides its appeal. Task 27's appeal definer belongs to
-- fn_admissions_offers and cannot see these tables, so this definer trigger
-- (owner fn_admissions_equivalence) keeps the rule for every writer
-- (domain review of task 56).
CREATE FUNCTION admissions.guard_appeal_equivalence_independence() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_deciders uuid[] := ARRAY[]::uuid[];
BEGIN
  IF NEW.first_upheld_by IS DISTINCT FROM OLD.first_upheld_by THEN
    v_deciders := v_deciders || NEW.first_upheld_by;
  END IF;
  IF NEW.decided_by IS DISTINCT FROM OLD.decided_by THEN
    v_deciders := v_deciders || NEW.decided_by;
  END IF;
  IF pg_catalog.cardinality(pg_catalog.array_remove(v_deciders, NULL)) = 0 THEN
    RETURN NEW;
  END IF;
  IF EXISTS (SELECT 1 FROM admissions.credit_transfer_requests r
              WHERE r.application_id = NEW.application_id
                AND (r.requested_by = ANY (v_deciders)
                     OR EXISTS (SELECT 1 FROM admissions.credit_transfer_decisions d
                                 WHERE d.request_id = r.id
                                   AND d.decided_by = ANY (v_deciders)))) THEN
    RAISE EXCEPTION 'admissions.appeal_independence_required: a person with no part in the application''s equivalence decides the appeal'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION admissions.guard_appeal_equivalence_independence() IS
  'No requester or approver of the application''s equivalence requests decides its appeal (Decisions 50; task 56).';
REVOKE ALL ON FUNCTION admissions.guard_appeal_equivalence_independence() FROM PUBLIC;
CREATE TRIGGER guard_equivalence_independence BEFORE UPDATE ON admissions.decision_appeals
  FOR EACH ROW EXECUTE FUNCTION admissions.guard_appeal_equivalence_independence();

-- ---------------------------------------------------------------------------
-- Row-level security
-- ---------------------------------------------------------------------------

ALTER TABLE admissions.credit_transfer_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE admissions.credit_transfer_requests FORCE ROW LEVEL SECURITY;
ALTER TABLE admissions.credit_transfer_decisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE admissions.credit_transfer_decisions FORCE ROW LEVEL SECURITY;

-- The rows follow their application's visibility (data model 2.6 child
-- policy): the applicant, the handling tenant's staff (never a withdrawn
-- application) and HQ through all-tenant scope. Only the owner writes.
CREATE POLICY parent_select ON admissions.credit_transfer_requests FOR SELECT TO app_api
  USING (application_id IN (SELECT a.id FROM admissions.applications a));
CREATE POLICY hq_select ON admissions.credit_transfer_requests FOR SELECT TO app_api_hq
  USING ((SELECT app.scope_all())
         AND application_id IN (SELECT a.id FROM admissions.applications a));
CREATE POLICY equivalence_select ON admissions.credit_transfer_requests FOR SELECT
  TO fn_admissions_equivalence USING (true);
CREATE POLICY equivalence_insert ON admissions.credit_transfer_requests FOR INSERT
  TO fn_admissions_equivalence WITH CHECK (requested_by = (SELECT app.person_id()));

CREATE POLICY parent_select ON admissions.credit_transfer_decisions FOR SELECT TO app_api
  USING (request_id IN (SELECT r.id FROM admissions.credit_transfer_requests r));
CREATE POLICY hq_select ON admissions.credit_transfer_decisions FOR SELECT TO app_api_hq
  USING ((SELECT app.scope_all())
         AND request_id IN (SELECT r.id FROM admissions.credit_transfer_requests r));
CREATE POLICY equivalence_select ON admissions.credit_transfer_decisions FOR SELECT
  TO fn_admissions_equivalence USING (true);
CREATE POLICY equivalence_insert ON admissions.credit_transfer_decisions FOR INSERT
  TO fn_admissions_equivalence WITH CHECK (decided_by = (SELECT app.person_id()));

-- The owner reads submitted applications, their documents and findings, and
-- adds the result finding of a completed foreign-credential decision.
CREATE POLICY equivalence_select ON admissions.applications FOR SELECT
  TO fn_admissions_equivalence USING (submitted_at IS NOT NULL);
CREATE POLICY equivalence_select ON admissions.application_documents FOR SELECT
  TO fn_admissions_equivalence USING (true);
CREATE POLICY equivalence_select ON admissions.eligibility_checks FOR SELECT
  TO fn_admissions_equivalence USING (true);
CREATE POLICY equivalence_insert ON admissions.eligibility_checks FOR INSERT
  TO fn_admissions_equivalence
  WITH CHECK (recorded_by = (SELECT app.person_id()) AND credit_transfer_request_id IS NOT NULL);
CREATE POLICY equivalence_select ON admissions.eligibility_decisions FOR SELECT
  TO fn_admissions_equivalence USING (true);
CREATE POLICY admissions_equivalence_select ON core.files FOR SELECT
  TO fn_admissions_equivalence
  USING (tenant_id = app.hq_tenant_id() AND purpose = 'admissions.evidence');

-- A decided foreign credential no longer blocks the eligibility and offer
-- definers (task 26's sticky checks); see the header.
CREATE POLICY equivalence_settled ON admissions.eligibility_checks AS RESTRICTIVE FOR SELECT
  TO fn_admissions_eligibility, fn_admissions_offers
  USING (finding <> 'foreign_credential' OR NOT admissions.foreign_credential_settled(id));

-- ---------------------------------------------------------------------------
-- The source course key (invoker, immutable)
-- ---------------------------------------------------------------------------

-- One key per source course, whatever the spelling (commit security review
-- of task 56): the institution lower case, trimmed, runs of spaces as one;
-- the course code lower case without spaces, dots, slashes or hyphens. Two
-- requests with the same key are the same course, so its credits are
-- stated once and spent once.
CREATE FUNCTION admissions.source_course_key(p_institution text, p_course_code text)
  RETURNS text
  LANGUAGE sql
  IMMUTABLE
  SET search_path = pg_catalog, pg_temp
  RETURN pg_catalog.regexp_replace(pg_catalog.lower(pg_catalog.btrim(p_institution)), '\s+', ' ', 'g')
    || '|' || pg_catalog.regexp_replace(pg_catalog.lower(p_course_code), '[ ._/-]', '', 'g');
COMMENT ON FUNCTION admissions.source_course_key(text, text) IS
  'The spelling-independent key of a source course (HEF-02; task 56).';
REVOKE ALL ON FUNCTION admissions.source_course_key(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION admissions.source_course_key(text, text)
  TO app_api, fn_admissions_equivalence;

-- ---------------------------------------------------------------------------
-- Owner-only helpers (no EXECUTE for anyone else)
-- ---------------------------------------------------------------------------

-- The submitted application a step acts on, with its writes serialised
-- (advisory key 33), or `admissions.application_not_found`.
CREATE FUNCTION admissions.equivalence_application(p_application_id uuid)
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
COMMENT ON FUNCTION admissions.equivalence_application(uuid) IS
  'The submitted application of an equivalence step, under advisory key 33 (task 56); owner only.';
REVOKE ALL ON FUNCTION admissions.equivalence_application(uuid) FROM PUBLIC;

-- The HQ approver's wall: HQ is in the caller's scope, the caller holds
-- `admissions.equivalence.decide` on HQ, and never on their own application.
CREATE FUNCTION admissions.assert_equivalence_approver(p_app admissions.applications)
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
  IF NOT core.caller_holds_equivalence_permission(app.hq_tenant_id(),
                                                  'admissions.equivalence.decide') THEN
    RAISE EXCEPTION 'admissions.permission_denied: an HQ equivalence approver decides'
      USING ERRCODE = '42501';
  END IF;
  IF p_app.person_id = app.person_id() THEN
    RAISE EXCEPTION 'admissions.equivalence_self_decision: never on one''s own application'
      USING ERRCODE = '42501';
  END IF;
END
$fn$;
COMMENT ON FUNCTION admissions.assert_equivalence_approver(admissions.applications) IS
  'The caller holds admissions.equivalence.decide on HQ, in scope, and is not the applicant (task 56); owner only.';
REVOKE ALL ON FUNCTION admissions.assert_equivalence_approver(admissions.applications) FROM PUBLIC;

-- ---------------------------------------------------------------------------
-- Curriculum facts (definers: app_api reads them without reading curriculum
-- in an admissions transaction, D9)
-- ---------------------------------------------------------------------------

-- The course of one course version, with its credits.
CREATE FUNCTION admissions.credit_transfer_course(p_course_version_id uuid)
  RETURNS TABLE (course_id uuid, code text, title text, credits_x100 integer, credit_type text)
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
  SELECT c.id, c.code, c.title, v.credits_x100, v.credit_type
    FROM curriculum.course_versions v
    JOIN curriculum.courses c ON c.id = v.course_id
   WHERE v.id = p_course_version_id
$fn$;
COMMENT ON FUNCTION admissions.credit_transfer_course(uuid) IS
  'The course, credits and credit type of a course version (HEF-02; task 56).';

-- The approved mappings in force today (UTC) that fit a transfer: the same
-- institution and course (case-insensitive), the source credit type of an
-- approved framework version, at most the source credits, and the target
-- course version's course.
CREATE FUNCTION admissions.matching_equivalence_mappings(p_source_institution text,
                                                         p_source_course_code text,
                                                         p_source_credit_type text,
                                                         p_source_credits_x100 integer,
                                                         p_target_course_version_id uuid)
  RETURNS TABLE (id uuid, source_institution text, source_course_code text,
                 source_credit_type text, framework_version_no integer,
                 min_source_credits_x100 integer, target_course_id uuid, valid_from date,
                 valid_to date)
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
  SELECT m.id, m.source_institution, m.source_course_code, f.credit_type, f.version_no,
         m.min_source_credits_x100, m.target_course_id, m.valid_from, m.valid_to
    FROM curriculum.equivalence_mappings m
    JOIN curriculum.credit_framework_versions f ON f.id = m.source_framework_version_id
    JOIN curriculum.course_versions v ON v.course_id = m.target_course_id
   WHERE v.id = p_target_course_version_id
     AND m.status = 'approved' AND f.status = 'approved'
     AND m.valid_from <= (pg_catalog.now() AT TIME ZONE 'UTC')::date
     AND (m.valid_to IS NULL OR m.valid_to > (pg_catalog.now() AT TIME ZONE 'UTC')::date)
     AND f.effective_from <= (pg_catalog.now() AT TIME ZONE 'UTC')::date
     AND pg_catalog.lower(m.source_institution) = pg_catalog.lower(p_source_institution)
     AND pg_catalog.lower(m.source_course_code) = pg_catalog.lower(p_source_course_code)
     AND f.credit_type = p_source_credit_type
     AND m.min_source_credits_x100 <= p_source_credits_x100
   ORDER BY m.id
   LIMIT 20
$fn$;
COMMENT ON FUNCTION admissions.matching_equivalence_mappings(text, text, text, integer, uuid) IS
  'The approved equivalence mappings in force that fit a transfer (HEF-02; task 56).';

-- ---------------------------------------------------------------------------
-- Counsellor step (definer, owner fn_admissions_equivalence)
-- ---------------------------------------------------------------------------

-- The counsellor of the handling tenant asks for transfer credit or
-- prior-learning recognition against one course of the application's
-- program version, with its evidence. At most one live request per target
-- course (a refused one may be asked again with new evidence) and at most
-- 20 requests per application.
CREATE FUNCTION admissions.request_credit_transfer(p_application_id uuid, p_kind text,
                                                   p_target_course_version_id uuid,
                                                   p_source_institution text,
                                                   p_source_course_code text,
                                                   p_source_course_title text,
                                                   p_source_credits_x100 integer,
                                                   p_source_credit_type text,
                                                   p_method text, p_document_id uuid)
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
  v_app := admissions.equivalence_application(p_application_id);
  IF NOT (v_app.handling_tenant_id = ANY (app.tenant_ids())) THEN
    RAISE EXCEPTION 'admissions.application_not_found: not handled in the caller''s scope'
      USING ERRCODE = 'P0002';
  END IF;
  IF NOT core.caller_holds_equivalence_permission(v_app.handling_tenant_id,
                                                  'admissions.application.review') THEN
    RAISE EXCEPTION 'admissions.permission_denied: the counsellor of the handling tenant asks'
      USING ERRCODE = '42501';
  END IF;
  IF v_app.person_id = app.person_id() THEN
    RAISE EXCEPTION 'admissions.equivalence_self_decision: never on one''s own application'
      USING ERRCODE = '42501';
  END IF;
  IF v_app.status NOT IN ('submitted', 'under_review', 'waitlisted', 'offer_made', 'accepted') THEN
    RAISE EXCEPTION 'admissions.application_not_open: a request needs a live application'
      USING ERRCODE = 'check_violation';
  END IF;
  IF p_kind IS NULL OR p_kind NOT IN ('transfer_credit', 'prior_learning')
     OR p_method IS NULL OR p_method NOT IN ('document', 'video_call', 'post')
     OR ((p_method = 'document') <> (p_document_id IS NOT NULL)) THEN
    RAISE EXCEPTION 'admissions.credit_transfer_invalid: kind, method and document'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM curriculum.program_version_courses pc
                  WHERE pc.program_version_id = v_app.program_version_id
                    AND pc.course_version_id = p_target_course_version_id) THEN
    RAISE EXCEPTION 'admissions.credit_transfer_course_invalid: not a course of the application''s program version'
      USING ERRCODE = 'check_violation';
  END IF;
  IF p_kind = 'transfer_credit' AND (p_source_credit_type IS NULL OR NOT EXISTS (
       SELECT 1 FROM curriculum.credit_types t WHERE t.code = p_source_credit_type)) THEN
    RAISE EXCEPTION 'admissions.credit_transfer_invalid: an unknown credit type'
      USING ERRCODE = 'check_violation';
  END IF;
  IF p_document_id IS NOT NULL THEN
    SELECT d.kind INTO v_kind FROM admissions.application_documents d
     WHERE d.id = p_document_id AND d.application_id = v_app.id;
    IF v_kind IS NULL OR v_kind NOT IN ('transcript', 'other') THEN
      RAISE EXCEPTION 'admissions.credit_transfer_document_invalid: an academic document of the application'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  IF (SELECT pg_catalog.count(*) FROM admissions.credit_transfer_requests r
       WHERE r.application_id = v_app.id AND r.kind <> 'foreign_credential') >= 20 THEN
    RAISE EXCEPTION 'admissions.credit_transfer_limit: too many requests for this application'
      USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (SELECT 1 FROM admissions.credit_transfer_requests r
              WHERE r.application_id = v_app.id
                AND r.target_course_version_id = p_target_course_version_id
                AND NOT EXISTS (SELECT 1 FROM admissions.credit_transfer_decisions d
                                 WHERE d.request_id = r.id AND d.outcome = 'refused')) THEN
    RAISE EXCEPTION 'admissions.credit_transfer_duplicate: a live request exists for this course'
      USING ERRCODE = 'check_violation';
  END IF;
  -- One source course (by its spelling-independent key) has one credit
  -- amount and type in all of an application's requests, so its credits
  -- cannot be stated twice (commit security review of task 56).
  IF p_kind = 'transfer_credit' AND EXISTS (
       SELECT 1 FROM admissions.credit_transfer_requests r
        WHERE r.application_id = v_app.id AND r.kind = 'transfer_credit'
          AND admissions.source_course_key(r.source_institution, r.source_course_code)
              = admissions.source_course_key(p_source_institution, p_source_course_code)
          AND (r.source_credits_x100 IS DISTINCT FROM p_source_credits_x100
               OR r.source_credit_type IS DISTINCT FROM p_source_credit_type)) THEN
    RAISE EXCEPTION 'admissions.credit_transfer_source_inconsistent: the source course has other credits in another request'
      USING ERRCODE = 'check_violation';
  END IF;
  -- The table's checks keep the fields of each kind.
  INSERT INTO admissions.credit_transfer_requests (application_id, kind, target_course_version_id,
                                                   source_institution, source_course_code,
                                                   source_course_title, source_credits_x100,
                                                   source_credit_type, method, document_id,
                                                   requested_by, requested_for_tenant_id)
  VALUES (v_app.id, p_kind, p_target_course_version_id, p_source_institution,
          p_source_course_code, p_source_course_title, p_source_credits_x100,
          p_source_credit_type, p_method, p_document_id, app.person_id(),
          v_app.handling_tenant_id)
  RETURNING id INTO v_id;
  RETURN v_id;
END
$fn$;
COMMENT ON FUNCTION admissions.request_credit_transfer(uuid, text, uuid, text, text, text, integer, text, text, uuid) IS
  'The counsellor asks for transfer credit or prior-learning recognition (CMS-ADM-06, HEF-02; task 56).';

-- ---------------------------------------------------------------------------
-- HQ step (definer, owner fn_admissions_equivalence)
-- ---------------------------------------------------------------------------

-- An HQ equivalence approver approves (first, then a second approver
-- completes) or refuses a request, never their own request nor on their
-- own application. The reasons fit the kind: a foreign credential is an
-- equivalent qualification; a transfer rests on an approved mapping, or on
-- the approvers' assessment within one credit framework (between two
-- frameworks only a mapping applies, HEF-02); prior learning meets the
-- course's outcomes. The completing decision of a foreign credential adds
-- its result finding (met or not_met) to the eligibility checks; that of a
-- transfer or prior learning awards the target course version's credits.
CREATE FUNCTION admissions.decide_credit_transfer(p_request_id uuid, p_approve boolean,
                                                  p_reason_code text, p_mapping_id uuid)
  RETURNS uuid
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_application uuid;
  v_app admissions.applications%ROWTYPE;
  v_request admissions.credit_transfer_requests%ROWTYPE;
  v_finding admissions.eligibility_checks%ROWTYPE;
  v_rule_version uuid;
  v_last text;
  v_outcome text;
  v_target_credits integer;
  v_target_type text;
  v_used_credits bigint;
  v_needed_credits integer;
  v_id uuid;
BEGIN
  SELECT r.application_id INTO v_application FROM admissions.credit_transfer_requests r
   WHERE r.id = p_request_id;
  IF v_application IS NULL THEN
    RAISE EXCEPTION 'admissions.credit_transfer_not_found: no such request' USING ERRCODE = 'P0002';
  END IF;
  v_app := admissions.equivalence_application(v_application);
  PERFORM admissions.assert_equivalence_approver(v_app);
  SELECT r.* INTO v_request FROM admissions.credit_transfer_requests r WHERE r.id = p_request_id;
  -- A foreign credential feeds an eligibility step, so its application is
  -- open; transfer credit may be decided until the applicant has accepted.
  IF (v_request.kind = 'foreign_credential'
      AND v_app.status NOT IN ('submitted', 'under_review', 'waitlisted'))
     OR v_app.status NOT IN ('submitted', 'under_review', 'waitlisted', 'offer_made',
                             'accepted') THEN
    RAISE EXCEPTION 'admissions.application_not_open: the application no longer takes this decision'
      USING ERRCODE = 'check_violation';
  END IF;
  IF p_approve IS NULL OR p_reason_code IS NULL
     OR (NOT p_approve AND p_reason_code NOT IN ('not_equivalent', 'insufficient_evidence',
                                                 'level_not_comparable'))
     OR (p_approve AND v_request.kind = 'foreign_credential'
         AND p_reason_code <> 'equivalent_qualification')
     OR (p_approve AND v_request.kind = 'transfer_credit'
         AND p_reason_code NOT IN ('mapping_applies', 'assessed_equivalent'))
     OR (p_approve AND v_request.kind = 'prior_learning'
         AND p_reason_code <> 'learning_outcomes_met') THEN
    RAISE EXCEPTION 'admissions.equivalence_reason_invalid: not a reason for this decision'
      USING ERRCODE = 'check_violation';
  END IF;
  IF v_request.kind IN ('transfer_credit', 'prior_learning') THEN
    SELECT c.credits_x100, c.credit_type
      INTO v_target_credits, v_target_type
      FROM admissions.credit_transfer_course(v_request.target_course_version_id) c;
  END IF;
  -- A mapping: only for an approved transfer; `mapping_applies` needs one
  -- that fits, `assessed_equivalent` none and one credit framework
  -- (no automatic equivalence between frameworks, HEF-02).
  IF p_mapping_id IS NOT NULL AND NOT (p_approve AND p_reason_code = 'mapping_applies') THEN
    RAISE EXCEPTION 'admissions.equivalence_mapping_invalid: only a mapped approval names a mapping'
      USING ERRCODE = 'check_violation';
  END IF;
  IF p_approve AND p_reason_code = 'mapping_applies' THEN
    IF p_mapping_id IS NULL OR NOT EXISTS (
         SELECT 1 FROM admissions.matching_equivalence_mappings(
                         v_request.source_institution, v_request.source_course_code,
                         v_request.source_credit_type, v_request.source_credits_x100,
                         v_request.target_course_version_id) m
          WHERE m.id = p_mapping_id) THEN
      RAISE EXCEPTION 'admissions.equivalence_mapping_invalid: no approved mapping in force fits this transfer'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  IF p_approve AND p_reason_code = 'assessed_equivalent'
     AND v_request.source_credit_type IS DISTINCT FROM v_target_type THEN
    RAISE EXCEPTION 'admissions.equivalence_mapping_required: between two credit frameworks only an approved mapping applies'
      USING ERRCODE = 'check_violation';
  END IF;
  -- Within one framework the source credits cover the course's credits:
  -- an assessment never awards more credit than the applicant earned
  -- (domain review of task 56; HEF-02 workload).
  IF p_approve AND p_reason_code = 'assessed_equivalent'
     AND v_request.source_credits_x100 < v_target_credits THEN
    RAISE EXCEPTION 'admissions.equivalence_credits_short: the source credits are fewer than the course''s'
      USING ERRCODE = 'check_violation';
  END IF;
  -- One source course's credits are spent once (commit security review of
  -- task 56): under the application lock, the other live approvals of the
  -- same source course (first approvals and completed ones, never refused)
  -- use the credits their mapping needs, or for an assessment the target
  -- course's; this approval must fit in what is left.
  IF p_approve AND v_request.kind = 'transfer_credit' THEN
    SELECT COALESCE(pg_catalog.sum(CASE WHEN f.mapping_id IS NOT NULL
                                        THEN m.min_source_credits_x100
                                        ELSE c.credits_x100 END), 0)
      INTO v_used_credits
      FROM admissions.credit_transfer_requests r
      JOIN admissions.credit_transfer_decisions f
        ON f.request_id = r.id AND f.outcome = 'first_approval'
      LEFT JOIN curriculum.equivalence_mappings m ON m.id = f.mapping_id
      LEFT JOIN LATERAL admissions.credit_transfer_course(r.target_course_version_id) c ON true
     WHERE r.application_id = v_app.id AND r.id <> v_request.id AND r.kind = 'transfer_credit'
       AND admissions.source_course_key(r.source_institution, r.source_course_code)
           = admissions.source_course_key(v_request.source_institution,
                                          v_request.source_course_code)
       AND NOT EXISTS (SELECT 1 FROM admissions.credit_transfer_decisions x
                        WHERE x.request_id = r.id AND x.outcome = 'refused');
    SELECT CASE WHEN p_mapping_id IS NOT NULL THEN m.min_source_credits_x100
                ELSE v_target_credits END
      INTO v_needed_credits
      FROM (SELECT 1) one
      LEFT JOIN curriculum.equivalence_mappings m ON m.id = p_mapping_id;
    IF v_used_credits + v_needed_credits > v_request.source_credits_x100 THEN
      RAISE EXCEPTION 'admissions.equivalence_credits_exhausted: the source course''s credits are used by other approvals'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  SELECT d.outcome INTO v_last FROM admissions.credit_transfer_decisions d
   WHERE d.request_id = v_request.id ORDER BY d.sequence_no DESC LIMIT 1;
  v_outcome := CASE
    WHEN NOT p_approve THEN 'refused'
    WHEN v_last = 'first_approval' THEN 'approved'
    ELSE 'first_approval' END;
  -- The guard trigger keeps the chain and who may take each step.
  INSERT INTO admissions.credit_transfer_decisions (request_id, sequence_no, outcome, decided_by,
                                                    reason_code, mapping_id,
                                                    awarded_credits_x100, awarded_credit_type)
  VALUES (v_request.id, 1, v_outcome, app.person_id(), p_reason_code, p_mapping_id,
          CASE WHEN v_outcome = 'approved' AND v_request.kind <> 'foreign_credential'
               THEN v_target_credits END,
          CASE WHEN v_outcome = 'approved' AND v_request.kind <> 'foreign_credential'
               THEN v_target_type END)
  RETURNING id INTO v_id;
  -- The completed equivalence of a foreign credential becomes the check's
  -- finding (CMS-ADM-06): met when equivalent, not_met when not.
  IF v_request.kind = 'foreign_credential' AND v_outcome IN ('approved', 'refused') THEN
    IF EXISTS (SELECT 1 FROM admissions.eligibility_decisions e
                WHERE e.application_id = v_app.id) THEN
      RAISE EXCEPTION 'admissions.eligibility_decided: the rule has decided already'
        USING ERRCODE = 'check_violation';
    END IF;
    SELECT c.* INTO v_finding FROM admissions.eligibility_checks c
     WHERE c.id = v_request.eligibility_check_id;
    -- The result counts under the rule in force now (as task 26's
    -- eligibility_rule_in_force() picks it) when that rule still has the
    -- check, so a rule version approved since the finding never strands
    -- the application (domain review of task 56); otherwise under the
    -- finding's own version, which still settles the block.
    SELECT r.id INTO v_rule_version
      FROM curriculum.eligibility_rule_versions r
     WHERE r.program_version_id = v_app.program_version_id
       AND r.status = 'approved'
       AND r.effective_from <= (pg_catalog.now() AT TIME ZONE 'UTC')::date
     ORDER BY r.effective_from DESC, r.version_no DESC
     LIMIT 1;
    IF v_rule_version IS NULL OR NOT EXISTS (
         SELECT 1 FROM curriculum.eligibility_rule_versions r,
                pg_catalog.jsonb_array_elements(r.checks) e
          WHERE r.id = v_rule_version AND e.value ->> 'code' = v_finding.check_code) THEN
      v_rule_version := v_finding.rule_version_id;
    END IF;
    INSERT INTO admissions.eligibility_checks (application_id, rule_version_id, check_code, finding,
                                               method, document_id, recorded_by,
                                               recorded_for_tenant_id, credit_transfer_request_id)
    VALUES (v_app.id, v_rule_version, v_finding.check_code,
            CASE WHEN v_outcome = 'approved' THEN 'met' ELSE 'not_met' END,
            v_finding.method, v_finding.document_id, app.person_id(), app.hq_tenant_id(),
            v_request.id);
  END IF;
  RETURN v_id;
END
$fn$;
COMMENT ON FUNCTION admissions.decide_credit_transfer(uuid, boolean, text, uuid) IS
  'An HQ equivalence approver approves (first, then a second approver completes) or refuses a request (CMS-ADM-06, HEF-02; task 56).';

-- ---------------------------------------------------------------------------
-- The approver's document reader (definer, owner fn_admissions_equivalence)
-- ---------------------------------------------------------------------------

-- The stored object of a request's evidence document, for a download the
-- API audits, to an HQ equivalence approver while the request is undecided
-- (limited access, Decisions 51): never an identity document, never to the
-- applicant, and only while the application can still take the decision;
-- the file must be the applicant's own clean upload of the evidence purpose
-- on the HQ tenant, with a pinned version (D11).
CREATE FUNCTION admissions.credit_transfer_document_file(p_request_id uuid)
  RETURNS TABLE (file_id uuid, object_key text, version_id text, content_type text,
                 document_id uuid, application_id uuid)
  LANGUAGE plpgsql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_request admissions.credit_transfer_requests%ROWTYPE;
  v_app admissions.applications%ROWTYPE;
  v_doc admissions.application_documents%ROWTYPE;
BEGIN
  SELECT r.* INTO v_request FROM admissions.credit_transfer_requests r WHERE r.id = p_request_id;
  IF NOT FOUND OR v_request.document_id IS NULL THEN
    RAISE EXCEPTION 'admissions.document_not_found: no such document' USING ERRCODE = 'P0002';
  END IF;
  -- Only while the request can still be decided (security review of task
  -- 56): the decision definer's statuses, so a closed application's
  -- evidence is never served again.
  SELECT a.* INTO v_app FROM admissions.applications a
   WHERE a.id = v_request.application_id
     AND a.status IN ('submitted', 'under_review', 'waitlisted', 'offer_made', 'accepted')
     AND (v_request.kind <> 'foreign_credential'
          OR a.status IN ('submitted', 'under_review', 'waitlisted'));
  IF NOT FOUND
     OR v_app.person_id = app.person_id()
     OR NOT (app.hq_tenant_id() = ANY (app.tenant_ids()))
     OR NOT core.caller_holds_equivalence_permission(app.hq_tenant_id(),
                                                     'admissions.equivalence.decide')
     OR EXISTS (SELECT 1 FROM admissions.credit_transfer_decisions d
                 WHERE d.request_id = v_request.id AND d.outcome IN ('approved', 'refused')) THEN
    RAISE EXCEPTION 'admissions.document_not_found: no such document' USING ERRCODE = 'P0002';
  END IF;
  SELECT d.* INTO v_doc FROM admissions.application_documents d
   WHERE d.id = v_request.document_id AND d.application_id = v_app.id AND d.kind <> 'id';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'admissions.document_not_found: no such document' USING ERRCODE = 'P0002';
  END IF;
  RETURN QUERY
    SELECT f.id, f.s3_key, f.s3_version_id, f.content_type, v_doc.id, v_app.id
      FROM core.files f
     WHERE f.tenant_id = app.hq_tenant_id() AND f.id = v_doc.file_id
       AND f.purpose = 'admissions.evidence' AND f.purpose = v_doc.file_purpose
       AND f.uploaded_by = v_app.person_id
       AND f.status = 'available' AND f.scan_status = 'clean' AND f.s3_version_id IS NOT NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'admissions.document_not_available: the file is not checked and clean'
      USING ERRCODE = 'check_violation';
  END IF;
END
$fn$;
COMMENT ON FUNCTION admissions.credit_transfer_document_file(uuid) IS
  'The checked evidence object of an undecided request for an audited approver download (CMS-ADM-06; task 56).';

-- ---------------------------------------------------------------------------
-- Grants (they must match apps/api/src/platform/db/checks/rls-manifest.ts)
-- ---------------------------------------------------------------------------

GRANT SELECT ON admissions.credit_transfer_requests, admissions.credit_transfer_decisions
  TO app_api, app_api_hq;

GRANT USAGE ON SCHEMA admissions TO fn_admissions_equivalence;
GRANT USAGE ON SCHEMA app TO fn_admissions_equivalence;
GRANT EXECUTE ON FUNCTION app.person_id(), app.tenant_ids(), app.hq_tenant_id(), app.uuidv7()
  TO fn_admissions_equivalence;
GRANT SELECT ON admissions.credit_transfer_requests, admissions.credit_transfer_decisions,
  admissions.applications, admissions.application_documents, admissions.eligibility_checks,
  admissions.eligibility_decisions
  TO fn_admissions_equivalence;
GRANT INSERT (application_id, kind, eligibility_check_id, check_code, rule_version_id,
              target_course_version_id, source_institution, source_course_code,
              source_course_title, source_credits_x100, source_credit_type, method, document_id,
              requested_by, requested_for_tenant_id)
  ON admissions.credit_transfer_requests TO fn_admissions_equivalence;
GRANT INSERT (request_id, sequence_no, outcome, decided_by, reason_code, mapping_id,
              awarded_credits_x100, awarded_credit_type)
  ON admissions.credit_transfer_decisions TO fn_admissions_equivalence;
GRANT INSERT (application_id, rule_version_id, check_code, finding, method, document_id,
              recorded_by, recorded_for_tenant_id, credit_transfer_request_id)
  ON admissions.eligibility_checks TO fn_admissions_equivalence;
GRANT SELECT (tenant_id, id, purpose, uploaded_by, status, scan_status, s3_key, s3_version_id,
              content_type)
  ON core.files TO fn_admissions_equivalence;

REVOKE ALL ON FUNCTION admissions.foreign_credential_settled(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION admissions.credit_transfer_course(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION admissions.matching_equivalence_mappings(text, text, text, integer, uuid)
  FROM PUBLIC;
REVOKE ALL ON FUNCTION admissions.request_credit_transfer(uuid, text, uuid, text, text, text,
                                                          integer, text, text, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION admissions.decide_credit_transfer(uuid, boolean, text, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION admissions.credit_transfer_document_file(uuid) FROM PUBLIC;
-- The restrictive policy runs the settled check as the eligibility and
-- offer owners.
GRANT EXECUTE ON FUNCTION admissions.foreign_credential_settled(uuid)
  TO fn_admissions_eligibility, fn_admissions_offers;
GRANT EXECUTE ON FUNCTION admissions.credit_transfer_course(uuid),
  admissions.matching_equivalence_mappings(text, text, text, integer, uuid),
  admissions.request_credit_transfer(uuid, text, uuid, text, text, text, integer, text, text,
                                     uuid),
  admissions.decide_credit_transfer(uuid, boolean, text, uuid),
  admissions.credit_transfer_document_file(uuid) TO app_api;

-- Hand-overs. ALTER ... OWNER TO needs CREATE on the schema for the new
-- owner; granted only for the hand-over and revoked right after. The
-- owner-only helpers move too, so the definers call them as their owner.
GRANT CREATE ON SCHEMA admissions TO fn_admissions_equivalence;
ALTER FUNCTION admissions.equivalence_application(uuid) OWNER TO fn_admissions_equivalence;
ALTER FUNCTION admissions.assert_equivalence_approver(admissions.applications)
  OWNER TO fn_admissions_equivalence;
ALTER FUNCTION admissions.foreign_credential_settled(uuid) OWNER TO fn_admissions_equivalence;
ALTER FUNCTION admissions.route_foreign_credential() OWNER TO fn_admissions_equivalence;
ALTER FUNCTION admissions.guard_appeal_equivalence_independence()
  OWNER TO fn_admissions_equivalence;
ALTER FUNCTION admissions.credit_transfer_course(uuid) OWNER TO fn_admissions_equivalence;
ALTER FUNCTION admissions.matching_equivalence_mappings(text, text, text, integer, uuid)
  OWNER TO fn_admissions_equivalence;
ALTER FUNCTION admissions.request_credit_transfer(uuid, text, uuid, text, text, text, integer,
                                                  text, text, uuid)
  OWNER TO fn_admissions_equivalence;
ALTER FUNCTION admissions.decide_credit_transfer(uuid, boolean, text, uuid)
  OWNER TO fn_admissions_equivalence;
ALTER FUNCTION admissions.credit_transfer_document_file(uuid) OWNER TO fn_admissions_equivalence;
REVOKE CREATE ON SCHEMA admissions FROM fn_admissions_equivalence;
