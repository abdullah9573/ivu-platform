-- A student drops or withdraws from their own course (Milestone 1 task
-- 29b; SRS CMS-SIS-03; owner decision 2026-12-24, role catalog approval
-- m1-owner-role-additions; database design D3, D8, D12).
--
-- sis.end_own_course_enrollment() is a NEW definer owned by fn_sis_courses,
-- beside the registrar's sis.end_course_enrollment() (20261230400300),
-- which no migration can replace (NOINHERIT owner, 20261223200000). It runs
-- the registrar's rules through the same helpers:
--   drop_course  now < drop_deadline: no attempt counted;
--   withdraw     drop_deadline <= now < last_withdrawal: the attempt counts;
-- a missing deadline refuses, only an active enrollment ends, the section
-- place closes and a freed seat is offered to the next in line.
-- Differences: the caller is the student of the enrollment
-- (sis.require_own_change() and the student check; another student's
-- enrollment is not found, never "not yours") and the reason is always
-- `student_request`.
--
-- migration-safety: allow AUDIT_SCHEMA -- reason: the self steps write their audit events (codes and ids only, D12) only through the existing sis.course_audit() under the existing HQ-stream policy of 20261230400300, as the registrar's steps do; no statement here changes the audit schema
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: one definer owned by the NOLOGIN fn_sis_courses (D3), executable only by app_api as FUNCTION_GRANTS lists

CREATE FUNCTION sis.end_own_course_enrollment(p_course_enrollment_id uuid, p_action text,
                                              p_correlation_id uuid)
  RETURNS void
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_now timestamptz := pg_catalog.now();
  v_owner record;
  v_current record;
  v_drop timestamptz;
  v_last timestamptz;
  v_to text;
BEGIN
  PERFORM sis.require_own_change();
  IF p_action IS NULL OR p_action NOT IN ('drop_course', 'withdraw') THEN
    RAISE EXCEPTION 'sis.request_invalid: unknown step' USING ERRCODE = '22023';
  END IF;
  SELECT c.course_offering_id, c.student_id INTO v_owner
    FROM sis.course_enrollments c WHERE c.id = p_course_enrollment_id;
  -- Another student's enrollment is not found (no enumeration).
  IF NOT FOUND OR v_owner.student_id IS DISTINCT FROM app.person_id() THEN
    RAISE EXCEPTION 'sis.course_enrollment_not_found: no such course enrollment'
      USING ERRCODE = 'P0002';
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(73868570,
                                           pg_catalog.hashtext(v_owner.course_offering_id::text));
  SELECT c.session_id, c.status, c.delivering_tenant_id INTO v_current
    FROM sis.course_enrollments c WHERE c.id = p_course_enrollment_id FOR UPDATE;
  -- The lock sees only an active enrollment (the owner's update policy).
  IF NOT FOUND OR v_current.status IS DISTINCT FROM 'enrolled' THEN
    RAISE EXCEPTION 'sis.course_enrollment_not_active: the course enrollment has ended'
      USING ERRCODE = 'check_violation';
  END IF;
  v_drop := sis.course_session_date(v_current.session_id, 'drop_deadline');
  v_last := sis.course_session_date(v_current.session_id, 'last_withdrawal');
  IF p_action = 'drop_course' THEN
    IF v_drop IS NULL THEN
      RAISE EXCEPTION 'sis.deadlines_not_set: the session has no drop_deadline'
        USING ERRCODE = 'check_violation';
    END IF;
    IF v_now >= v_drop THEN
      RAISE EXCEPTION 'sis.drop_deadline_passed: the drop_deadline has passed; withdraw instead'
        USING ERRCODE = 'check_violation';
    END IF;
    v_to := 'dropped';
  ELSE
    IF v_drop IS NULL OR v_last IS NULL THEN
      RAISE EXCEPTION 'sis.deadlines_not_set: the session has no drop_deadline or last_withdrawal'
        USING ERRCODE = 'check_violation';
    END IF;
    IF v_now < v_drop THEN
      RAISE EXCEPTION 'sis.withdrawal_before_drop_deadline: before the drop_deadline, remove the course instead'
        USING ERRCODE = 'check_violation';
    END IF;
    IF v_now >= v_last THEN
      RAISE EXCEPTION 'sis.withdrawal_deadline_passed: the last withdrawal date has passed'
        USING ERRCODE = 'check_violation';
    END IF;
    v_to := 'withdrawn';
  END IF;
  UPDATE sis.course_enrollments SET status = v_to, ended_at = v_now
   WHERE id = p_course_enrollment_id;
  UPDATE sis.section_memberships SET valid_to = v_now
   WHERE course_enrollment_id = p_course_enrollment_id AND valid_to IS NULL;
  PERFORM sis.course_history(v_owner.student_id, 'sis.course_enrollment', p_course_enrollment_id,
                             'enrolled', v_to, 'student_request');
  PERFORM sis.course_audit('sis.course_enrollment.' || v_to, 'student_request',
                           'sis.course_enrollment', p_course_enrollment_id,
                           v_current.delivering_tenant_id, v_owner.student_id, p_correlation_id);
  PERFORM sis.offer_waitlist_seats(v_owner.course_offering_id, p_correlation_id);
  PERFORM pg_catalog.set_config('sis.own_step', '', true);
END
$fn$;
COMMENT ON FUNCTION sis.end_own_course_enrollment(uuid, text, uuid) IS
  'A student removes their own course before the drop_deadline or withdraws until the last withdrawal date (CMS-SIS-03; task 29b).';

-- Privileges first: the ACL moves with the ownership.
REVOKE ALL ON FUNCTION sis.end_own_course_enrollment(uuid, text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION sis.end_own_course_enrollment(uuid, text, uuid) TO app_api;

-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA sis TO fn_sis_courses;
ALTER FUNCTION sis.end_own_course_enrollment(uuid, text, uuid) OWNER TO fn_sis_courses;
REVOKE CREATE ON SCHEMA sis FROM fn_sis_courses;
