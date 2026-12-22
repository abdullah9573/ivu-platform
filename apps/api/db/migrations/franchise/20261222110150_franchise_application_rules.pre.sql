-- The trigger functions of the franchise application tables (Milestone 1
-- task 19; FMS-05, FMS-08; decision log 2026-12-22). They set a
-- search_path, so they live in a file of their own (migration-safety rule on
-- files that change one); the tables and the triggers that run them are in
-- 20261222110200. PL/pgSQL bodies are checked when they first run, so the
-- functions may come before the tables they read.
--
-- Status steps (FMS-08), held for every writer but the table owner:
--
--   draft         -> submitted       the applicant, once the form is complete
--   draft, submitted, due_diligence
--                 -> withdrawn       the applicant
--   submitted     -> due_diligence   an HQ reviewer opens the checks
--   due_diligence -> approved        an HQ decider, only when all four checks
--                                    passed by at least two reviewers (legal
--                                    and finance by different people) and the
--                                    decider neither opened due diligence nor
--                                    recorded a check
--   submitted, due_diligence
--                 -> rejected        an HQ decider who neither opened due
--                                    diligence nor recorded a check
--
-- migration-safety: allow GRANT, SECURITY_DEFINER -- reason: REVOKE ALL ... FROM PUBLIC on the four trigger functions (triggers run them without an EXECUTE check; FUNCTION_GRANTS lists them with no grantee); the timeline trigger is a definer, handed to the NOLOGIN fn_franchise_history in 20261222110200 (D3)

-- ---------------------------------------------------------------------------
-- The rules, for every writer but the table owner
-- ---------------------------------------------------------------------------

-- In every trigger below, the table owner (a reviewed migration or a
-- repair) is not an application action and passes; every other role, app or
-- function, is checked (the same rule as the tenant-tree triggers,
-- 20261218000700).

-- Runs as the writing role (app_api), under its row-level security.
CREATE FUNCTION franchise.check_application_change() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
  v_content_changed boolean;
  v_passed integer;
BEGIN
  IF CURRENT_USER = (SELECT pg_catalog.pg_get_userbyid(c.relowner)
                         FROM pg_catalog.pg_class c WHERE c.oid = TG_RELID) THEN
    RETURN NEW;
  END IF;
  IF v_me IS NULL THEN
    RAISE EXCEPTION 'franchise.permission_denied: a signed-in person is required'
      USING ERRCODE = '42501';
  END IF;
  IF (TG_OP = 'INSERT' OR NEW.country_code IS DISTINCT FROM OLD.country_code)
     AND NOT EXISTS (SELECT 1 FROM ref.countries c WHERE c.code = NEW.country_code) THEN
    RAISE EXCEPTION 'franchise.country_unknown: unknown country code' USING ERRCODE = '22023';
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.applicant_person_id IS DISTINCT FROM v_me THEN
      RAISE EXCEPTION 'franchise.permission_denied: an application is made by the applicant'
        USING ERRCODE = '42501';
    END IF;
    IF NEW.status <> 'draft' OR NEW.submitted_at IS NOT NULL OR NEW.decided_by IS NOT NULL
       OR NEW.decided_at IS NOT NULL OR NEW.decision_reason_code IS NOT NULL
       OR NEW.created_tenant_id IS NOT NULL OR NEW.row_version <> 1 THEN
      RAISE EXCEPTION 'franchise.application_start: an application starts as an undecided draft'
        USING ERRCODE = '23514';
    END IF;
    -- Phase 1: direct franchises under HQ, reviewed by HQ (SRS §27 phase
    -- order; milestone Decisions 19).
    IF NEW.tenant_id IS DISTINCT FROM app.hq_tenant_id()
       OR NEW.proposed_parent_tenant_id IS DISTINCT FROM app.hq_tenant_id() THEN
      RAISE EXCEPTION 'franchise.application_parent: HQ reviews and parents every application'
        USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.applicant_person_id IS DISTINCT FROM OLD.applicant_person_id
     OR NEW.proposed_parent_tenant_id IS DISTINCT FROM OLD.proposed_parent_tenant_id
     OR NEW.dek_id IS DISTINCT FROM OLD.dek_id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'franchise.application_fixed: the applicant, parent and key never change'
      USING ERRCODE = '23514';
  END IF;
  v_content_changed := NEW.legal_entity_name IS DISTINCT FROM OLD.legal_entity_name
    OR NEW.registration_number IS DISTINCT FROM OLD.registration_number
    OR NEW.country_code IS DISTINCT FROM OLD.country_code
    OR NEW.city IS DISTINCT FROM OLD.city
    OR NEW.franchise_model IS DISTINCT FROM OLD.franchise_model
    OR NEW.proposed_type IS DISTINCT FROM OLD.proposed_type;
  IF v_content_changed
     AND (OLD.status <> 'draft' OR NEW.status <> 'draft' OR v_me <> OLD.applicant_person_id) THEN
    RAISE EXCEPTION 'franchise.application_not_editable: only the applicant edits a draft'
      USING ERRCODE = '23514';
  END IF;

  IF NEW.status = OLD.status THEN
    IF NEW.submitted_at IS DISTINCT FROM OLD.submitted_at
       OR NEW.decided_by IS DISTINCT FROM OLD.decided_by
       OR NEW.decided_at IS DISTINCT FROM OLD.decided_at
       OR NEW.decision_reason_code IS DISTINCT FROM OLD.decision_reason_code THEN
      RAISE EXCEPTION 'franchise.application_transition_invalid: decisions change only with the status'
        USING ERRCODE = '23514';
    END IF;
    IF NEW.created_tenant_id IS DISTINCT FROM OLD.created_tenant_id THEN
      -- Written once, by HQ, after the tenant was created from this row. An
      -- advisory link only: core.tenants.source_id is the authority (this
      -- trigger cannot read core, D9).
      IF OLD.created_tenant_id IS NOT NULL OR OLD.status <> 'approved'
         OR v_me = OLD.applicant_person_id THEN
        RAISE EXCEPTION 'franchise.application_fixed: the created tenant is written once'
          USING ERRCODE = '23514';
      END IF;
    ELSIF OLD.status IN ('approved', 'rejected', 'withdrawn') THEN
      RAISE EXCEPTION 'franchise.application_final: a % application never changes', OLD.status
        USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.created_tenant_id IS DISTINCT FROM OLD.created_tenant_id THEN
    RAISE EXCEPTION 'franchise.application_fixed: the created tenant is written after approval'
      USING ERRCODE = '23514';
  END IF;
  -- Every status change below is one allowed step, by the right person.
  IF OLD.status = 'draft' AND NEW.status = 'submitted' THEN
    IF v_me <> OLD.applicant_person_id THEN
      RAISE EXCEPTION 'franchise.permission_denied: only the applicant submits'
        USING ERRCODE = '42501';
    END IF;
    -- Complete before it is sent (FMS-05): the company, at least one owner
    -- with shares adding up to no more than 100 %, and every required kind
    -- of document. The API checked the files themselves (task 6 scan).
    IF NEW.registration_number IS NULL OR NEW.city IS NULL OR NEW.submitted_at IS NULL THEN
      RAISE EXCEPTION 'franchise.application_incomplete: the company details are missing'
        USING ERRCODE = '23514';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM franchise.application_owners o
                    WHERE o.tenant_id = NEW.tenant_id AND o.application_id = NEW.id)
       OR (SELECT pg_catalog.sum(o.ownership_bp) FROM franchise.application_owners o
            WHERE o.tenant_id = NEW.tenant_id AND o.application_id = NEW.id) > 10000 THEN
      RAISE EXCEPTION 'franchise.application_incomplete: the beneficial owners are missing or exceed 100 percent'
        USING ERRCODE = '23514';
    END IF;
    IF (SELECT pg_catalog.count(DISTINCT d.kind) FROM franchise.application_documents d
         WHERE d.tenant_id = NEW.tenant_id AND d.application_id = NEW.id
           AND d.kind IN ('legal_entity', 'business_plan', 'reference', 'funding',
                          'jurisdictional')) < 5 THEN
      RAISE EXCEPTION 'franchise.application_incomplete: a required document is missing'
        USING ERRCODE = '23514';
    END IF;
  ELSIF NEW.status = 'withdrawn' AND OLD.status IN ('draft', 'submitted', 'due_diligence') THEN
    IF v_me <> OLD.applicant_person_id THEN
      RAISE EXCEPTION 'franchise.permission_denied: only the applicant withdraws'
        USING ERRCODE = '42501';
    END IF;
  ELSIF OLD.status = 'submitted' AND NEW.status = 'due_diligence' THEN
    IF v_me = OLD.applicant_person_id THEN
      RAISE EXCEPTION 'franchise.permission_denied: an applicant never reviews their own application'
        USING ERRCODE = '42501';
    END IF;
  ELSIF NEW.status IN ('approved', 'rejected')
        AND OLD.status IN ('submitted', 'due_diligence')
        AND (NEW.status = 'rejected' OR OLD.status = 'due_diligence') THEN
    IF v_me = OLD.applicant_person_id OR NEW.decided_by IS DISTINCT FROM v_me THEN
      RAISE EXCEPTION 'franchise.permission_denied: the decider is the caller, never the applicant'
        USING ERRCODE = '42501';
    END IF;
    -- Approver != reviewer (milestone task 19): whoever recorded a check
    -- does not decide.
    IF EXISTS (SELECT 1 FROM franchise.due_diligence_checks c
                WHERE c.tenant_id = NEW.tenant_id AND c.application_id = NEW.id
                  AND c.reviewer_person_id = v_me) THEN
      RAISE EXCEPTION 'franchise.decider_is_reviewer: a reviewer of this application does not decide it'
        USING ERRCODE = '42501';
    END IF;
    -- Separation of duties (owner decision 2026-12-22): whoever opened due
    -- diligence does not decide either.
    IF EXISTS (SELECT 1 FROM franchise.due_diligence_checks c
                WHERE c.tenant_id = NEW.tenant_id AND c.application_id = NEW.id
                  AND c.opened_by = v_me) THEN
      RAISE EXCEPTION 'franchise.decider_opened_review: whoever opened due diligence does not decide it'
        USING ERRCODE = '42501';
    END IF;
    IF NEW.status = 'approved' THEN
      -- Every check passed (FMS-05): four passed rows, one per type. A row
      -- the caller cannot see counts as not passed (fail closed).
      SELECT pg_catalog.count(*) INTO v_passed FROM franchise.due_diligence_checks c
       WHERE c.tenant_id = NEW.tenant_id AND c.application_id = NEW.id AND c.status = 'passed';
      IF v_passed <> 4 THEN
        RAISE EXCEPTION 'franchise.checks_not_passed: every due-diligence check must pass first'
          USING ERRCODE = '23514';
      END IF;
      -- At least two reviewers (owner decision 2026-12-22; the legal and
      -- finance checks are recorded by different people when recorded).
      IF (SELECT pg_catalog.count(DISTINCT c.reviewer_person_id) FROM franchise.due_diligence_checks c
           WHERE c.tenant_id = NEW.tenant_id AND c.application_id = NEW.id) < 2 THEN
        RAISE EXCEPTION 'franchise.checks_one_reviewer: due diligence needs at least two reviewers'
          USING ERRCODE = '23514';
      END IF;
      -- Fail closed (commit security review of PR #72): the legal and the
      -- finance check have different reviewers, whatever path wrote them.
      IF EXISTS (SELECT 1 FROM franchise.due_diligence_checks l
                   JOIN franchise.due_diligence_checks f
                     ON f.tenant_id = l.tenant_id AND f.application_id = l.application_id
                  WHERE l.tenant_id = NEW.tenant_id AND l.application_id = NEW.id
                    AND l.check_type = 'legal' AND f.check_type = 'finance'
                    AND l.reviewer_person_id = f.reviewer_person_id) THEN
        RAISE EXCEPTION 'franchise.check_same_reviewer: one person recorded both the legal and the finance check'
          USING ERRCODE = '42501';
      END IF;
    END IF;
  ELSE
    RAISE EXCEPTION 'franchise.application_transition_invalid: % -> % is not allowed',
      OLD.status, NEW.status
      USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION franchise.check_application_change() IS
  'Row trigger before writes: who may write an application and the allowed status steps (FMS-05, FMS-08).';
REVOKE ALL ON FUNCTION franchise.check_application_change() FROM PUBLIC;


-- Every status, the first one included, joins the timeline with the caller
-- as the actor (D8). A definer owned by the NOLOGIN fn_franchise_history,
-- the only role that may insert timeline rows (review of task 19); it runs
-- only as a trigger of franchise.applications. A write without a person in
-- the context (a reviewed migration or a repair by the table owner; every
-- application write needs a person, check_application_change()) records
-- nothing.
CREATE FUNCTION franchise.record_application_status() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
BEGIN
  IF TG_TABLE_SCHEMA <> 'franchise' OR TG_TABLE_NAME <> 'applications' OR v_me IS NULL THEN
    RETURN NULL;
  END IF;
  INSERT INTO franchise.status_history (tenant_id, entity_type, entity_id, from_status, to_status,
                                        reason_code, actor_type, actor_id)
  VALUES (NEW.tenant_id, 'franchise.application', NEW.id,
          CASE WHEN TG_OP = 'UPDATE' THEN OLD.status END, NEW.status,
          CASE WHEN NEW.status IN ('approved', 'rejected') THEN NEW.decision_reason_code END,
          'person', v_me);
  RETURN NULL;
END
$fn$;
COMMENT ON FUNCTION franchise.record_application_status() IS
  'AFTER trigger: an application status change joins franchise.status_history (D8).';
REVOKE ALL ON FUNCTION franchise.record_application_status() FROM PUBLIC;


-- Owners and documents change only while their application is the caller's
-- own draft. The parent row is locked (FOR UPDATE), so the part counts are
-- never raced and a submission and a
-- late change never interleave. Runs as the writing role.
CREATE FUNCTION franchise.check_application_part_change() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
  v_row record;
  v_status text;
  v_applicant uuid;
BEGIN
  IF CURRENT_USER = (SELECT pg_catalog.pg_get_userbyid(c.relowner)
                         FROM pg_catalog.pg_class c WHERE c.oid = TG_RELID) THEN
    RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  END IF;
  IF TG_OP = 'DELETE' THEN
    v_row := OLD;
  ELSE
    v_row := NEW;
  END IF;
  SELECT a.status, a.applicant_person_id INTO v_status, v_applicant
    FROM franchise.applications a
   WHERE a.tenant_id = v_row.tenant_id AND a.id = v_row.application_id
     FOR UPDATE;
  IF NOT FOUND OR v_me IS NULL OR v_applicant <> v_me OR v_status <> 'draft' THEN
    RAISE EXCEPTION 'franchise.application_not_editable: only the applicant edits a draft'
      USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  IF TG_TABLE_NAME = 'application_documents' THEN
    IF NEW.attached_by IS DISTINCT FROM v_me THEN
      RAISE EXCEPTION 'franchise.permission_denied: documents are attached by the applicant'
        USING ERRCODE = '42501';
    END IF;
    IF (SELECT pg_catalog.count(*) FROM franchise.application_documents d
         WHERE d.tenant_id = NEW.tenant_id AND d.application_id = NEW.application_id) >= 30 THEN
      RAISE EXCEPTION 'franchise.application_too_many_parts: at most 30 documents'
        USING ERRCODE = '23514';
    END IF;
  ELSIF (SELECT pg_catalog.count(*) FROM franchise.application_owners o
          WHERE o.tenant_id = NEW.tenant_id AND o.application_id = NEW.application_id) >= 20 THEN
    RAISE EXCEPTION 'franchise.application_too_many_parts: at most 20 owners'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION franchise.check_application_part_change() IS
  'Row trigger before inserts and deletes: owners and documents change only on the applicant''s own draft (FMS-05).';
REVOKE ALL ON FUNCTION franchise.check_application_part_change() FROM PUBLIC;


-- Checks are opened with the due_diligence step and recorded once each, by
-- an HQ reviewer who is not the applicant. The application row is locked
-- FOR UPDATE, so the check writes of one application run one at a time
-- (the legal != finance reviewer test below cannot be raced by two
-- parallel transactions, commit security review of PR #72) and a check
-- never changes after its application was decided.
-- Runs as the writing role.
CREATE FUNCTION franchise.check_due_diligence_change() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
  v_status text;
  v_applicant uuid;
BEGIN
  IF CURRENT_USER = (SELECT pg_catalog.pg_get_userbyid(c.relowner)
                         FROM pg_catalog.pg_class c WHERE c.oid = TG_RELID) THEN
    RETURN NEW;
  END IF;
  SELECT a.status, a.applicant_person_id INTO v_status, v_applicant
    FROM franchise.applications a
   WHERE a.tenant_id = NEW.tenant_id AND a.id = NEW.application_id
     FOR UPDATE;
  -- An application the caller cannot see is refused like a missing grant.
  IF NOT FOUND THEN
    RAISE EXCEPTION 'franchise.permission_denied: the application is not in the caller''s scope'
      USING ERRCODE = '42501';
  END IF;
  IF v_status <> 'due_diligence' THEN
    RAISE EXCEPTION 'franchise.application_not_in_due_diligence: checks change only during due diligence'
      USING ERRCODE = '23514';
  END IF;
  IF v_me IS NULL OR v_me = v_applicant THEN
    RAISE EXCEPTION 'franchise.permission_denied: an applicant never reviews their own application'
      USING ERRCODE = '42501';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'pending' OR NEW.opened_by IS DISTINCT FROM v_me OR NEW.row_version <> 1 THEN
      RAISE EXCEPTION 'franchise.check_start: a check starts pending, opened by the caller'
        USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.application_id IS DISTINCT FROM OLD.application_id
     OR NEW.check_type IS DISTINCT FROM OLD.check_type
     OR NEW.opened_by IS DISTINCT FROM OLD.opened_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'franchise.check_fixed: what a check is never changes' USING ERRCODE = '23514';
  END IF;
  IF OLD.status <> 'pending' THEN
    RAISE EXCEPTION 'franchise.check_recorded: a recorded check never changes' USING ERRCODE = '23514';
  END IF;
  IF NEW.status NOT IN ('passed', 'failed') OR NEW.reviewer_person_id IS DISTINCT FROM v_me THEN
    RAISE EXCEPTION 'franchise.check_start: the caller records the outcome' USING ERRCODE = '23514';
  END IF;
  -- The legal and the finance check are recorded by different people (owner
  -- decision 2026-12-22; SRS: legal, finance and academic teams review), so
  -- due diligence always has at least two reviewers.
  IF NEW.check_type IN ('legal', 'finance') AND EXISTS (
    SELECT 1 FROM franchise.due_diligence_checks c
     WHERE c.tenant_id = NEW.tenant_id AND c.application_id = NEW.application_id
       AND c.check_type IN ('legal', 'finance') AND c.check_type <> NEW.check_type
       AND c.reviewer_person_id = v_me) THEN
    RAISE EXCEPTION 'franchise.check_same_reviewer: one person records either the legal or the finance check'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION franchise.check_due_diligence_change() IS
  'Row trigger before writes: due-diligence checks are opened and recorded once by HQ reviewers (FMS-05).';
REVOKE ALL ON FUNCTION franchise.check_due_diligence_change() FROM PUBLIC;

-- Its owner becomes fn_franchise_history in 20261222110200, after the
-- triggers exist (CREATE TRIGGER needs EXECUTE on the function, which only
-- its owner holds; app_migrator never appears in a grant).
