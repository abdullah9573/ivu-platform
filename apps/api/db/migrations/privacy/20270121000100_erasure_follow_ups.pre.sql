-- An approved erasure that a later legal hold stops, closed as refused, and
-- privacy's answer to the helpdesk's erasure step (Milestone 1 task 67c
-- follow-ups; SRS SEC-08; owner decision 2026-12-25 on task 67c's open
-- items; database design D3, D14).
--
-- 1. privacy.guard_dsr_request_change_v2() copies task 46's request guard
--    word for word and adds one step: approved to rejected for an erasure,
--    with the basis `legal_hold`, only while a hold of the person that
--    another officer placed is active (under the holds lock, advisory key
--    24); the API takes it only on its own step-up route. The erasure then no longer
--    counts as started (privacy.erasure_started()), so accommodations may be
--    recorded again; pending tasks stay pending as the record of what was
--    not done. The old trigger is dropped in the post-deploy file
--    20270121000110 (never CREATE OR REPLACE an existing function); until
--    then the old guard refuses the new step, so it fails closed.
-- 2. privacy.erasure_allows_services(person, request): as
--    privacy.erasure_allows_sis() of task 67c, for fn_services_helpdesk,
--    which destroys the keys of the person's own helpdesk tickets.
--    privacy.request_allows() is owned by the NOINHERIT fn_privacy_requests,
--    so no migration can grant on it (20261223130150); a new definer with the
--    same owner answers this one question.
-- 3. privacy.person_erasure_started(person): privacy.erasure_started() of
--    task 67c for the helpdesk owner, whose new insert guard refuses a new
--    ticket from a person whose erasure runs, so the erasure never misses a
--    ticket key (security review).
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO, AUDIT_SCHEMA -- reason: one boolean definer owned by the NOLOGIN fn_privacy_requests (D3), executable only by fn_services_helpdesk as FUNCTION_GRANTS lists; the request guard's v2 trigger is BEFORE INSERT OR UPDATE, as the one it replaces

CREATE FUNCTION privacy.erasure_allows_services(p_person_id uuid, p_request_id uuid)
  RETURNS boolean
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  -- Only a privacy officer, never about themself (as erasure_allows_sis()).
  IF NOT core.caller_holds_privacy_request_permission()
     OR app.person_id() IS NOT DISTINCT FROM p_person_id THEN
    RETURN false;
  END IF;
  RETURN privacy.request_allows('erase', p_person_id, p_request_id);
END
$fn$;
COMMENT ON FUNCTION privacy.erasure_allows_services(uuid, uuid) IS
  'Whether an approved erasure without a hold allows the helpdesk to destroy the person''s ticket keys (task 67c follow-up).';

CREATE FUNCTION privacy.person_erasure_started(p_person_id uuid) RETURNS boolean
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  RETURN privacy.erasure_started(p_person_id);
END
$fn$;
COMMENT ON FUNCTION privacy.person_erasure_started(uuid) IS
  'Whether an erasure of the person is approved or completed, under the holds lock, for the helpdesk''s ticket guard (task 67c follow-up).';

CREATE FUNCTION privacy.guard_dsr_request_change_v2() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
  v_in privacy.dsr_requests;
BEGIN
  IF v_me IS NULL THEN
    RAISE EXCEPTION 'privacy.request_needs_person: a privacy request is changed by a signed-in person'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'received' OR NEW.intake_approved_by IS NOT NULL OR NEW.verified_by IS NOT NULL
       OR NEW.handled_by IS NOT NULL OR NEW.approved_by IS NOT NULL OR NEW.outcome IS NOT NULL
       OR NEW.refusal_basis IS NOT NULL OR NEW.extended_at IS NOT NULL THEN
      RAISE EXCEPTION 'privacy.request_status_invalid: a request starts as received'
        USING ERRCODE = 'check_violation';
    END IF;
    NEW.requested_by := v_me;
    -- Made only by the signed-in person; a privacy officer may record one
    -- received another way, which a second officer must accept.
    IF NEW.subject_person_id <> v_me
       AND NOT core.caller_holds_hq_privacy_permission('privacy.dsr.manage') THEN
      RAISE EXCEPTION 'privacy.permission_denied: only a privacy officer records a request for another person'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    NEW.received_at := pg_catalog.now();
    NEW.due_at := pg_catalog.now() + interval '30 days';
    NEW.created_at := pg_catalog.now();
    NEW.updated_at := pg_catalog.now();
    NEW.row_version := 1;
    RETURN NEW;
  END IF;

  IF OLD.status IN ('completed', 'rejected') THEN
    RAISE EXCEPTION 'privacy.request_closed: a closed request never changes'
      USING ERRCODE = 'check_violation';
  END IF;
  -- Only privacy officers decide (the export approval is the one step a
  -- security auditor may take), and never about themselves.
  IF v_me = OLD.subject_person_id THEN
    RAISE EXCEPTION 'privacy.subject_cannot_decide: nobody decides a request about themself'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NOT (OLD.status = 'awaiting_approval' AND OLD.kind = 'access' AND NEW.status = 'completed')
     AND NOT core.caller_holds_hq_privacy_permission('privacy.dsr.manage') THEN
    RAISE EXCEPTION 'privacy.permission_denied: only a privacy officer decides a request'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  v_in := NEW;
  NEW := OLD;
  NEW.row_version := OLD.row_version + 1;
  NEW.updated_at := pg_catalog.now();

  IF v_in.status = OLD.status THEN
    IF OLD.intake_approved_by IS NULL AND v_in.intake_approved_by IS NOT NULL THEN
      -- The second officer accepts a request recorded for someone else.
      IF OLD.status <> 'received' OR OLD.received_via = 'self_service' THEN
        RAISE EXCEPTION 'privacy.request_status_invalid: only a received request recorded for someone else is accepted'
          USING ERRCODE = 'check_violation';
      END IF;
      IF v_me = OLD.requested_by THEN
        RAISE EXCEPTION 'privacy.approver_not_independent: the officer who recorded the request does not accept it'
          USING ERRCODE = 'insufficient_privilege';
      END IF;
      NEW.intake_approved_by := v_me;
      NEW.intake_approved_at := pg_catalog.now();
    ELSIF OLD.extended_at IS NULL AND v_in.extended_at IS NOT NULL THEN
      IF v_in.due_at IS NULL OR v_in.due_at <= OLD.due_at
         OR v_in.due_at > OLD.received_at + interval '90 days' THEN
        RAISE EXCEPTION 'privacy.extension_invalid: a deadline moves once, later, and at most three months after receipt'
          USING ERRCODE = 'check_violation';
      END IF;
      NEW.due_at := v_in.due_at;
      NEW.extended_at := pg_catalog.now();
      NEW.extension_reason_code := v_in.extension_reason_code;
    ELSE
      RAISE EXCEPTION 'privacy.request_change_invalid: not a step of a privacy request'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;

  NEW.status := v_in.status;
  IF OLD.status = 'received' AND v_in.status = 'in_progress' THEN
    IF OLD.received_via <> 'self_service' AND OLD.intake_approved_by IS NULL THEN
      RAISE EXCEPTION 'privacy.second_approver_required: a request recorded for someone else needs a second officer first'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    NEW.verified_by := v_me;
    NEW.identity_verified_at := pg_catalog.now();
    NEW.verification_method := v_in.verification_method;
    NEW.handled_by := v_me;
  ELSIF OLD.status = 'in_progress' AND v_in.status = 'awaiting_approval' AND OLD.kind <> 'rectify' THEN
    -- An erasure goes for approval only with its whole plan: one task for
    -- every target (review of task 46).
    IF OLD.kind = 'erase' AND (
         SELECT pg_catalog.count(*) FROM privacy.dsr_tasks t
          WHERE t.tenant_id = OLD.tenant_id AND t.request_id = OLD.id) <> 9 THEN
      RAISE EXCEPTION 'privacy.erasure_plan_missing: an erasure is approved only with its plan'
        USING ERRCODE = 'check_violation';
    END IF;
    -- The officer who prepared the export or planned the erasure.
    NEW.handled_by := v_me;
  ELSIF OLD.status = 'awaiting_approval' AND v_in.status = 'in_progress' AND OLD.kind = 'access' THEN
    -- The export goes back for a new preparation.
    NULL;
  ELSIF OLD.status = 'in_progress' AND v_in.status = 'completed' AND OLD.kind = 'rectify' THEN
    NEW.outcome := 'rectified';
    NEW.completed_at := pg_catalog.now();
  ELSIF OLD.status = 'awaiting_approval' AND v_in.status = 'completed' AND OLD.kind = 'access' THEN
    -- The second approver of an export: privacy officer or security
    -- auditor, never its preparer, requester or subject (task 65).
    IF NOT core.caller_holds_hq_privacy_permission('core.data_export.approve') THEN
      RAISE EXCEPTION 'privacy.permission_denied: an export needs a holder of core.data_export.approve'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF v_me = OLD.handled_by OR v_me = OLD.requested_by
       OR EXISTS (SELECT 1 FROM privacy.dsr_exports e
                   WHERE e.tenant_id = OLD.tenant_id AND e.request_id = OLD.id
                     AND e.prepared_by = v_me) THEN
      RAISE EXCEPTION 'privacy.approver_not_independent: the preparer or requester does not approve'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    NEW.approved_by := v_me;
    NEW.approved_at := pg_catalog.now();
    NEW.outcome := 'exported';
    NEW.completed_at := pg_catalog.now();
  ELSIF OLD.status = 'awaiting_approval' AND v_in.status = 'approved' AND OLD.kind = 'erase' THEN
    -- Key-destruction deletion needs a second officer, never the planner,
    -- the requester or the subject; never under a legal hold.
    IF v_me = OLD.handled_by OR v_me = OLD.requested_by THEN
      RAISE EXCEPTION 'privacy.approver_not_independent: the planner or requester does not approve'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    PERFORM pg_catalog.pg_advisory_xact_lock(738685, 24);
    IF EXISTS (SELECT 1 FROM privacy.legal_holds h
                WHERE h.tenant_id = OLD.tenant_id AND h.scope_type = 'person'
                  AND h.scope_id = OLD.subject_person_id AND h.released_at IS NULL) THEN
      RAISE EXCEPTION 'privacy.legal_hold_active: a legal hold stops this erasure'
        USING ERRCODE = 'check_violation';
    END IF;
    NEW.approved_by := v_me;
    NEW.approved_at := pg_catalog.now();
  ELSIF OLD.status = 'approved' AND v_in.status = 'completed' AND OLD.kind = 'erase' THEN
    PERFORM pg_catalog.pg_advisory_xact_lock(738685, 24);
    IF EXISTS (SELECT 1 FROM privacy.legal_holds h
                WHERE h.tenant_id = OLD.tenant_id AND h.scope_type = 'person'
                  AND h.scope_id = OLD.subject_person_id AND h.released_at IS NULL) THEN
      RAISE EXCEPTION 'privacy.legal_hold_active: a legal hold stops this erasure'
        USING ERRCODE = 'check_violation';
    END IF;
    IF EXISTS (SELECT 1 FROM privacy.dsr_tasks t
                WHERE t.tenant_id = OLD.tenant_id AND t.request_id = OLD.id
                  AND t.status = 'pending') THEN
      RAISE EXCEPTION 'privacy.erasure_incomplete: every erasure task must be done first'
        USING ERRCODE = 'check_violation';
    END IF;
    NEW.outcome := CASE
      WHEN EXISTS (SELECT 1 FROM privacy.dsr_tasks t
                    WHERE t.tenant_id = OLD.tenant_id AND t.request_id = OLD.id
                      AND t.status = 'kept')
        THEN 'erased_with_exceptions'
      ELSE 'erased' END;
    NEW.completed_at := pg_catalog.now();
  ELSIF OLD.status = 'approved' AND v_in.status = 'rejected' AND OLD.kind = 'erase' THEN
    -- A legal hold placed after the approval stops the erasure (task 67c
    -- follow-up): a privacy officer closes it as refused, with the basis
    -- `legal_hold`, only while a hold of the person that another officer
    -- placed is active (four eyes: one officer never both holds and closes;
    -- security review). Steps already done stay done; the person may ask
    -- again once the hold is released.
    PERFORM pg_catalog.pg_advisory_xact_lock(738685, 24);
    IF NOT EXISTS (SELECT 1 FROM privacy.legal_holds h
                    WHERE h.tenant_id = OLD.tenant_id AND h.scope_type = 'person'
                      AND h.scope_id = OLD.subject_person_id AND h.released_at IS NULL
                      AND h.placed_by <> v_me) THEN
      RAISE EXCEPTION 'privacy.legal_hold_missing: only a legal hold another officer placed stops an approved erasure'
        USING ERRCODE = 'check_violation';
    END IF;
    IF v_in.refusal_basis IS DISTINCT FROM 'legal_hold' THEN
      RAISE EXCEPTION 'privacy.request_status_invalid: an approved erasure is refused only for a legal hold'
        USING ERRCODE = 'check_violation';
    END IF;
    NEW.refusal_basis := 'legal_hold';
    NEW.completed_at := pg_catalog.now();
  ELSIF OLD.status IN ('received', 'in_progress', 'awaiting_approval') AND v_in.status = 'rejected' THEN
    NEW.refusal_basis := v_in.refusal_basis;
    NEW.completed_at := pg_catalog.now();
  ELSE
    RAISE EXCEPTION 'privacy.request_status_invalid: % to % is not an allowed step', OLD.status, v_in.status
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION privacy.guard_dsr_request_change_v2() IS
  'Data-subject request steps as guard_dsr_request_change(), plus refusing an approved erasure a legal hold stopped (tasks 46, 67c).';
-- A trigger function: triggers run it without an EXECUTE check.
REVOKE ALL ON FUNCTION privacy.guard_dsr_request_change_v2() FROM PUBLIC;
CREATE TRIGGER guard_change_v2 BEFORE INSERT OR UPDATE ON privacy.dsr_requests
  FOR EACH ROW EXECUTE FUNCTION privacy.guard_dsr_request_change_v2();

-- Privileges first: the ACL moves with the ownership.
REVOKE ALL ON FUNCTION privacy.erasure_allows_services(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION privacy.person_erasure_started(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION privacy.erasure_allows_services(uuid, uuid),
  privacy.person_erasure_started(uuid) TO fn_services_helpdesk;

-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA privacy TO fn_privacy_requests;
ALTER FUNCTION privacy.erasure_allows_services(uuid, uuid) OWNER TO fn_privacy_requests;
ALTER FUNCTION privacy.person_erasure_started(uuid) OWNER TO fn_privacy_requests;
REVOKE CREATE ON SCHEMA privacy FROM fn_privacy_requests;
