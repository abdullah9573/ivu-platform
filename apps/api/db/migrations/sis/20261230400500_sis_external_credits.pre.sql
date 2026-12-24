-- Approved transfer credit on the student record (Milestone 1 task 29; SRS
-- CMS-ADM-06, HEF-02, CMS-SIS-01; task 56's hand-over, decision log
-- 2026-12-24; database design D3, D4, D9, D12).
--
-- Task 56 decides transfer credit and prior learning on the application
-- (two HQ equivalence approvers); the academic record is HQ's and lives in
-- sis (FMS-09). Each completed approval becomes one sis.external_credits row
-- of the program enrollment the application turned into, copied once (the
-- request id is unique) and never typed by a person:
--
-- - sis.record_external_credits(p_application_id, p_correlation_id) (owner
--   fn_sis_courses; app_api, app_worker) copies every approved credit of one
--   application whose enrollment exists, for a caller related to it (the
--   worker, the student, the HQ registrar, an HQ equivalence approver or a
--   counsellor of the recruiting tenant; anyone else gets 0). The API calls it right after the
--   enrollment is created and right after an approval completes, because an
--   approval may finish after the offer was accepted; it takes nothing from
--   the caller but the id, answers a count only and is safe to repeat.
-- - sis.sync_external_credits(p_after_decision_id, p_limit) (owner
--   fn_sis_courses; app_worker) is the worker's repair: a page of approvals
--   after a decision id, copying what a path missed.
--
-- Each copy writes `sis.external_credit.recorded` on HQ's stream (codes and
-- ids only, D12; the action is in fn_sis_courses' audit policy,
-- 20261230400300). Approved credit counts toward the requisite rules
-- (sis.unmet_requisite_groups(), 20261230400300).
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: definers owned by the NOLOGIN fn_sis_courses (D3), executable only as FUNCTION_GRANTS lists

-- Copies one page of approved credit rows; internal (the caller is one of
-- the two definers below). Returns how many it copied.
CREATE FUNCTION sis.copy_external_credits(p_application_id uuid, p_after_decision_id uuid,
                                          p_limit integer, p_correlation_id uuid)
  RETURNS TABLE (copied integer, last_decision_id uuid, rows_read integer)
  LANGUAGE plpgsql
  VOLATILE
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_row record;
  v_enrollment record;
  v_course uuid;
  v_id uuid;
BEGIN
  copied := 0;
  rows_read := 0;
  last_decision_id := NULL;
  FOR v_row IN
    SELECT a.* FROM admissions.approved_transfer_credits(p_application_id, p_after_decision_id,
                                                         p_limit) a
  LOOP
    rows_read := rows_read + 1;
    last_decision_id := v_row.decision_id;
    SELECT e.id, e.student_id, e.enrolled_via_tenant_id INTO v_enrollment
      FROM sis.program_enrollments e WHERE e.application_id = v_row.application_id;
    CONTINUE WHEN NOT FOUND;
    v_course := sis.course_of_version(v_row.target_course_version_id);
    CONTINUE WHEN v_course IS NULL;
    INSERT INTO sis.external_credits (student_id, program_enrollment_id, source_institution,
                                      source_course_code, source_course_title, credits_x100,
                                      credit_type, equivalent_course_id,
                                      equivalent_course_version_id, credit_basis, approved_by,
                                      approved_at, credit_transfer_request_id)
    VALUES (v_enrollment.student_id, v_enrollment.id, v_row.source_institution,
            v_row.source_course_code, v_row.source_course_title, v_row.awarded_credits_x100,
            v_row.awarded_credit_type, v_course, v_row.target_course_version_id,
            CASE v_row.kind WHEN 'transfer_credit' THEN 'transfer' ELSE 'rpl' END,
            v_row.decided_by, v_row.decided_at, v_row.request_id)
    ON CONFLICT ON CONSTRAINT external_credits_request_unique DO NOTHING
    RETURNING id INTO v_id;
    IF FOUND THEN
      copied := copied + 1;
      PERFORM sis.course_audit('sis.external_credit.recorded',
                               CASE v_row.kind WHEN 'transfer_credit' THEN 'transfer' ELSE 'rpl' END,
                               'sis.external_credit', v_id, v_enrollment.enrolled_via_tenant_id,
                               v_enrollment.student_id, p_correlation_id);
    END IF;
  END LOOP;
  RETURN NEXT;
END
$fn$;
COMMENT ON FUNCTION sis.copy_external_credits(uuid, uuid, integer, uuid) IS
  'Copies approved transfer credit into sis.external_credits, once per request (HEF-02; task 29); for fn_sis_courses only.';

CREATE FUNCTION sis.record_external_credits(p_application_id uuid, p_correlation_id uuid)
  RETURNS integer
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
  v_enrollment record;
BEGIN
  SELECT e.student_id, e.enrolled_via_tenant_id INTO v_enrollment
    FROM sis.program_enrollments e WHERE e.application_id = p_application_id;
  -- Only a caller related to the application copies (D3; security review):
  -- the worker, the student, the HQ registrar, an HQ equivalence approver or
  -- a counsellor of the recruiting tenant. Anyone else, and an application
  -- not enrolled yet, gets the same 0 and nothing is written or audited, so
  -- the answer tells nobody whether the application exists or is enrolled.
  -- IS NOT TRUE: a NULL in any branch fails closed (security review).
  IF NOT FOUND
     OR ((v_me IS NULL AND SESSION_USER = 'app_worker')
         OR (v_me IS NOT NULL AND v_me = v_enrollment.student_id)
             OR core.caller_holds_sis_permission(app.hq_tenant_id(), 'sis.record.manage')
             OR core.caller_holds_sis_permission(app.hq_tenant_id(), 'admissions.equivalence.decide')
             OR core.caller_holds_sis_permission(v_enrollment.enrolled_via_tenant_id,
                                             'admissions.application.review')) IS NOT TRUE THEN
    RETURN 0;
  END IF;
  RETURN (SELECT c.copied FROM sis.copy_external_credits(p_application_id, NULL, 1000,
                                                         p_correlation_id) c);
END
$fn$;
COMMENT ON FUNCTION sis.record_external_credits(uuid, uuid) IS
  'Records the approved transfer credit of one enrolled application on the student record, once, for a caller related to it (HEF-02; task 29).';

CREATE FUNCTION sis.sync_external_credits(p_after_decision_id uuid, p_limit integer)
  RETURNS TABLE (copied integer, last_decision_id uuid, rows_read integer)
  LANGUAGE sql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
  SELECT c.copied, c.last_decision_id, c.rows_read
    FROM sis.copy_external_credits(NULL, p_after_decision_id, p_limit, NULL) c
$fn$;
COMMENT ON FUNCTION sis.sync_external_credits(uuid, integer) IS
  'The worker''s repair: one page of approvals after a decision id, copied where a path missed them (task 29).';

-- Privileges first: the ACL moves with the ownership.
REVOKE ALL ON FUNCTION sis.copy_external_credits(uuid, uuid, integer, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.record_external_credits(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.sync_external_credits(uuid, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION sis.record_external_credits(uuid, uuid) TO app_api, app_worker;
GRANT EXECUTE ON FUNCTION sis.sync_external_credits(uuid, integer) TO app_worker;

-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA sis TO fn_sis_courses;
ALTER FUNCTION sis.copy_external_credits(uuid, uuid, integer, uuid) OWNER TO fn_sis_courses;
ALTER FUNCTION sis.record_external_credits(uuid, uuid) OWNER TO fn_sis_courses;
ALTER FUNCTION sis.sync_external_credits(uuid, integer) OWNER TO fn_sis_courses;
REVOKE CREATE ON SCHEMA sis FROM fn_sis_courses;
