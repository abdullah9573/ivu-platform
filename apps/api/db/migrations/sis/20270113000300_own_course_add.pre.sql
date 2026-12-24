-- A student adds their own course (Milestone 1 task 29b; SRS CMS-SIS-03;
-- owner decision 2026-12-24, role catalog approval m1-owner-role-additions:
-- the self-scope `student` role holds `sis.enrolment.change_own`; database
-- design D3 "SECURITY DEFINER rules", D4, D8, D12).
--
-- sis.add_own_course_enrollment() is a NEW definer owned by fn_sis_courses,
-- beside the registrar's sis.add_course_enrollment() (20261230400300): no
-- migration can replace a function owned by the NOINHERIT fn_sis_courses
-- (as 20261223200000 explains), so the self step has its own name. It runs
-- the registrar step's rules through the same helpers, with three
-- differences:
--   * the caller is the student: core.student_may_change_own_enrolment()
--     (the catalog's student role holds the code) and the program
--     enrollment is the caller's own; another student's program enrollment
--     answers not found, never "not yours" (no enumeration);
--   * no override: an approved `late_add` or `requisites` override is never
--     used, so the add window and the requisites hold as written (a
--     student needing an override goes to the registrar);
--   * the actor on the enrollment, its history and its audit event is the
--     student.
-- Same as the registrar: the add window (registration_open <= now <
-- add_deadline; a missing deadline refuses), an open waitlist offer taken
-- up only while it lasts, no second active enrollment, the attempt limit,
-- the queue first (a freed seat goes to the oldest waiting entry), offering
-- and section seats under advisory key 70, the delivering tenant, and the
-- waitlist settlement. The continuing-study gate runs in the API before the
-- step (milestone rule "Enrollment only through the gate"). Holds are never
-- read (FINF-07).
--
-- migration-safety: allow AUDIT_SCHEMA -- reason: the self steps write their audit events (codes and ids only, D12) only through the existing sis.course_audit() under the existing HQ-stream policy of 20261230400300, as the registrar's steps do; no statement here changes the audit schema
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: three functions owned by the NOLOGIN fn_sis_courses (D3): the self check and the daily cap (no grant) and the self add step, executable only by app_api as FUNCTION_GRANTS lists

-- The caller may change their own registration: a signed-in person, and the
-- catalog's student role holds the code (the step checks the student). It
-- then marks the transaction as a self step of that person
-- (`sis.own_step`), which the self policies of 20270113000600 require: the
-- registrar's policies refuse every row of the acting person's own record
-- (no self-approval). The mark is not a security boundary (any session can
-- set it); it only tells a self step apart from a registrar step, whose
-- definers refuse the caller's own record first (see 20270113000600). Each
-- self step clears the mark when done.
CREATE FUNCTION sis.require_own_change() RETURNS void
  LANGUAGE plpgsql
  VOLATILE
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  -- IS NOT TRUE: a NULL answer fails closed.
  IF app.person_id() IS NULL OR core.student_may_change_own_enrolment() IS NOT TRUE THEN
    RAISE EXCEPTION 'sis.permission_denied: students change only their own registration'
      USING ERRCODE = '42501';
  END IF;
  PERFORM pg_catalog.set_config('sis.own_step', app.person_id()::text, true);
END
$fn$;
COMMENT ON FUNCTION sis.require_own_change() IS
  'Refuses unless a signed-in person acts and the student role holds sis.enrolment.change_own (task 29b); for fn_sis_courses only.';

-- At most 20 self adds and waitlist places per student in 24 hours, so a
-- student (or a stolen session) cannot cycle add and drop without bound:
-- each cycle leaves permanent history and audit rows and contends for the
-- offering's lock (security review). Counted on the rows the student
-- created (each add or place is one row; a drop or leave adds none).
CREATE FUNCTION sis.refuse_self_change_flood() RETURNS void
  LANGUAGE plpgsql
  STABLE
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF (SELECT pg_catalog.count(*) FROM sis.course_enrollments c
       WHERE c.student_id = app.person_id() AND c.created_by = app.person_id()
         AND c.created_at > pg_catalog.now() - interval '24 hours')
     + (SELECT pg_catalog.count(*) FROM sis.waitlist_entries w
         WHERE w.student_id = app.person_id() AND w.created_by = app.person_id()
           AND w.created_at > pg_catalog.now() - interval '24 hours') >= 20 THEN
    RAISE EXCEPTION 'sis.self_change_limit: at most 20 own adds and waitlist places a day'
      USING ERRCODE = 'check_violation';
  END IF;
END
$fn$;
COMMENT ON FUNCTION sis.refuse_self_change_flood() IS
  'Refuses a 21st own add or waitlist place in 24 hours (task 29b, security review); for fn_sis_courses only.';

CREATE FUNCTION sis.add_own_course_enrollment(p_program_enrollment_id uuid,
                                              p_course_offering_id uuid, p_section_id uuid,
                                              p_waitlist_entry_id uuid, p_correlation_id uuid)
  RETURNS uuid
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_now timestamptz := pg_catalog.now();
  v_enrollment record;
  v_offering record;
  v_course uuid;
  v_open timestamptz;
  v_add timestamptz;
  v_entry record;
  v_prior integer;
  v_max integer;
  v_section_capacity integer;
  v_entry_id uuid;
  v_id uuid;
BEGIN
  PERFORM sis.require_own_change();
  SELECT e.student_id, e.status, e.program_version_id, e.enrolled_via_tenant_id INTO v_enrollment
    FROM sis.program_enrollments e WHERE e.id = p_program_enrollment_id;
  -- Another student's program enrollment is not found (no enumeration).
  IF NOT FOUND OR v_enrollment.student_id IS DISTINCT FROM app.person_id() THEN
    RAISE EXCEPTION 'sis.program_enrollment_not_found: no such program enrollment'
      USING ERRCODE = 'P0002';
  END IF;
  IF v_enrollment.status <> 'active' THEN
    RAISE EXCEPTION 'sis.program_enrollment_not_active: the program enrollment is not active'
      USING ERRCODE = 'check_violation';
  END IF;
  PERFORM sis.refuse_self_change_flood();
  SELECT o.course_version_id, o.session_id, o.capacity INTO v_offering
    FROM sis.course_offerings o WHERE o.id = p_course_offering_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'sis.course_offering_not_found: no such offering' USING ERRCODE = 'P0002';
  END IF;
  v_course := sis.course_of_version(v_offering.course_version_id);
  IF NOT sis.course_in_program(v_enrollment.program_version_id, v_course) THEN
    RAISE EXCEPTION 'sis.course_not_in_program: the course is not part of the program version'
      USING ERRCODE = 'check_violation';
  END IF;
  -- The offering's seats (advisory key 70).
  PERFORM pg_catalog.pg_advisory_xact_lock(73868570, pg_catalog.hashtext(p_course_offering_id::text));
  -- A seat offered from the waitlist is taken up only while the offer is open.
  IF p_waitlist_entry_id IS NOT NULL THEN
    SELECT w.status, w.offer_expires_at INTO v_entry
      FROM sis.waitlist_entries w
     WHERE w.id = p_waitlist_entry_id AND w.student_id = v_enrollment.student_id
       AND w.program_enrollment_id = p_program_enrollment_id
       AND w.course_offering_id = p_course_offering_id
       FOR UPDATE;
    IF NOT FOUND OR v_entry.status <> 'offered' OR v_entry.offer_expires_at <= v_now THEN
      RAISE EXCEPTION 'sis.waitlist_offer_not_open: no open waitlist offer for this offering'
        USING ERRCODE = 'check_violation';
    END IF;
    v_entry_id := p_waitlist_entry_id;
  END IF;
  -- The add window (CMS-SIS-03 deadlines); never a late-add override.
  v_open := sis.course_session_date(v_offering.session_id, 'registration_open');
  v_add := sis.course_session_date(v_offering.session_id, 'add_deadline');
  IF v_add IS NULL OR sis.course_session_date(v_offering.session_id, 'drop_deadline') IS NULL THEN
    RAISE EXCEPTION 'sis.deadlines_not_set: the session has no add_deadline and drop_deadline'
      USING ERRCODE = 'check_violation';
  END IF;
  IF v_open IS NOT NULL AND v_now < v_open THEN
    RAISE EXCEPTION 'sis.registration_not_open: registration has not opened'
      USING ERRCODE = 'check_violation';
  END IF;
  -- An open waitlist offer never runs past the add deadline (its expiry).
  IF v_now >= v_add AND v_entry_id IS NULL THEN
    RAISE EXCEPTION 'sis.add_deadline_passed: the add deadline has passed'
      USING ERRCODE = 'check_violation';
  END IF;
  -- No second active enrollment in the offering or the course.
  PERFORM 1 FROM sis.course_enrollments c
   WHERE c.status = 'enrolled'
     AND ((c.student_id = v_enrollment.student_id AND c.course_offering_id = p_course_offering_id)
          OR (c.program_enrollment_id = p_program_enrollment_id AND c.course_id = v_course));
  IF FOUND THEN
    RAISE EXCEPTION 'sis.course_enrollment_duplicate: the student is already enrolled in this course'
      USING ERRCODE = 'check_violation';
  END IF;
  -- Repeats count attempts that counted, up to the program's academic rules.
  SELECT pg_catalog.count(*) INTO v_prior FROM sis.course_enrollments c
   WHERE c.program_enrollment_id = p_program_enrollment_id AND c.course_id = v_course
     AND c.status IN ('withdrawn', 'completed');
  SELECT r.max_course_attempts INTO v_max
    FROM curriculum.program_versions v
    JOIN curriculum.academic_rules_versions r ON r.id = v.academic_rules_version_id
   WHERE v.id = v_enrollment.program_version_id;
  IF v_max IS NULL OR v_prior + 1 > v_max THEN
    RAISE EXCEPTION 'sis.attempt_limit_reached: no attempt of this course is left'
      USING ERRCODE = 'check_violation';
  END IF;
  -- The curriculum's requisites; never a requisites override.
  IF sis.unmet_requisite_groups(v_enrollment.student_id, v_offering.course_version_id,
                                v_offering.session_id) > 0 THEN
    RAISE EXCEPTION 'sis.requisites_not_met: a prerequisite, corequisite or antirequisite rule is not met'
      USING ERRCODE = 'check_violation';
  END IF;
  -- The queue first: a freed seat goes to the oldest waiting entry.
  IF v_entry_id IS NULL THEN
    PERFORM sis.offer_waitlist_seats(p_course_offering_id, p_correlation_id);
  END IF;
  IF v_offering.capacity IS NOT NULL
     AND sis.offering_seats_taken(p_course_offering_id, v_entry_id) >= v_offering.capacity THEN
    RAISE EXCEPTION 'sis.offering_full: the offering has no free seat'
      USING ERRCODE = 'check_violation';
  END IF;
  IF p_section_id IS NOT NULL THEN
    SELECT s.capacity INTO v_section_capacity
      FROM sis.sections s WHERE s.id = p_section_id AND s.course_offering_id = p_course_offering_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'sis.section_not_in_offering: the section is not of this offering'
        USING ERRCODE = 'check_violation';
    END IF;
    IF v_section_capacity IS NOT NULL
       AND (SELECT pg_catalog.count(*) FROM sis.section_memberships m
             WHERE m.section_id = p_section_id AND m.valid_to IS NULL) >= v_section_capacity THEN
      RAISE EXCEPTION 'sis.section_full: the section has no free seat'
        USING ERRCODE = 'check_violation';
    END IF;
  ELSIF EXISTS (SELECT 1 FROM sis.sections s WHERE s.course_offering_id = p_course_offering_id) THEN
    RAISE EXCEPTION 'sis.section_required: the offering has sections; name one'
      USING ERRCODE = 'check_violation';
  END IF;
  -- The delivering tenant as the registrar's step takes it.
  -- TODO(M1-30): take it from the student's current delivering, successor
  -- or teach-out link once the registrar's step does (data model 3.2).
  INSERT INTO sis.course_enrollments (student_id, program_enrollment_id, course_offering_id,
                                      course_id, course_version_id, session_id,
                                      delivering_tenant_id, attempt_no, repeat_code,
                                      waitlist_entry_id, created_by)
  VALUES (v_enrollment.student_id, p_program_enrollment_id, p_course_offering_id, v_course,
          v_offering.course_version_id, v_offering.session_id,
          v_enrollment.enrolled_via_tenant_id, v_prior + 1,
          CASE WHEN v_prior = 0 THEN 'first' ELSE 'repeat' END, v_entry_id, app.person_id())
  RETURNING id INTO v_id;
  IF p_section_id IS NOT NULL THEN
    INSERT INTO sis.section_memberships (student_id, course_enrollment_id, section_id)
    VALUES (v_enrollment.student_id, v_id, p_section_id);
  END IF;
  PERFORM sis.course_history(v_enrollment.student_id, 'sis.course_enrollment', v_id, NULL,
                             'enrolled',
                             CASE WHEN v_prior = 0 THEN 'first_attempt' ELSE 'repeat_attempt' END);
  PERFORM sis.settle_course_waitlist(v_enrollment.student_id, p_program_enrollment_id, v_course,
                                     p_course_offering_id, v_id, p_correlation_id);
  PERFORM sis.course_audit('sis.course_enrollment.added',
                           CASE WHEN v_prior = 0 THEN 'first_attempt' ELSE 'repeat_attempt' END,
                           'sis.course_enrollment', v_id, v_enrollment.enrolled_via_tenant_id,
                           v_enrollment.student_id, p_correlation_id);
  PERFORM pg_catalog.set_config('sis.own_step', '', true);
  RETURN v_id;
END
$fn$;
COMMENT ON FUNCTION sis.add_own_course_enrollment(uuid, uuid, uuid, uuid, uuid) IS
  'A student adds (or repeats) their own course within the add window, requisites, attempts and seats, never with an override (CMS-SIS-03; task 29b).';

-- Privileges first: the ACL moves with the ownership.
REVOKE ALL ON FUNCTION sis.require_own_change() FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.refuse_self_change_flood() FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.add_own_course_enrollment(uuid, uuid, uuid, uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION sis.add_own_course_enrollment(uuid, uuid, uuid, uuid, uuid) TO app_api;

-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA sis TO fn_sis_courses;
ALTER FUNCTION sis.require_own_change() OWNER TO fn_sis_courses;
ALTER FUNCTION sis.refuse_self_change_flood() OWNER TO fn_sis_courses;
ALTER FUNCTION sis.add_own_course_enrollment(uuid, uuid, uuid, uuid, uuid) OWNER TO fn_sis_courses;
REVOKE CREATE ON SCHEMA sis FROM fn_sis_courses;
