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
--    handle (submitted, under review, waitlisted, with an offer) to HQ, the teach-out successor (Decisions 18), each with a timeline
--    row (reason `franchise_closed`), so no applicant loses their review,
--    offer; an accepted application only while it still waits for its
--    enrollment (the enrollment gate refuses an ended tenant, so it could
--    never enrol there): the API asks sis first
--    (sis.enrolled_application_ids(), D9) and passes the pending ids. An
--    enrolled accepted application keeps its history. An application whose person a legal hold covers
--    stays where it is (the task 25 hold rule refuses any reassignment that
--    would drop the hold's protection, SEC-08) and is counted, so HQ
--    reassigns it once the hold is released. Nothing is closed: drafts were never handled by
--    the franchise and simply cannot be submitted to a withdrawn entry;
--    decided, declined and withdrawn applications keep their history.
--    Safe to repeat; the exit step is stamped only once nothing is held
--    (the step answers 409 and is run again after the release). The
--    application guard gains one branch for this owner (everything else
--    word for word as in 20261224200300), and the task 25 hold trigger
--    runs the core wrapper of the same check for this owner.
--
-- Both are owned by the dedicated NOLOGIN fn_admissions_exit
-- (20270126000000), with its own policies, grants and guard branch, so no
-- shared owner gains rights over applications with an offer (commit
-- review). The caller check is core.caller_exit_tenants() (20270126000050:
-- franchise.exit.approve on HQ, the franchise terminated or expired), as
-- every exit step's; the hold check is core.person_held_for_admissions().
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO, AUDIT_SCHEMA -- reason: the application guard is an invoker trigger function owned by the migrator, replaced word for word but for the exit branch (as 20261224200300 did), and the task 25 hold trigger function likewise; nothing names the audit schema (the text gate reads the trigger clauses and the definer's UPDATEs as unqualified DML; every table is schema-qualified); exact grants of the RLS manifest entries; definers owned by the NOLOGIN fn_admissions_exit (D3), the close step executable only by app_api as FUNCTION_GRANTS lists

GRANT USAGE ON SCHEMA admissions, app, core TO fn_admissions_exit;
GRANT EXECUTE ON FUNCTION app.person_id(), app.hq_tenant_id(), app.uuidv7() TO fn_admissions_exit;

-- ---------------------------------------------------------------------------
-- 1. No submission or lead conversion under an ended franchise
-- ---------------------------------------------------------------------------

CREATE FUNCTION admissions.refuse_recruitment_under_ended_franchise() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_tenant uuid;
BEGIN
  -- Each table's own column (a record field is resolved only when read).
  IF TG_TABLE_NAME = 'leads' THEN
    v_tenant := NEW.tenant_id;
  ELSE
    v_tenant := NEW.handling_tenant_id;
  END IF;
  IF v_tenant IS NULL OR core.franchise_ended_for(v_tenant) THEN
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
    -- close_ended_franchise_admissions() (Milestone 2 task 10): only the
    -- handling tenant, from an ended franchise (or its centre) to HQ, of a
    -- live application (with an offer, or accepted and waiting for its
    -- enrollment), so the applicant's review, offer and enrollment continue
    -- with HQ (FMS-10, REG-06).
    IF NEW.status IS DISTINCT FROM OLD.status
       OR OLD.status NOT IN ('submitted', 'under_review', 'waitlisted', 'offer_made', 'accepted')
       OR NEW.handling_tenant_id IS DISTINCT FROM app.hq_tenant_id()
       OR core.franchise_ended_for(OLD.handling_tenant_id) IS NOT TRUE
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

-- Only entries of an ended franchise (a second wall behind the definer's
-- filter, TEN-01).
CREATE POLICY exit_select ON admissions.catalog_entries FOR SELECT TO fn_admissions_exit
  USING (core.franchise_ended_for(tenant_id));
CREATE POLICY exit_update ON admissions.catalog_entries FOR UPDATE TO fn_admissions_exit
  USING (status IN ('draft', 'published') AND core.franchise_ended_for(tenant_id))
  WITH CHECK (status = 'withdrawn');
GRANT SELECT (tenant_id, id, status) ON admissions.catalog_entries TO fn_admissions_exit;
GRANT UPDATE (status, withdrawal_reason_code) ON admissions.catalog_entries TO fn_admissions_exit;
-- Reads see the live applications of an ended franchise, and the moved
-- row itself (an UPDATE's new row must pass the SELECT policy too).
CREATE POLICY exit_select ON admissions.applications FOR SELECT TO fn_admissions_exit
  USING (status IN ('submitted', 'under_review', 'waitlisted', 'offer_made', 'accepted')
         AND (core.franchise_ended_for(handling_tenant_id)
              OR handling_tenant_id = app.hq_tenant_id()));
CREATE POLICY exit_update ON admissions.applications FOR UPDATE TO fn_admissions_exit
  USING (status IN ('submitted', 'under_review', 'waitlisted', 'offer_made', 'accepted')
         AND core.franchise_ended_for(handling_tenant_id))
  WITH CHECK (handling_tenant_id = app.hq_tenant_id());
CREATE POLICY exit_insert ON admissions.status_history FOR INSERT TO fn_admissions_exit
  WITH CHECK (entity_type = 'admissions.application_handler' AND tenant_id = app.hq_tenant_id()
              AND reason_code = 'franchise_closed'
              AND actor_type = 'person' AND actor_id = (SELECT app.person_id()));
GRANT SELECT (id, person_id, status, handling_tenant_id) ON admissions.applications
  TO fn_admissions_exit;
GRANT UPDATE (handling_tenant_id) ON admissions.applications TO fn_admissions_exit;
GRANT INSERT (tenant_id, entity_type, entity_id, from_status, to_status, reason_code,
              actor_type, actor_id, correlation_id)
  ON admissions.status_history TO fn_admissions_exit;

-- The task 25 hold trigger runs as the writer; this owner reaches the same
-- check through its core wrapper (word for word otherwise, 20261223180200).
CREATE OR REPLACE FUNCTION admissions.guard_application_reassignment_hold() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_held boolean;
BEGIN
  -- Separate statements: an expression checks EXECUTE on every function it
  -- names, so each writer runs only the check it may run.
  IF CURRENT_USER = 'fn_admissions_exit' THEN
    v_held := core.person_held_for_admissions(NEW.person_id);
  ELSE
    v_held := privacy.person_on_hold(NEW.person_id);
  END IF;
  IF v_held THEN
    RAISE EXCEPTION 'admissions.reassignment_blocked: the application cannot be reassigned now'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION admissions.guard_application_reassignment_hold() IS
  'Refuses moving an application to another handling tenant while a legal hold covers its person or handling tenant (task 25, SEC-08; the exit owner through its core wrapper, task M2-10).';

-- The HQ exit operator's step (the "move students" step of the exit case):
-- returns how many entries it withdrew and applications it moved now, and
-- how many live applications are still with the franchise (held, or past
-- this call's batch).
CREATE FUNCTION admissions.close_ended_franchise_admissions(p_tenant_id uuid,
                                                           p_correlation_id uuid,
                                                           p_pending_accepted uuid[])
  RETURNS TABLE (entries_withdrawn integer, applications_moved integer,
                 applications_left integer)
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
  v_left integer;
  v_row record;
  v_ids uuid[];
BEGIN
  v_tenants := core.caller_exit_tenants(p_tenant_id);
  IF v_me IS NULL OR v_tenants IS NULL THEN
    RAISE EXCEPTION 'admissions.permission_denied: the caller may not close this franchise''s admissions'
      USING ERRCODE = '42501';
  END IF;

  UPDATE admissions.catalog_entries e
     SET status = 'withdrawn', withdrawal_reason_code = 'no_longer_offered'
   WHERE e.tenant_id = ANY (v_tenants) AND e.status IN ('draft', 'published');
  GET DIAGNOSTICS v_entries = ROW_COUNT;

  -- Rows first, then the hold check per row: the order of the task 25
  -- reassignment (row lock, then the holds lock 24), so the two never wait
  -- in a cycle. At most 500 per call, so one call never holds lock 24 long;
  -- the step runs again for the rest.
  -- The whole batch is locked in one statement before the first hold
  -- check (a cursor loop would lock each row only when fetched).
  v_moved := 0;
  SELECT pg_catalog.array_agg(b.id ORDER BY b.id) INTO v_ids
    FROM (SELECT a.id FROM admissions.applications a
           WHERE a.handling_tenant_id = ANY (v_tenants)
             AND (a.status IN ('submitted', 'under_review', 'waitlisted', 'offer_made')
                  OR (a.status = 'accepted'
                      AND a.id = ANY (COALESCE(p_pending_accepted, ARRAY[]::uuid[]))))
           ORDER BY a.id
           LIMIT 500
             FOR UPDATE) b;
  FOR v_row IN
    SELECT a.id, a.status, a.person_id FROM admissions.applications a
     WHERE a.id = ANY (COALESCE(v_ids, ARRAY[]::uuid[]))
     ORDER BY a.id
  LOOP
    CONTINUE WHEN core.person_held_for_admissions(v_row.person_id);
    UPDATE admissions.applications a SET handling_tenant_id = app.hq_tenant_id()
     WHERE a.id = v_row.id;
    INSERT INTO admissions.status_history (tenant_id, entity_type, entity_id, from_status,
                                           to_status, reason_code, actor_type, actor_id,
                                           correlation_id)
    VALUES (app.hq_tenant_id(), 'admissions.application_handler', v_row.id, v_row.status,
            v_row.status, 'franchise_closed', 'person', v_me, p_correlation_id);
    v_moved := v_moved + 1;
  END LOOP;
  -- What is still with the franchise: held persons and any batch left.
  SELECT pg_catalog.count(*)::integer INTO v_left FROM admissions.applications a
   WHERE a.handling_tenant_id = ANY (v_tenants)
     AND (a.status IN ('submitted', 'under_review', 'waitlisted', 'offer_made')
          OR (a.status = 'accepted'
              AND a.id = ANY (COALESCE(p_pending_accepted, ARRAY[]::uuid[]))));
  RETURN QUERY SELECT v_entries, v_moved, v_left;
END
$fn$;
COMMENT ON FUNCTION admissions.close_ended_franchise_admissions(uuid, uuid, uuid[]) IS
  'At exit: withdraws the ended franchise''s catalog entries and moves its live applications to HQ (task M2-10; FMS-10).';

-- The accepted applications the franchise and its centres handle, for the
-- API to ask sis which still wait for their enrollment: one page of at
-- most 5000 ids after `p_after` (the API pages until a short page, so
-- none is missed), for a caller who may work the exit.
CREATE FUNCTION admissions.exit_accepted_applications(p_tenant_id uuid, p_after uuid)
  RETURNS SETOF uuid
  LANGUAGE plpgsql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_tenants uuid[] := core.caller_exit_tenants(p_tenant_id);
BEGIN
  IF app.person_id() IS NULL OR v_tenants IS NULL THEN
    RAISE EXCEPTION 'admissions.permission_denied: the caller may not close this franchise''s admissions'
      USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT a.id FROM admissions.applications a
     WHERE a.handling_tenant_id = ANY (v_tenants) AND a.status = 'accepted'
       AND (p_after IS NULL OR a.id > p_after)
     ORDER BY a.id
     LIMIT 5000;
END
$fn$;
COMMENT ON FUNCTION admissions.exit_accepted_applications(uuid, uuid) IS
  'The accepted applications an ended franchise handles, for the exit''s enrollment check (task M2-10).';

-- Privileges first: the ACL moves with the ownership. The trigger function
-- runs without an EXECUTE check.
REVOKE ALL ON FUNCTION admissions.refuse_recruitment_under_ended_franchise() FROM PUBLIC;
REVOKE ALL ON FUNCTION admissions.close_ended_franchise_admissions(uuid, uuid, uuid[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION admissions.exit_accepted_applications(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION admissions.close_ended_franchise_admissions(uuid, uuid, uuid[]),
  admissions.exit_accepted_applications(uuid, uuid) TO app_api;

-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA admissions TO fn_admissions_exit;
ALTER FUNCTION admissions.refuse_recruitment_under_ended_franchise() OWNER TO fn_admissions_exit;
ALTER FUNCTION admissions.close_ended_franchise_admissions(uuid, uuid, uuid[]) OWNER TO fn_admissions_exit;
ALTER FUNCTION admissions.exit_accepted_applications(uuid, uuid) OWNER TO fn_admissions_exit;
REVOKE CREATE ON SCHEMA admissions FROM fn_admissions_exit;
