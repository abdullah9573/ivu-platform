-- A student joins and leaves the waitlist of a full offering themselves
-- (Milestone 1 task 29b; SRS CMS-SIS-03; owner decision 2026-12-24, role
-- catalog approval m1-owner-role-additions; database design D3, D8, D12).
--
-- Two NEW definers owned by fn_sis_courses, beside the registrar's
-- sis.join_course_waitlist() and sis.withdraw_waitlist_entry()
-- (20261230400300), which no migration can replace (NOINHERIT owner,
-- 20261223200000). They run the registrar's rules through the same
-- helpers: a place only within the add window, only for an active program
-- enrollment, only when the offering is full, never beside an active
-- enrollment in the course or a live place in the offering; leaving ends a
-- live place, and a held seat goes to the next in line. Differences: the
-- caller is the student (sis.require_own_change() and the student check;
-- another student's program enrollment or place is not found).
--
-- migration-safety: allow AUDIT_SCHEMA -- reason: the self steps write their audit events (codes and ids only, D12) only through the existing sis.course_audit() under the existing HQ-stream policy of 20261230400300, as the registrar's steps do; no statement here changes the audit schema
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: two definers owned by the NOLOGIN fn_sis_courses (D3), executable only by app_api as FUNCTION_GRANTS lists

CREATE FUNCTION sis.join_own_course_waitlist(p_program_enrollment_id uuid,
                                             p_course_offering_id uuid, p_section_id uuid,
                                             p_correlation_id uuid)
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
  PERFORM pg_catalog.pg_advisory_xact_lock(73868570, pg_catalog.hashtext(p_course_offering_id::text));
  v_open := sis.course_session_date(v_offering.session_id, 'registration_open');
  v_add := sis.course_session_date(v_offering.session_id, 'add_deadline');
  IF v_add IS NULL THEN
    RAISE EXCEPTION 'sis.deadlines_not_set: the session has no add deadline'
      USING ERRCODE = 'check_violation';
  END IF;
  IF (v_open IS NOT NULL AND v_now < v_open) THEN
    RAISE EXCEPTION 'sis.registration_not_open: registration has not opened'
      USING ERRCODE = 'check_violation';
  END IF;
  IF v_now >= v_add THEN
    RAISE EXCEPTION 'sis.add_deadline_passed: the add deadline has passed'
      USING ERRCODE = 'check_violation';
  END IF;
  PERFORM 1 FROM sis.course_enrollments c
   WHERE c.status = 'enrolled'
     AND ((c.student_id = v_enrollment.student_id AND c.course_offering_id = p_course_offering_id)
          OR (c.program_enrollment_id = p_program_enrollment_id AND c.course_id = v_course));
  IF FOUND THEN
    RAISE EXCEPTION 'sis.course_enrollment_duplicate: the student is already enrolled in this course'
      USING ERRCODE = 'check_violation';
  END IF;
  PERFORM 1 FROM sis.waitlist_entries w
   WHERE w.student_id = v_enrollment.student_id AND w.course_offering_id = p_course_offering_id
     AND w.status IN ('waiting', 'offered');
  IF FOUND THEN
    RAISE EXCEPTION 'sis.waitlist_entry_duplicate: the student already waits for this offering'
      USING ERRCODE = 'check_violation';
  END IF;
  -- Only a full offering has a queue.
  IF v_offering.capacity IS NULL
     OR sis.offering_seats_taken(p_course_offering_id, NULL) < v_offering.capacity THEN
    RAISE EXCEPTION 'sis.seats_available: the offering has free seats; add the course'
      USING ERRCODE = 'check_violation';
  END IF;
  IF p_section_id IS NOT NULL THEN
    PERFORM 1 FROM sis.sections s
     WHERE s.id = p_section_id AND s.course_offering_id = p_course_offering_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'sis.section_not_in_offering: the section is not of this offering'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  INSERT INTO sis.waitlist_entries (student_id, program_enrollment_id, course_offering_id,
                                    section_id, created_by)
  VALUES (v_enrollment.student_id, p_program_enrollment_id, p_course_offering_id, p_section_id,
          app.person_id())
  RETURNING id INTO v_id;
  PERFORM sis.course_history(v_enrollment.student_id, 'sis.waitlist_entry', v_id, NULL, 'waiting',
                             'offering_full');
  PERFORM sis.course_audit('sis.waitlist_entry.joined', 'offering_full', 'sis.waitlist_entry', v_id,
                           v_enrollment.enrolled_via_tenant_id, v_enrollment.student_id,
                           p_correlation_id);
  PERFORM pg_catalog.set_config('sis.own_step', '', true);
  RETURN v_id;
END
$fn$;
COMMENT ON FUNCTION sis.join_own_course_waitlist(uuid, uuid, uuid, uuid) IS
  'A student joins the waitlist of a full offering within the add window (task 29b).';

CREATE FUNCTION sis.withdraw_own_waitlist_entry(p_waitlist_entry_id uuid, p_correlation_id uuid)
  RETURNS void
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_owner record;
  v_entry record;
BEGIN
  PERFORM sis.require_own_change();
  SELECT w.course_offering_id, w.student_id INTO v_owner
    FROM sis.waitlist_entries w WHERE w.id = p_waitlist_entry_id;
  -- Another student's place is not found (no enumeration).
  IF NOT FOUND OR v_owner.student_id IS DISTINCT FROM app.person_id() THEN
    RAISE EXCEPTION 'sis.waitlist_entry_not_found: no such waitlist entry' USING ERRCODE = 'P0002';
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(73868570,
                                           pg_catalog.hashtext(v_owner.course_offering_id::text));
  SELECT w.status INTO v_entry
    FROM sis.waitlist_entries w WHERE w.id = p_waitlist_entry_id FOR UPDATE;
  -- The lock sees only a live entry (the owner's update policy).
  IF NOT FOUND OR v_entry.status NOT IN ('waiting', 'offered') THEN
    RAISE EXCEPTION 'sis.waitlist_entry_not_live: the waitlist entry has ended'
      USING ERRCODE = 'check_violation';
  END IF;
  UPDATE sis.waitlist_entries SET status = 'withdrawn', decided_at = pg_catalog.now()
   WHERE id = p_waitlist_entry_id;
  PERFORM sis.course_history(v_owner.student_id, 'sis.waitlist_entry', p_waitlist_entry_id,
                             v_entry.status, 'withdrawn', 'student_request');
  PERFORM sis.course_audit('sis.waitlist_entry.withdrawn', 'student_request', 'sis.waitlist_entry',
                           p_waitlist_entry_id, app.hq_tenant_id(), v_owner.student_id,
                           p_correlation_id);
  IF v_entry.status = 'offered' THEN
    PERFORM sis.offer_waitlist_seats(v_owner.course_offering_id, p_correlation_id);
  END IF;
  PERFORM pg_catalog.set_config('sis.own_step', '', true);
END
$fn$;
COMMENT ON FUNCTION sis.withdraw_own_waitlist_entry(uuid, uuid) IS
  'A student leaves their own waitlist place; a held seat goes to the next entry (task 29b).';

-- Privileges first: the ACL moves with the ownership.
REVOKE ALL ON FUNCTION sis.join_own_course_waitlist(uuid, uuid, uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.withdraw_own_waitlist_entry(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION sis.join_own_course_waitlist(uuid, uuid, uuid, uuid) TO app_api;
GRANT EXECUTE ON FUNCTION sis.withdraw_own_waitlist_entry(uuid, uuid) TO app_api;

-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA sis TO fn_sis_courses;
ALTER FUNCTION sis.join_own_course_waitlist(uuid, uuid, uuid, uuid) OWNER TO fn_sis_courses;
ALTER FUNCTION sis.withdraw_own_waitlist_entry(uuid, uuid) OWNER TO fn_sis_courses;
REVOKE CREATE ON SCHEMA sis FROM fn_sis_courses;
