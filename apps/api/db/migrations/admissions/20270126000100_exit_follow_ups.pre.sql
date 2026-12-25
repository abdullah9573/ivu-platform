-- Franchise exit follow-ups in admissions (Milestone 2 task 10; SRS FMS-10,
-- REG-06, OPS-02; decision log 2026-12-24, the task 51 and 52 follow-ups:
-- "a follow-up refuses a submission or lead conversion under an ended
-- franchise and unpublishes its catalog entries at exit"; "the leads and
-- live applications of an exiting franchise are moved to HQ or closed").
--
-- 1. Refusal: a new row trigger refuses an application's submission, and a
--    lead's conversion, when the tenant is, or is below, an ended
--    (terminated, expired or exited) franchise, for every writer. The API
--    already refuses through the enrollment gate's lifecycle check; this
--    holds in the database too, also against a franchise that ends between
--    the API's check and the submission definer.
-- 2. At exit: admissions.close_ended_franchise_admissions(), which the
--    exit's "move students" step calls for the HQ operator, withdraws every
--    draft or published catalog entry of the franchise and its centres
--    (reason `no_longer_offered`; the timeline and the public listing
--    follow through their triggers) and moves every live application they
--    handle (submitted, under review, waitlisted, with an offer, accepted)
--    to HQ, the teach-out successor (Decisions 18), each with a timeline
--    row (reason `franchise_closed`), so no applicant loses their review,
--    offer or enrollment. Nothing is closed: drafts were never handled by
--    the franchise and simply cannot be submitted to a withdrawn entry;
--    decided, declined and withdrawn applications keep their history.
--    Safe to repeat. The application guard gains one branch for this move
--    (everything else word for word as in 20261224200300).
--
-- Both are owned by the NOLOGIN fn_admissions_exit (20270126000000). The
-- caller check is core.caller_may_exit_franchise() (franchise.exit.approve
-- on HQ, the franchise terminated or expired), as every exit step's.
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO, CREATE_OR_REPLACE, AUDIT_SCHEMA -- reason: the application guard is an invoker trigger function owned by the migrator, replaced word for word but for the exit branch (as 20261224200300 did); nothing names the audit schema (the text gate reads the trigger clauses and the definer's UPDATEs as unqualified DML; every table is schema-qualified); exact grants of the RLS manifest entries; definers owned by the NOLOGIN fn_admissions_exit (D3), the close step executable only by app_api as FUNCTION_GRANTS lists

GRANT USAGE ON SCHEMA admissions, app, core TO fn_admissions_exit;
GRANT EXECUTE ON FUNCTION app.person_id(), app.hq_tenant_id() TO fn_admissions_exit;
-- The core functions belong to their NOLOGIN owners; each grants as itself.
SET LOCAL ROLE fn_core_tenancy;
GRANT EXECUTE ON FUNCTION core.tenant_under_ended_franchise(uuid), core.exit_tenants(uuid)
  TO fn_admissions_exit;
RESET ROLE;
SET LOCAL ROLE fn_core_identity;
GRANT EXECUTE ON FUNCTION core.caller_may_exit_franchise(uuid) TO fn_admissions_exit;
RESET ROLE;

-- ---------------------------------------------------------------------------
-- 1. No submission or lead conversion under an ended franchise
-- ---------------------------------------------------------------------------

CREATE FUNCTION admissions.refuse_recruitment_under_ended_franchise() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_tenant uuid := CASE WHEN TG_TABLE_NAME = 'leads' THEN NEW.tenant_id
                        ELSE NEW.handling_tenant_id END;
BEGIN
  IF v_tenant IS NULL OR core.tenant_under_ended_franchise(v_tenant) THEN
    RAISE EXCEPTION 'admissions.franchise_not_open: the franchise has ended'
      USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION admissions.refuse_recruitment_under_ended_franchise() IS
  'Row trigger: no submission or lead conversion under an ended franchise (task M2-10; FMS-10).';
CREATE TRIGGER refuse_under_ended_franchise BEFORE UPDATE OF status ON admissions.applications
  FOR EACH ROW WHEN (OLD.status = 'draft' AND NEW.status = 'submitted')
  EXECUTE FUNCTION admissions.refuse_recruitment_under_ended_franchise();
CREATE TRIGGER refuse_under_ended_franchise BEFORE UPDATE OF status ON admissions.leads
  FOR EACH ROW WHEN (NEW.status = 'converted' AND OLD.status IS DISTINCT FROM 'converted')
  EXECUTE FUNCTION admissions.refuse_recruitment_under_ended_franchise();

-- ---------------------------------------------------------------------------
-- 2. The application guard: the exit move to HQ
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION admissions.guard_application_change() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
  v_count bigint;
  v_entry record;
BEGIN
  -- The table owner's repairs pass (as for catalog entries).
  IF CURRENT_USER = (SELECT pg_catalog.pg_get_userbyid(c.relowner)
                         FROM pg_catalog.pg_class c WHERE c.oid = TG_RELID) THEN
    RETURN NEW;
  END IF;
  IF v_me IS NULL THEN
    RAISE EXCEPTION 'admissions.application_needs_person: applications are changed by a signed-in person'
      USING ERRCODE = '42501';
  END IF;

  IF TG_OP = 'INSERT' THEN
    -- Self scope inserts only a bare draft of the caller's own (data model
    -- 2.19.4); everything else is set later by the server's functions.
    IF NEW.person_id IS DISTINCT FROM v_me OR NEW.status <> 'draft'
       OR pg_catalog.num_nonnulls(NEW.handling_tenant_id, NEW.lead_tenant_id, NEW.lead_id,
                                  NEW.application_number, NEW.policy_version_id,
                                  NEW.policy_accepted_at, NEW.submitted_at) > 0 THEN
      RAISE EXCEPTION 'admissions.application_bare_draft: an applicant inserts only a bare draft of their own'
        USING ERRCODE = '42501';
    END IF;
    -- The intake and program version come from the published entry, never
    -- from the caller (decision log 2026-12-22, task 39 review).
    SELECT e.intake_id, e.program_version_id INTO v_entry
      FROM admissions.published_catalog_entry(NEW.catalog_entry_id) e;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'admissions.catalog_entry_not_open: the catalog entry is not published now'
        USING ERRCODE = 'check_violation';
    END IF;
    NEW.intake_id := v_entry.intake_id;
    NEW.program_version_id := v_entry.program_version_id;
    -- At most 10 new applications per person in 30 days, withdrawn ones
    -- included (abuse limit), counted under the person's lock (advisory
    -- key 26, keyed class 73868526).
    PERFORM pg_catalog.pg_advisory_xact_lock(73868526, pg_catalog.hashtext(v_me::text));
    SELECT pg_catalog.count(*) INTO v_count FROM admissions.applications a
     WHERE a.person_id = v_me
       AND a.created_at > pg_catalog.clock_timestamp() - interval '30 days';
    IF v_count >= 10 THEN
      RAISE EXCEPTION 'admissions.application_limit: 10 new applications per person in 30 days'
        USING ERRCODE = 'program_limit_exceeded';
    END IF;
    -- A declined offer ends that application for good, and its intake is
    -- closed to the person: they may apply again for a later intake only
    -- (Decisions 50; task 27). Checked under the same person lock.
    IF EXISTS (SELECT 1 FROM admissions.applications a
                WHERE a.person_id = v_me AND a.intake_id = v_entry.intake_id
                  AND a.status = 'declined') THEN
      RAISE EXCEPTION 'admissions.application_intake_declined: an offer for this intake was declined'
        USING ERRCODE = 'check_violation';
    END IF;
    NEW.created_at := pg_catalog.now();
    NEW.updated_at := pg_catalog.now();
    NEW.row_version := 1;
    RETURN NEW;
  END IF;

  -- What the draft was started from never changes.
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.person_id IS DISTINCT FROM OLD.person_id
     OR NEW.catalog_entry_id IS DISTINCT FROM OLD.catalog_entry_id
     OR NEW.intake_id IS DISTINCT FROM OLD.intake_id
     OR NEW.program_version_id IS DISTINCT FROM OLD.program_version_id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'admissions.application_field_locked: the application''s origin never changes'
      USING ERRCODE = '42501';
  END IF;

  IF CURRENT_USER = 'fn_admissions_submit' THEN
    -- submit_application(): the one way from draft to submitted.
    IF NOT (OLD.status = 'draft' AND NEW.status = 'submitted') THEN
      RAISE EXCEPTION 'admissions.application_status_invalid: % to % is not a submission', OLD.status, NEW.status
        USING ERRCODE = 'check_violation';
    END IF;
  ELSIF CURRENT_USER = 'fn_admissions_dedupe' THEN
    -- reassign_application(): only the handling tenant, of an open application.
    IF NEW.status IS DISTINCT FROM OLD.status
       OR OLD.status NOT IN ('submitted', 'under_review', 'waitlisted')
       OR (pg_catalog.to_jsonb(NEW) - ARRAY['handling_tenant_id', 'row_version', 'updated_at'])
          IS DISTINCT FROM
          (pg_catalog.to_jsonb(OLD) - ARRAY['handling_tenant_id', 'row_version', 'updated_at']) THEN
      RAISE EXCEPTION 'admissions.application_status_invalid: a reassignment changes only the handling tenant'
        USING ERRCODE = 'check_violation';
    END IF;
  ELSIF CURRENT_USER = 'fn_admissions_exit' THEN
    -- admissions.close_ended_franchise_admissions() (Milestone 2 task 10):
    -- only the handling tenant, from an ended franchise (or its centre) to
    -- HQ, of a live application, offers included, so the applicant's
    -- review, offer and enrollment continue with HQ (FMS-10, REG-06).
    IF NEW.status IS DISTINCT FROM OLD.status
       OR OLD.status NOT IN ('submitted', 'under_review', 'waitlisted', 'offer_made', 'accepted')
       OR NEW.handling_tenant_id IS DISTINCT FROM app.hq_tenant_id()
       OR OLD.handling_tenant_id IS NULL
       OR NOT core.tenant_under_ended_franchise(OLD.handling_tenant_id)
       OR (pg_catalog.to_jsonb(NEW) - ARRAY['handling_tenant_id', 'row_version', 'updated_at'])
          IS DISTINCT FROM
          (pg_catalog.to_jsonb(OLD) - ARRAY['handling_tenant_id', 'row_version', 'updated_at']) THEN
      RAISE EXCEPTION 'admissions.application_status_invalid: an exit move changes only the handling tenant, to HQ'
        USING ERRCODE = 'check_violation';
    END IF;
  ELSIF CURRENT_USER = 'fn_admissions_offers' THEN
    -- The offer, waitlist and appeal definers (task 27): only the status,
    -- by these steps (who takes each one is the definers' check):
    --   submitted    -> under_review, waitlisted, rejected, offer_made
    --   under_review -> waitlisted, rejected, offer_made
    --   waitlisted   -> under_review, rejected, offer_made
    --   offer_made   -> under_review, waitlisted, rejected (no live offer),
    --                   accepted, declined (the applicant's answer)
    --   accepted     -> rejected (an accepted offer withdrawn for a failed
    --                   condition)
    --   rejected     -> under_review (an upheld appeal)
    -- Declined is final (Decisions 50); accepted ends only as above; a
    -- withdrawal stays the applicant's.
    IF (pg_catalog.to_jsonb(NEW) - ARRAY['status', 'row_version', 'updated_at'])
       IS DISTINCT FROM
       (pg_catalog.to_jsonb(OLD) - ARRAY['status', 'row_version', 'updated_at'])
       OR NOT ((OLD.status = 'submitted'
                AND NEW.status IN ('under_review', 'waitlisted', 'rejected', 'offer_made'))
               OR (OLD.status = 'under_review'
                   AND NEW.status IN ('waitlisted', 'rejected', 'offer_made'))
               OR (OLD.status = 'waitlisted'
                   AND NEW.status IN ('under_review', 'rejected', 'offer_made'))
               OR (OLD.status = 'offer_made'
                   AND NEW.status IN ('under_review', 'waitlisted', 'rejected', 'accepted',
                                      'declined'))
               OR (OLD.status = 'accepted' AND NEW.status = 'rejected')
               OR (OLD.status = 'rejected' AND NEW.status = 'under_review')) THEN
      RAISE EXCEPTION 'admissions.application_status_invalid: % to % is not a decision step', OLD.status, NEW.status
        USING ERRCODE = 'check_violation';
    END IF;
  ELSE
    -- App roles: the applicant on their own application only. Staff steps
    -- run through the eligibility and offer definers (tasks 26 and 27).
    IF OLD.person_id IS DISTINCT FROM v_me THEN
      RAISE EXCEPTION 'admissions.application_self_only: only the applicant changes the application here'
        USING ERRCODE = '42501';
    END IF;
    IF (pg_catalog.to_jsonb(NEW) - ARRAY['form_answers_enc', 'answers_dek_id', 'policy_version_id',
                                         'policy_accepted_at', 'status', 'row_version',
                                         'updated_at'])
       IS DISTINCT FROM
       (pg_catalog.to_jsonb(OLD) - ARRAY['form_answers_enc', 'answers_dek_id', 'policy_version_id',
                                         'policy_accepted_at', 'status', 'row_version',
                                         'updated_at']) THEN
      RAISE EXCEPTION 'admissions.application_field_locked: an applicant changes only the draft answers, the notice and the withdrawal'
        USING ERRCODE = '42501';
    END IF;
    IF (NEW.form_answers_enc IS DISTINCT FROM OLD.form_answers_enc
        OR NEW.answers_dek_id IS DISTINCT FROM OLD.answers_dek_id
        OR NEW.policy_version_id IS DISTINCT FROM OLD.policy_version_id)
       AND (OLD.status <> 'draft' OR NEW.status <> 'draft') THEN
      RAISE EXCEPTION 'admissions.application_not_editable: only a draft is edited'
        USING ERRCODE = 'check_violation';
    END IF;
    -- Since task 27 also from `offer_made` once no offer is live (an
    -- expired or withdrawn one): a live offer is declined instead.
    IF NEW.status IS DISTINCT FROM OLD.status
       AND NOT (NEW.status = 'withdrawn'
                AND (OLD.status IN ('draft', 'submitted', 'under_review', 'waitlisted')
                     OR (OLD.status = 'offer_made'
                         AND NOT EXISTS (SELECT 1 FROM admissions.offers o
                                          WHERE o.application_id = OLD.id
                                            AND o.status IN ('issued', 'accepted'))))) THEN
      RAISE EXCEPTION 'admissions.application_status_invalid: % to % is not an applicant step', OLD.status, NEW.status
        USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.policy_version_id IS DISTINCT FROM OLD.policy_version_id THEN
      -- The privacy notice the applicant read (CMS-ADM-02, D14): exactly the
      -- current one for the market of the entry the draft was started from
      -- (commit security review of task 24). The time is the server's.
      SELECT e.country_code INTO v_entry
        FROM admissions.published_catalog_entry(NEW.catalog_entry_id) e;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'admissions.catalog_entry_not_open: the catalog entry is not published now'
          USING ERRCODE = 'check_violation';
      END IF;
      IF NEW.policy_version_id IS DISTINCT FROM
         admissions.current_application_notice(v_entry.country_code) THEN
        RAISE EXCEPTION 'admissions.notice_not_valid: not the current notice for this market'
          USING ERRCODE = 'check_violation';
      END IF;
      NEW.policy_accepted_at := pg_catalog.now();
    ELSIF NEW.policy_accepted_at IS DISTINCT FROM OLD.policy_accepted_at THEN
      RAISE EXCEPTION 'admissions.application_field_locked: the notice time is the server''s'
        USING ERRCODE = '42501';
    END IF;
  END IF;
  NEW.updated_at := pg_catalog.now();
  NEW.row_version := OLD.row_version + 1;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION admissions.guard_application_change() IS
  'Application guard: bare self drafts from a published entry (never for an intake the person declined), applicant edits of a draft, submission, reassignment, the exit move to HQ and the offer steps by their definers only (tasks 24, 27, M2-10).';

-- ---------------------------------------------------------------------------
-- 3. The exit step: withdraw the entries, move the live applications
-- ---------------------------------------------------------------------------

CREATE POLICY exit_select ON admissions.catalog_entries FOR SELECT TO fn_admissions_exit
  USING (true);
CREATE POLICY exit_update ON admissions.catalog_entries FOR UPDATE TO fn_admissions_exit
  USING (status IN ('draft', 'published')) WITH CHECK (status = 'withdrawn');
CREATE POLICY exit_select ON admissions.applications FOR SELECT TO fn_admissions_exit
  USING (true);
CREATE POLICY exit_update ON admissions.applications FOR UPDATE TO fn_admissions_exit
  USING (status IN ('submitted', 'under_review', 'waitlisted', 'offer_made', 'accepted'))
  WITH CHECK (handling_tenant_id = app.hq_tenant_id());
CREATE POLICY exit_insert ON admissions.status_history FOR INSERT TO fn_admissions_exit
  WITH CHECK (entity_type = 'admissions.application_handler' AND tenant_id = app.hq_tenant_id()
              AND reason_code = 'franchise_closed'
              AND actor_type = 'person' AND actor_id = (SELECT app.person_id()));
GRANT SELECT (tenant_id, id, status) ON admissions.catalog_entries TO fn_admissions_exit;
GRANT UPDATE (status, withdrawal_reason_code) ON admissions.catalog_entries TO fn_admissions_exit;
GRANT SELECT (id, status, handling_tenant_id) ON admissions.applications TO fn_admissions_exit;
GRANT UPDATE (handling_tenant_id) ON admissions.applications TO fn_admissions_exit;
GRANT INSERT (tenant_id, entity_type, entity_id, from_status, to_status, reason_code,
              actor_type, actor_id, correlation_id)
  ON admissions.status_history TO fn_admissions_exit;

-- The HQ exit operator's step (the "move students" step of the exit case):
-- returns how many entries it withdrew and applications it moved now.
CREATE FUNCTION admissions.close_ended_franchise_admissions(p_tenant_id uuid,
                                                           p_correlation_id uuid)
  RETURNS TABLE (entries_withdrawn integer, applications_moved integer)
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
  v_tenants uuid[];
  v_entries integer;
  v_moved integer;
BEGIN
  IF v_me IS NULL OR core.caller_may_exit_franchise(p_tenant_id) IS NOT TRUE THEN
    RAISE EXCEPTION 'admissions.permission_denied: the caller may not close this franchise''s admissions'
      USING ERRCODE = '42501';
  END IF;
  v_tenants := core.exit_tenants(p_tenant_id);

  UPDATE admissions.catalog_entries e
     SET status = 'withdrawn', withdrawal_reason_code = 'no_longer_offered'
   WHERE e.tenant_id = ANY (v_tenants) AND e.status IN ('draft', 'published');
  GET DIAGNOSTICS v_entries = ROW_COUNT;

  WITH moved AS (
    UPDATE admissions.applications a
       SET handling_tenant_id = app.hq_tenant_id()
     WHERE a.handling_tenant_id = ANY (v_tenants)
       AND a.status IN ('submitted', 'under_review', 'waitlisted', 'offer_made', 'accepted')
    RETURNING a.id, a.status
  )
  INSERT INTO admissions.status_history (tenant_id, entity_type, entity_id, from_status,
                                         to_status, reason_code, actor_type, actor_id,
                                         correlation_id)
  SELECT app.hq_tenant_id(), 'admissions.application_handler', m.id, m.status, m.status,
         'franchise_closed', 'person', v_me, p_correlation_id
    FROM moved m;
  GET DIAGNOSTICS v_moved = ROW_COUNT;
  RETURN QUERY SELECT v_entries, v_moved;
END
$fn$;
COMMENT ON FUNCTION admissions.close_ended_franchise_admissions(uuid, uuid) IS
  'At exit: withdraws the ended franchise''s catalog entries and moves its live applications to HQ (task M2-10; FMS-10).';

-- Privileges first: the ACL moves with the ownership. The trigger function
-- runs without an EXECUTE check.
REVOKE ALL ON FUNCTION admissions.refuse_recruitment_under_ended_franchise() FROM PUBLIC;
REVOKE ALL ON FUNCTION admissions.close_ended_franchise_admissions(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION admissions.close_ended_franchise_admissions(uuid, uuid) TO app_api;

-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA admissions TO fn_admissions_exit;
ALTER FUNCTION admissions.refuse_recruitment_under_ended_franchise() OWNER TO fn_admissions_exit;
ALTER FUNCTION admissions.close_ended_franchise_admissions(uuid, uuid) OWNER TO fn_admissions_exit;
REVOKE CREATE ON SCHEMA admissions FROM fn_admissions_exit;
