-- The course enrollment definers (Milestone 1 task 29; SRS CMS-SIS-03,
-- OPS-06, FINF-07, FMS-08, REG-06, HEF-02; data model 2.7; database design
-- D3 "SECURITY DEFINER rules", D4, D8; decision log 2026-12-24, task 29).
--
-- Every write is a definer owned by fn_sis_courses, the only writer of the
-- tables of 20261230400200. Each checks again, in the database, that the
-- signed-in caller holds `sis.record.manage` on HQ (the registrar;
-- core.caller_holds_sis_permission()), so a route bug cannot let anyone
-- else change a student's registration (FMS-09: HQ owns the record). Nothing
-- comes from the caller but ids, codes and the request's correlation id
-- (recorded on the audit events only); actors and times come from the
-- context. Each writes its status history (D8) and its audit event on HQ's
-- stream (codes and ids only, D12) in the same transaction.
--
-- The deadlines are the key dates of the offering's session
-- (sis.session_dates, task 22), instants compared with the transaction time:
--   add       registration_open (when set) <= now < add_deadline; with an
--             approved `late_add` override until drop_deadline;
--   remove    now < drop_deadline (no attempt, no record);
--   withdraw  drop_deadline <= now < last_withdrawal (the attempt counts);
--   defer     now < census (or drop_deadline when no census is set), into a
--             later offering of the same course whose add deadline is ahead;
--   repeat    an add after earlier attempts, up to the program version's
--             max_course_attempts (curriculum academic rules).
-- A missing deadline refuses the step (fail closed, `sis.deadlines_not_set`).
-- Requisites come from the curriculum rules of the offering's course version
-- (prerequisite groups AND-ed, their courses OR-ed): a prerequisite needs a
-- passing earned grade at or above its minimum, a corequisite an earned
-- grade or an active enrollment in the same session, an antirequisite
-- neither. An unmet rule is refused unless an approved `requisites`
-- override for that offering exists, which the enrollment then names
-- (CMS-SIS-03 "reject unmet prerequisite and preserve approved override").
-- Seats: an offering's capacity counts active enrollments and open waitlist
-- offers; a section's its open memberships. Every seat change of an
-- offering runs under advisory key 70 (keyed class 73868570, hashtext of
-- the offering id; two offerings in sorted order for a deferral). A freed
-- seat goes to the oldest waiting entry as an offer held 48 hours, never
-- past the add deadline; the worker expires offers and places left after the
-- add deadline (sis.expire_waitlist_offers()).
--
-- Holds never refuse any of these steps and nothing here reads them
-- (FINF-07; owner decision 2026-12-21: no hold blocks earned records,
-- results or learning automatically). Only the manual registrar hold types
-- withhold the official transcript or the award, each by hand, with a
-- reason code that fits it.
--
-- Earned courses are approved transfer credit and prior learning
-- (sis.external_credits, task 56; they meet a requisite whatever its minimum
-- grade, because two HQ equivalence approvers judged the equivalence) and
-- released course results (Phase 3, CMS-SIS-04), which do not exist yet:
-- sis.earned_course_grades() returns no row until that task replaces it (an
-- invoker function owned by the migrator; the definers that read it stay).
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO, AUDIT_SCHEMA -- reason: the definers insert their own audit events (codes and ids only, D12), with the audit writer column grants and one insert policy limited to their own actions on HQ's stream; definers owned by the NOLOGIN fn_sis_courses (D3), executable only as FUNCTION_GRANTS lists; their context-function grants and the exact reads of the curriculum rules (kind R)

-- ---------------------------------------------------------------------------
-- Internal helpers (owner fn_sis_courses; no grant to any login role)
-- ---------------------------------------------------------------------------

-- The caller is the HQ registrar, checked in the database (D3).
CREATE FUNCTION sis.require_registrar() RETURNS void
  LANGUAGE plpgsql
  STABLE
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  -- IS NOT TRUE: a NULL answer fails closed.
  IF core.caller_holds_sis_permission(app.hq_tenant_id(), 'sis.record.manage') IS NOT TRUE THEN
    RAISE EXCEPTION 'sis.permission_denied: the HQ registrar changes course registration'
      USING ERRCODE = '42501';
  END IF;
END
$fn$;
COMMENT ON FUNCTION sis.require_registrar() IS
  'Refuses a caller without sis.record.manage on HQ (task 29); for fn_sis_courses only.';

-- A registrar never changes their own registration: no self-approval of an
-- override, no own hold placed or released, no own course or waitlist step
-- (separation of duties; security review). Fixed code sis.self_approval.
CREATE FUNCTION sis.refuse_own_record(p_student_id uuid) RETURNS void
  LANGUAGE plpgsql
  STABLE
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF p_student_id IS NOT DISTINCT FROM app.person_id() THEN
    RAISE EXCEPTION 'sis.self_approval: a registrar never changes their own registration'
      USING ERRCODE = '42501';
  END IF;
END
$fn$;
COMMENT ON FUNCTION sis.refuse_own_record(uuid) IS
  'Refuses a registrar step on the caller''s own student record (task 29); for fn_sis_courses only.';

-- One key date of a session, or NULL when it is not set.
CREATE FUNCTION sis.course_session_date(p_session_id uuid, p_kind text) RETURNS timestamptz
  LANGUAGE sql
  STABLE
  SET search_path = pg_catalog, pg_temp
  RETURN (SELECT d.at FROM sis.session_dates d WHERE d.session_id = p_session_id AND d.kind = p_kind);
COMMENT ON FUNCTION sis.course_session_date(uuid, text) IS
  'One key date of a session, or NULL (task 29); for fn_sis_courses only.';

-- The timeline row of a step (D8): the signed-in person, or the system
-- (the worker, no person).
CREATE FUNCTION sis.course_history(p_student_id uuid, p_entity_type text, p_entity_id uuid,
                                   p_from text, p_to text, p_reason_code text) RETURNS void
  LANGUAGE sql
  VOLATILE
  SET search_path = pg_catalog, pg_temp
AS $fn$
  INSERT INTO sis.status_history (student_id, entity_type, entity_id, from_status, to_status,
                                  reason_code, actor_type, actor_id)
  VALUES (p_student_id, p_entity_type, p_entity_id, p_from, p_to, p_reason_code,
          CASE WHEN app.person_id() IS NULL THEN 'system' ELSE 'person' END, app.person_id())
$fn$;
COMMENT ON FUNCTION sis.course_history(uuid, text, uuid, text, text, text) IS
  'Writes one sis timeline row of a course registration step (D8; task 29); for fn_sis_courses only.';

-- The audit event of a step, on HQ's stream: the academic record is HQ's
-- (FMS-09). Codes and ids only (D12).
CREATE FUNCTION sis.course_audit(p_action text, p_reason_code text, p_target_type text,
                                 p_target_id uuid, p_target_tenant_id uuid, p_student_id uuid,
                                 p_correlation_id uuid) RETURNS void
  LANGUAGE sql
  VOLATILE
  SET search_path = pg_catalog, pg_temp
AS $fn$
  INSERT INTO audit.events (tenant_id, occurred_at, schema_version, category, action, outcome,
                            reason_code, actor_type, actor_id, target_type, target_id,
                            target_tenant_id, subject_person_id, correlation_id)
  VALUES (app.hq_tenant_id(), pg_catalog.now(), 1, 'academic', p_action, 'success', p_reason_code,
          CASE WHEN app.person_id() IS NULL THEN 'system' ELSE 'person' END, app.person_id(),
          p_target_type, p_target_id, p_target_tenant_id, p_student_id, p_correlation_id)
$fn$;
COMMENT ON FUNCTION sis.course_audit(text, text, text, uuid, uuid, uuid, uuid) IS
  'Writes the HQ audit event of a course registration step (D12; task 29); for fn_sis_courses only.';

-- Seats taken in an offering: active enrollments and open waitlist offers
-- (other than one entry, whose own offer is being taken up).
CREATE FUNCTION sis.offering_seats_taken(p_offering_id uuid, p_except_entry_id uuid)
  RETURNS integer
  LANGUAGE sql
  STABLE
  SET search_path = pg_catalog, pg_temp
  RETURN (SELECT pg_catalog.count(*) FROM sis.course_enrollments c
           WHERE c.course_offering_id = p_offering_id AND c.status = 'enrolled')
       + (SELECT pg_catalog.count(*) FROM sis.waitlist_entries w
           WHERE w.course_offering_id = p_offering_id AND w.status = 'offered'
             AND w.offer_expires_at > pg_catalog.now()
             AND w.id IS DISTINCT FROM p_except_entry_id);
COMMENT ON FUNCTION sis.offering_seats_taken(uuid, uuid) IS
  'Active enrollments plus open waitlist offers of an offering (task 29); for fn_sis_courses only.';

-- The course of a course version (kind R).
CREATE FUNCTION sis.course_of_version(p_course_version_id uuid) RETURNS uuid
  LANGUAGE sql
  STABLE
  SET search_path = pg_catalog, pg_temp
  RETURN (SELECT v.course_id FROM curriculum.course_versions v WHERE v.id = p_course_version_id);
COMMENT ON FUNCTION sis.course_of_version(uuid) IS
  'The course of a course version (task 29); for fn_sis_courses only.';

-- Whether a course belongs to a program version's courses (any version of
-- the course: a cohort keeps its program version, CMS-SIS-02, while the
-- offerings move to newer course versions).
CREATE FUNCTION sis.course_in_program(p_program_version_id uuid, p_course_id uuid) RETURNS boolean
  LANGUAGE sql
  STABLE
  SET search_path = pg_catalog, pg_temp
  RETURN EXISTS (SELECT 1 FROM curriculum.program_version_courses pvc
                   JOIN curriculum.course_versions v ON v.id = pvc.course_version_id
                  WHERE pvc.program_version_id = p_program_version_id
                    AND v.course_id = p_course_id);
COMMENT ON FUNCTION sis.course_in_program(uuid, uuid) IS
  'Whether a course is in a program version''s courses (task 29); for fn_sis_courses only.';

-- ---------------------------------------------------------------------------
-- Earned grades and requisites
-- ---------------------------------------------------------------------------

-- A student's earned course grades: (course, grade code, grade scheme
-- version) from released course results only, which come with CMS-SIS-04
-- in Phase 3, so it returns no row yet. Owned by the migrator so that task
-- replaces it. Approved transfer credit is not a grade: the requisite rules
-- read it from sis.external_credits directly (never add it here twice).
CREATE FUNCTION sis.earned_course_grades(p_student_id uuid)
  RETURNS TABLE (course_id uuid, grade_code text, grade_scheme_version_id uuid)
  LANGUAGE sql
  STABLE
  SET search_path = pg_catalog, pg_temp
AS $fn$
  SELECT NULL::uuid, NULL::text, NULL::uuid WHERE p_student_id IS NULL AND false
$fn$;
COMMENT ON FUNCTION sis.earned_course_grades(uuid) IS
  'A student''s earned course grades from released results for the requisite rules; no source until Phase 3 (task 29; transfer credit is read from sis.external_credits).';

-- How many requisite groups of a course version the student does not meet
-- (0 = all met). A prerequisite group needs one of its courses credited
-- (external credit) or earned with a passing grade at or above its minimum
-- code (looked up in the earned
-- grade's own scheme version; an unknown code is unmet, fail closed); a
-- corequisite group one of its courses earned or actively enrolled in the
-- same session; an antirequisite group none of its courses earned or
-- actively enrolled.
CREATE FUNCTION sis.unmet_requisite_groups(p_student_id uuid, p_course_version_id uuid,
                                           p_session_id uuid) RETURNS integer
  LANGUAGE sql
  STABLE
  SET search_path = pg_catalog, pg_temp
AS $fn$
  WITH graded AS (
    SELECT e.course_id, e.grade_scheme_version_id, b.min_percent_bp
      FROM sis.earned_course_grades(p_student_id) e
      JOIN curriculum.grade_scheme_bands b
        ON b.grade_scheme_version_id = e.grade_scheme_version_id AND b.code = e.grade_code
     WHERE b.is_passing
  ), credited AS (
    SELECT x.equivalent_course_id AS course_id FROM sis.external_credits x
     WHERE x.student_id = p_student_id
  ), earned AS (
    SELECT g.course_id FROM graded g UNION SELECT c.course_id FROM credited c
  ), active_now AS (
    SELECT c.course_id, c.session_id FROM sis.course_enrollments c
     WHERE c.student_id = p_student_id AND c.status = 'enrolled'
  )
  SELECT pg_catalog.count(*)::integer
    FROM curriculum.prerequisite_groups g
   WHERE g.course_version_id = p_course_version_id
     AND CASE g.kind
           WHEN 'prerequisite' THEN NOT EXISTS (
             SELECT 1 FROM curriculum.prerequisite_courses pc
              WHERE pc.group_id = g.id
                AND (EXISTS (SELECT 1 FROM credited c WHERE c.course_id = pc.course_id)
                     OR EXISTS (
                       SELECT 1 FROM graded e
                        WHERE e.course_id = pc.course_id
                          AND (pc.min_grade_code IS NULL
                               OR EXISTS (SELECT 1 FROM curriculum.grade_scheme_bands m
                                           WHERE m.grade_scheme_version_id = e.grade_scheme_version_id
                                             AND m.code = pc.min_grade_code
                                             AND e.min_percent_bp >= m.min_percent_bp)))))
           WHEN 'corequisite' THEN NOT EXISTS (
             SELECT 1 FROM curriculum.prerequisite_courses pc
              WHERE pc.group_id = g.id
                AND (EXISTS (SELECT 1 FROM earned e WHERE e.course_id = pc.course_id)
                     OR EXISTS (SELECT 1 FROM active_now a
                                 WHERE a.course_id = pc.course_id AND a.session_id = p_session_id)))
           ELSE EXISTS (
             SELECT 1 FROM curriculum.prerequisite_courses pc
              WHERE pc.group_id = g.id
                AND (EXISTS (SELECT 1 FROM earned e WHERE e.course_id = pc.course_id)
                     OR EXISTS (SELECT 1 FROM active_now a WHERE a.course_id = pc.course_id)))
         END
$fn$;
COMMENT ON FUNCTION sis.unmet_requisite_groups(uuid, uuid, uuid) IS
  'How many requisite groups of a course version a student does not meet (CMS-SIS-03; task 29); for fn_sis_courses only.';

-- ---------------------------------------------------------------------------
-- Waitlist offers (internal; the caller holds the offering's key 70 lock)
-- ---------------------------------------------------------------------------

-- Offers each free seat of an offering to the oldest waiting entry, held 48
-- hours and never past the add deadline. Returns how many it offered.
CREATE FUNCTION sis.offer_waitlist_seats(p_offering_id uuid, p_correlation_id uuid)
  RETURNS integer
  LANGUAGE plpgsql
  VOLATILE
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_offering record;
  v_add timestamptz;
  v_entry record;
  v_offered integer := 0;
BEGIN
  SELECT o.session_id, o.capacity INTO v_offering
    FROM sis.course_offerings o WHERE o.id = p_offering_id;
  v_add := sis.course_session_date(v_offering.session_id, 'add_deadline');
  -- An offering without a cap never fills, so nobody waits for it.
  IF NOT FOUND OR v_offering.capacity IS NULL OR v_add IS NULL OR pg_catalog.now() >= v_add THEN
    RETURN 0;
  END IF;
  WHILE sis.offering_seats_taken(p_offering_id, NULL) < v_offering.capacity LOOP
    SELECT w.id, w.student_id INTO v_entry
      FROM sis.waitlist_entries w
     WHERE w.course_offering_id = p_offering_id AND w.status = 'waiting'
     ORDER BY w.requested_at, w.id
     LIMIT 1
       FOR UPDATE;
    EXIT WHEN NOT FOUND;
    UPDATE sis.waitlist_entries
       SET status = 'offered', offered_at = pg_catalog.now(),
           offer_expires_at = LEAST(pg_catalog.now() + interval '48 hours', v_add)
     WHERE id = v_entry.id;
    PERFORM sis.course_history(v_entry.student_id, 'sis.waitlist_entry', v_entry.id, 'waiting',
                               'offered', 'seat_released');
    PERFORM sis.course_audit('sis.waitlist_entry.offered', 'seat_released', 'sis.waitlist_entry',
                             v_entry.id, app.hq_tenant_id(), v_entry.student_id, p_correlation_id);
    v_offered := v_offered + 1;
  END LOOP;
  RETURN v_offered;
END
$fn$;
COMMENT ON FUNCTION sis.offer_waitlist_seats(uuid, uuid) IS
  'Offers the free seats of an offering to the oldest waiting entries (task 29); for fn_sis_courses only.';

-- Settles a student's live waitlist places for a course once they hold an
-- active enrollment in it: the place for the enrolled offering is accepted,
-- the others withdrawn, so no seat is held for someone who cannot take it.
-- The freed seats of other offerings go on in the worker's run (their seat
-- locks are not taken here, to keep one lock order).
CREATE FUNCTION sis.settle_course_waitlist(p_student_id uuid, p_program_enrollment_id uuid,
                                           p_course_id uuid, p_offering_id uuid,
                                           p_course_enrollment_id uuid, p_correlation_id uuid)
  RETURNS void
  LANGUAGE plpgsql
  VOLATILE
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_entry record;
  v_to text;
BEGIN
  FOR v_entry IN
    SELECT w.id, w.status, w.course_offering_id FROM sis.waitlist_entries w
      JOIN sis.course_offerings o ON o.id = w.course_offering_id
     WHERE w.student_id = p_student_id AND w.program_enrollment_id = p_program_enrollment_id
       AND w.status IN ('waiting', 'offered')
       AND sis.course_of_version(o.course_version_id) = p_course_id
     ORDER BY w.id
       FOR UPDATE OF w
  LOOP
    v_to := CASE WHEN v_entry.course_offering_id = p_offering_id THEN 'accepted' ELSE 'withdrawn' END;
    UPDATE sis.waitlist_entries
       SET status = v_to, decided_at = pg_catalog.now(),
           course_enrollment_id = CASE WHEN v_to = 'accepted' THEN p_course_enrollment_id END
     WHERE id = v_entry.id;
    PERFORM sis.course_history(p_student_id, 'sis.waitlist_entry', v_entry.id, v_entry.status,
                               v_to, 'enrolled');
    IF v_to = 'withdrawn' THEN
      PERFORM sis.course_audit('sis.waitlist_entry.withdrawn', 'enrolled', 'sis.waitlist_entry',
                               v_entry.id, app.hq_tenant_id(), p_student_id, p_correlation_id);
    END IF;
  END LOOP;
END
$fn$;
COMMENT ON FUNCTION sis.settle_course_waitlist(uuid, uuid, uuid, uuid, uuid, uuid) IS
  'Accepts or withdraws a student''s live waitlist places for a course they are now enrolled in (task 29); for fn_sis_courses only.';

-- ---------------------------------------------------------------------------
-- Overrides (owner fn_sis_courses; app_api)
-- ---------------------------------------------------------------------------

CREATE FUNCTION sis.approve_enrollment_override(p_program_enrollment_id uuid,
                                                p_course_offering_id uuid, p_kind text,
                                                p_reason_code text, p_correlation_id uuid)
  RETURNS uuid
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_enrollment record;
  v_course_version uuid;
  v_id uuid;
BEGIN
  PERFORM sis.require_registrar();
  SELECT e.student_id, e.status, e.program_version_id, e.enrolled_via_tenant_id INTO v_enrollment
    FROM sis.program_enrollments e WHERE e.id = p_program_enrollment_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'sis.program_enrollment_not_found: no such program enrollment'
      USING ERRCODE = 'P0002';
  END IF;
  IF v_enrollment.status <> 'active' THEN
    RAISE EXCEPTION 'sis.program_enrollment_not_active: the program enrollment is not active'
      USING ERRCODE = 'check_violation';
  END IF;
  PERFORM sis.refuse_own_record(v_enrollment.student_id);
  SELECT o.course_version_id INTO v_course_version
    FROM sis.course_offerings o WHERE o.id = p_course_offering_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'sis.course_offering_not_found: no such offering' USING ERRCODE = 'P0002';
  END IF;
  IF NOT sis.course_in_program(v_enrollment.program_version_id,
                               sis.course_of_version(v_course_version)) THEN
    RAISE EXCEPTION 'sis.course_not_in_program: the course is not part of the program version'
      USING ERRCODE = 'check_violation';
  END IF;
  PERFORM 1 FROM sis.enrollment_overrides o
   WHERE o.program_enrollment_id = p_program_enrollment_id
     AND o.course_offering_id = p_course_offering_id AND o.kind = p_kind;
  IF FOUND THEN
    RAISE EXCEPTION 'sis.override_exists: this override is already approved'
      USING ERRCODE = 'check_violation';
  END IF;
  INSERT INTO sis.enrollment_overrides (student_id, program_enrollment_id, course_offering_id, kind,
                                        reason_code, approved_by)
  VALUES (v_enrollment.student_id, p_program_enrollment_id, p_course_offering_id, p_kind,
          p_reason_code, app.person_id())
  RETURNING id INTO v_id;
  PERFORM sis.course_audit('sis.enrollment_override.approved', p_reason_code,
                           'sis.enrollment_override', v_id, v_enrollment.enrolled_via_tenant_id,
                           v_enrollment.student_id, p_correlation_id);
  RETURN v_id;
END
$fn$;
COMMENT ON FUNCTION sis.approve_enrollment_override(uuid, uuid, text, text, uuid) IS
  'The HQ registrar approves a requisites or late-add override for one offering, with a reason code (CMS-SIS-03; task 29).';

-- ---------------------------------------------------------------------------
-- Add (and repeat) a course (owner fn_sis_courses; app_api)
-- ---------------------------------------------------------------------------

CREATE FUNCTION sis.add_course_enrollment(p_program_enrollment_id uuid, p_course_offering_id uuid,
                                          p_section_id uuid, p_waitlist_entry_id uuid,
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
  v_drop timestamptz;
  v_entry record;
  v_late uuid;
  v_requisites uuid;
  v_prior integer;
  v_max integer;
  v_section_capacity integer;
  v_entry_id uuid;
  v_id uuid;
BEGIN
  PERFORM sis.require_registrar();
  SELECT e.student_id, e.status, e.program_version_id, e.enrolled_via_tenant_id INTO v_enrollment
    FROM sis.program_enrollments e WHERE e.id = p_program_enrollment_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'sis.program_enrollment_not_found: no such program enrollment'
      USING ERRCODE = 'P0002';
  END IF;
  IF v_enrollment.status <> 'active' THEN
    RAISE EXCEPTION 'sis.program_enrollment_not_active: the program enrollment is not active'
      USING ERRCODE = 'check_violation';
  END IF;
  PERFORM sis.refuse_own_record(v_enrollment.student_id);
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
  -- The add window (CMS-SIS-03 deadlines).
  v_open := sis.course_session_date(v_offering.session_id, 'registration_open');
  v_add := sis.course_session_date(v_offering.session_id, 'add_deadline');
  v_drop := sis.course_session_date(v_offering.session_id, 'drop_deadline');
  IF v_add IS NULL OR v_drop IS NULL THEN
    RAISE EXCEPTION 'sis.deadlines_not_set: the session has no add_deadline and drop_deadline'
      USING ERRCODE = 'check_violation';
  END IF;
  IF v_open IS NOT NULL AND v_now < v_open THEN
    RAISE EXCEPTION 'sis.registration_not_open: registration has not opened'
      USING ERRCODE = 'check_violation';
  END IF;
  -- An open waitlist offer never runs past the add deadline (its expiry).
  IF v_now >= v_add AND v_entry_id IS NULL THEN
    SELECT o.id INTO v_late FROM sis.enrollment_overrides o
     WHERE o.program_enrollment_id = p_program_enrollment_id
       AND o.course_offering_id = p_course_offering_id AND o.kind = 'late_add';
    IF v_late IS NULL OR v_now >= v_drop THEN
      RAISE EXCEPTION 'sis.add_deadline_passed: the add deadline has passed'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  -- No second active enrollment in the offering or the course (the unique
  -- indexes are the backstop under concurrency).
  PERFORM 1 FROM sis.course_enrollments c
   WHERE c.status = 'enrolled'
     AND ((c.student_id = v_enrollment.student_id AND c.course_offering_id = p_course_offering_id)
          OR (c.program_enrollment_id = p_program_enrollment_id AND c.course_id = v_course));
  IF FOUND THEN
    RAISE EXCEPTION 'sis.course_enrollment_duplicate: the student is already enrolled in this course'
      USING ERRCODE = 'check_violation';
  END IF;
  -- Repeats count attempts that counted (a removal or a deferral is none), up
  -- to the program version's academic rules (CMS-SIS-02, CMS-SIS-03).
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
  -- The curriculum's requisites, or an approved override (CMS-SIS-03).
  IF sis.unmet_requisite_groups(v_enrollment.student_id, v_offering.course_version_id,
                                v_offering.session_id) > 0 THEN
    SELECT o.id INTO v_requisites FROM sis.enrollment_overrides o
     WHERE o.program_enrollment_id = p_program_enrollment_id
       AND o.course_offering_id = p_course_offering_id AND o.kind = 'requisites';
    IF v_requisites IS NULL THEN
      RAISE EXCEPTION 'sis.requisites_not_met: a prerequisite, corequisite or antirequisite rule is not met'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  -- The queue first: a seat freed by an expired offer or a raised capacity
  -- goes to the oldest waiting entry, never to a direct add (rolled back
  -- with the add when it is refused).
  IF v_entry_id IS NULL THEN
    PERFORM sis.offer_waitlist_seats(p_course_offering_id, p_correlation_id);
  END IF;
  -- Seats of the offering, then of the section.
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
  -- The delivering tenant is the program enrollment's recruiting tenant,
  -- the only delivering link a student has before transfers.
  -- TODO(M1-30): take it from the student's current delivering, successor
  -- or teach-out link once transfers open them (data model 3.2), in a new
  -- definer: this one is never replaced.
  INSERT INTO sis.course_enrollments (student_id, program_enrollment_id, course_offering_id,
                                      course_id, course_version_id, session_id,
                                      delivering_tenant_id, attempt_no, repeat_code,
                                      requisites_override_id, late_add_override_id,
                                      waitlist_entry_id, created_by)
  VALUES (v_enrollment.student_id, p_program_enrollment_id, p_course_offering_id, v_course,
          v_offering.course_version_id, v_offering.session_id,
          v_enrollment.enrolled_via_tenant_id, v_prior + 1,
          CASE WHEN v_prior = 0 THEN 'first' ELSE 'repeat' END, v_requisites, v_late, v_entry_id,
          app.person_id())
  RETURNING id INTO v_id;
  IF p_section_id IS NOT NULL THEN
    INSERT INTO sis.section_memberships (student_id, course_enrollment_id, section_id)
    VALUES (v_enrollment.student_id, v_id, p_section_id);
  END IF;
  PERFORM sis.course_history(v_enrollment.student_id, 'sis.course_enrollment', v_id, NULL,
                             'enrolled',
                             CASE WHEN v_prior = 0 THEN 'first_attempt' ELSE 'repeat_attempt' END);
  -- The student's live places for this course are settled by it: accepted
  -- for this offering, withdrawn for the others (their seats go on to the
  -- next in line through the worker's run).
  PERFORM sis.settle_course_waitlist(v_enrollment.student_id, p_program_enrollment_id, v_course,
                                     p_course_offering_id, v_id, p_correlation_id);
  PERFORM sis.course_audit('sis.course_enrollment.added',
                           CASE WHEN v_prior = 0 THEN 'first_attempt' ELSE 'repeat_attempt' END,
                           'sis.course_enrollment', v_id, v_enrollment.enrolled_via_tenant_id,
                           v_enrollment.student_id, p_correlation_id);
  RETURN v_id;
END
$fn$;
COMMENT ON FUNCTION sis.add_course_enrollment(uuid, uuid, uuid, uuid, uuid) IS
  'The HQ registrar adds (or repeats) a course within the add window, its requisites, attempts and seats (CMS-SIS-03; task 29).';

-- ---------------------------------------------------------------------------
-- Remove (before drop_deadline) and withdraw (owner fn_sis_courses; app_api)
-- ---------------------------------------------------------------------------

CREATE FUNCTION sis.end_course_enrollment(p_course_enrollment_id uuid, p_action text,
                                          p_reason_code text, p_correlation_id uuid)
  RETURNS void
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_now timestamptz := pg_catalog.now();
  v_offering uuid;
  v_current record;
  v_drop timestamptz;
  v_last timestamptz;
  v_to text;
BEGIN
  PERFORM sis.require_registrar();
  IF p_action IS NULL OR p_action NOT IN ('drop_course', 'withdraw')
     OR p_reason_code IS NULL OR p_reason_code NOT IN (
       'student_request', 'academic_advice', 'medical', 'personal_circumstances',
       'administrative_error') THEN
    RAISE EXCEPTION 'sis.request_invalid: unknown step or reason' USING ERRCODE = '22023';
  END IF;
  SELECT c.course_offering_id INTO v_offering
    FROM sis.course_enrollments c WHERE c.id = p_course_enrollment_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'sis.course_enrollment_not_found: no such course enrollment'
      USING ERRCODE = 'P0002';
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(73868570, pg_catalog.hashtext(v_offering::text));
  SELECT c.student_id, c.session_id, c.status, c.delivering_tenant_id INTO v_current
    FROM sis.course_enrollments c WHERE c.id = p_course_enrollment_id FOR UPDATE;
  -- The lock sees only an active enrollment (the owner's update policy).
  IF NOT FOUND OR v_current.status IS DISTINCT FROM 'enrolled' THEN
    RAISE EXCEPTION 'sis.course_enrollment_not_active: the course enrollment has ended'
      USING ERRCODE = 'check_violation';
  END IF;
  PERFORM sis.refuse_own_record(v_current.student_id);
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
  PERFORM sis.course_history(v_current.student_id, 'sis.course_enrollment', p_course_enrollment_id,
                             'enrolled', v_to, p_reason_code);
  PERFORM sis.course_audit('sis.course_enrollment.' || v_to, p_reason_code, 'sis.course_enrollment',
                           p_course_enrollment_id, v_current.delivering_tenant_id,
                           v_current.student_id, p_correlation_id);
  PERFORM sis.offer_waitlist_seats(v_offering, p_correlation_id);
END
$fn$;
COMMENT ON FUNCTION sis.end_course_enrollment(uuid, text, text, uuid) IS
  'The HQ registrar removes a course (before drop_deadline) or withdraws (until the last withdrawal date) a course enrollment (CMS-SIS-03; task 29).';

-- ---------------------------------------------------------------------------
-- Defer (owner fn_sis_courses; app_api)
-- ---------------------------------------------------------------------------

CREATE FUNCTION sis.defer_course_enrollment(p_course_enrollment_id uuid,
                                            p_target_offering_id uuid, p_target_section_id uuid,
                                            p_reason_code text, p_correlation_id uuid)
  RETURNS uuid
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_now timestamptz := pg_catalog.now();
  v_offering uuid;
  v_current record;
  v_from_start date;
  v_target record;
  v_limit timestamptz;
  v_target_add timestamptz;
  v_requisites uuid;
  v_section_capacity integer;
  v_new uuid := app.uuidv7();
  v_own_offer uuid;
BEGIN
  PERFORM sis.require_registrar();
  IF p_reason_code IS NULL OR p_reason_code NOT IN (
       'student_request', 'academic_advice', 'medical', 'personal_circumstances',
       'administrative_error') THEN
    RAISE EXCEPTION 'sis.request_invalid: unknown reason' USING ERRCODE = '22023';
  END IF;
  SELECT c.course_offering_id INTO v_offering
    FROM sis.course_enrollments c WHERE c.id = p_course_enrollment_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'sis.course_enrollment_not_found: no such course enrollment'
      USING ERRCODE = 'P0002';
  END IF;
  IF p_target_offering_id IS NULL OR p_target_offering_id = v_offering THEN
    RAISE EXCEPTION 'sis.deferral_target_invalid: defer into a later offering of the course'
      USING ERRCODE = 'check_violation';
  END IF;
  -- Both offerings' seats, in sorted order (advisory key 70).
  PERFORM pg_catalog.pg_advisory_xact_lock(73868570, pg_catalog.hashtext(o::text))
     FROM pg_catalog.unnest(ARRAY[v_offering, p_target_offering_id]) AS o
    ORDER BY o::text;
  SELECT c.* INTO v_current FROM sis.course_enrollments c
   WHERE c.id = p_course_enrollment_id FOR UPDATE;
  -- The lock sees only an active enrollment (the owner's update policy).
  IF NOT FOUND OR v_current.status IS DISTINCT FROM 'enrolled' THEN
    RAISE EXCEPTION 'sis.course_enrollment_not_active: the course enrollment has ended'
      USING ERRCODE = 'check_violation';
  END IF;
  PERFORM sis.refuse_own_record(v_current.student_id);
  PERFORM 1 FROM sis.program_enrollments e
   WHERE e.id = v_current.program_enrollment_id AND e.status = 'active';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'sis.program_enrollment_not_active: the program enrollment is not active'
      USING ERRCODE = 'check_violation';
  END IF;
  -- A deferral is decided before the census (or drop_deadline).
  v_limit := COALESCE(sis.course_session_date(v_current.session_id, 'census'),
                      sis.course_session_date(v_current.session_id, 'drop_deadline'));
  IF v_limit IS NULL THEN
    RAISE EXCEPTION 'sis.deadlines_not_set: the session has no census or drop_deadline'
      USING ERRCODE = 'check_violation';
  END IF;
  IF v_now >= v_limit THEN
    RAISE EXCEPTION 'sis.deferral_deadline_passed: the deferral deadline has passed'
      USING ERRCODE = 'check_violation';
  END IF;
  -- The target: the same course, a session that starts later, still open.
  SELECT s.starts_on INTO v_from_start FROM sis.academic_sessions s WHERE s.id = v_current.session_id;
  SELECT o.course_version_id, o.session_id, o.capacity, s.starts_on INTO v_target
    FROM sis.course_offerings o JOIN sis.academic_sessions s ON s.id = o.session_id
   WHERE o.id = p_target_offering_id;
  IF NOT FOUND OR sis.course_of_version(v_target.course_version_id) IS DISTINCT FROM v_current.course_id
     OR v_target.starts_on <= v_from_start THEN
    RAISE EXCEPTION 'sis.deferral_target_invalid: defer into a later offering of the course'
      USING ERRCODE = 'check_violation';
  END IF;
  v_target_add := sis.course_session_date(v_target.session_id, 'add_deadline');
  IF v_target_add IS NULL OR v_now >= v_target_add THEN
    RAISE EXCEPTION 'sis.deferral_target_closed: the later offering is not open for adds'
      USING ERRCODE = 'check_violation';
  END IF;
  -- The requisites of the target version, or an approved override for the
  -- target offering. The deferred attempt's override carries over only to
  -- the same course version (the rules it set aside), recorded as a new
  -- override row of the target offering with its reason; a different version
  -- needs its own approval (security review).
  IF sis.unmet_requisite_groups(v_current.student_id, v_target.course_version_id,
                                v_target.session_id) > 0 THEN
    SELECT o.id INTO v_requisites FROM sis.enrollment_overrides o
     WHERE o.program_enrollment_id = v_current.program_enrollment_id
       AND o.course_offering_id = p_target_offering_id AND o.kind = 'requisites';
    IF v_requisites IS NULL AND v_current.requisites_override_id IS NOT NULL
       AND v_target.course_version_id = v_current.course_version_id THEN
      INSERT INTO sis.enrollment_overrides (student_id, program_enrollment_id, course_offering_id,
                                            kind, reason_code, approved_by)
      SELECT v_current.student_id, v_current.program_enrollment_id, p_target_offering_id,
             'requisites', o.reason_code, app.person_id()
        FROM sis.enrollment_overrides o WHERE o.id = v_current.requisites_override_id
      RETURNING id INTO v_requisites;
      PERFORM sis.course_audit('sis.enrollment_override.approved', 'carried_by_deferral',
                               'sis.enrollment_override', v_requisites,
                               v_current.delivering_tenant_id, v_current.student_id,
                               p_correlation_id);
    END IF;
    IF v_requisites IS NULL THEN
      RAISE EXCEPTION 'sis.requisites_not_met: a prerequisite, corequisite or antirequisite rule is not met'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  -- The target's queue first, as an add: the student's own open offer
  -- there is their seat; otherwise free seats go to the waiting entries
  -- before the deferral may take one (rolled back if it is refused).
  SELECT w.id INTO v_own_offer FROM sis.waitlist_entries w
   WHERE w.student_id = v_current.student_id
     AND w.program_enrollment_id = v_current.program_enrollment_id
     AND w.course_offering_id = p_target_offering_id
     AND w.status = 'offered' AND w.offer_expires_at > v_now;
  IF v_own_offer IS NULL THEN
    PERFORM sis.offer_waitlist_seats(p_target_offering_id, p_correlation_id);
  END IF;
  IF v_target.capacity IS NOT NULL
     AND sis.offering_seats_taken(p_target_offering_id, v_own_offer) >= v_target.capacity THEN
    RAISE EXCEPTION 'sis.offering_full: the offering has no free seat'
      USING ERRCODE = 'check_violation';
  END IF;
  IF p_target_section_id IS NOT NULL THEN
    SELECT s.capacity INTO v_section_capacity
      FROM sis.sections s
     WHERE s.id = p_target_section_id AND s.course_offering_id = p_target_offering_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'sis.section_not_in_offering: the section is not of this offering'
        USING ERRCODE = 'check_violation';
    END IF;
    IF v_section_capacity IS NOT NULL
       AND (SELECT pg_catalog.count(*) FROM sis.section_memberships m
             WHERE m.section_id = p_target_section_id AND m.valid_to IS NULL) >= v_section_capacity THEN
      RAISE EXCEPTION 'sis.section_full: the section has no free seat'
        USING ERRCODE = 'check_violation';
    END IF;
  ELSIF EXISTS (SELECT 1 FROM sis.sections s WHERE s.course_offering_id = p_target_offering_id) THEN
    RAISE EXCEPTION 'sis.section_required: the offering has sections; name one'
      USING ERRCODE = 'check_violation';
  END IF;
  -- The deferred attempt ends first (one active enrollment per course); the
  -- new one keeps its attempt number: a deferral is no attempt.
  UPDATE sis.course_enrollments
     SET status = 'deferred', ended_at = v_now, deferred_to_id = v_new
   WHERE id = p_course_enrollment_id;
  UPDATE sis.section_memberships SET valid_to = v_now
   WHERE course_enrollment_id = p_course_enrollment_id AND valid_to IS NULL;
  INSERT INTO sis.course_enrollments (id, student_id, program_enrollment_id, course_offering_id,
                                      course_id, course_version_id, session_id,
                                      delivering_tenant_id, attempt_no, repeat_code,
                                      requisites_override_id, created_by)
  VALUES (v_new, v_current.student_id, v_current.program_enrollment_id, p_target_offering_id,
          v_current.course_id, v_target.course_version_id, v_target.session_id,
          v_current.delivering_tenant_id, v_current.attempt_no, v_current.repeat_code,
          v_requisites, app.person_id());
  IF p_target_section_id IS NOT NULL THEN
    INSERT INTO sis.section_memberships (student_id, course_enrollment_id, section_id)
    VALUES (v_current.student_id, v_new, p_target_section_id);
  END IF;
  PERFORM sis.settle_course_waitlist(v_current.student_id, v_current.program_enrollment_id,
                                     v_current.course_id, p_target_offering_id, v_new,
                                     p_correlation_id);
  PERFORM sis.course_history(v_current.student_id, 'sis.course_enrollment', p_course_enrollment_id,
                             'enrolled', 'deferred', p_reason_code);
  PERFORM sis.course_history(v_current.student_id, 'sis.course_enrollment', v_new, NULL,
                             'enrolled', 'deferred_from_earlier_session');
  PERFORM sis.course_audit('sis.course_enrollment.deferred', p_reason_code, 'sis.course_enrollment',
                           p_course_enrollment_id, v_current.delivering_tenant_id,
                           v_current.student_id, p_correlation_id);
  PERFORM sis.course_audit('sis.course_enrollment.added', 'deferred_from_earlier_session',
                           'sis.course_enrollment', v_new, v_current.delivering_tenant_id,
                           v_current.student_id, p_correlation_id);
  PERFORM sis.offer_waitlist_seats(v_offering, p_correlation_id);
  RETURN v_new;
END
$fn$;
COMMENT ON FUNCTION sis.defer_course_enrollment(uuid, uuid, uuid, text, uuid) IS
  'The HQ registrar defers a course enrollment, before the census, into a later offering of the same course (CMS-SIS-03; task 29).';

-- ---------------------------------------------------------------------------
-- Waitlist (owner fn_sis_courses; app_api, app_worker)
-- ---------------------------------------------------------------------------

CREATE FUNCTION sis.join_course_waitlist(p_program_enrollment_id uuid, p_course_offering_id uuid,
                                         p_section_id uuid, p_correlation_id uuid)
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
  PERFORM sis.require_registrar();
  SELECT e.student_id, e.status, e.program_version_id, e.enrolled_via_tenant_id INTO v_enrollment
    FROM sis.program_enrollments e WHERE e.id = p_program_enrollment_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'sis.program_enrollment_not_found: no such program enrollment'
      USING ERRCODE = 'P0002';
  END IF;
  IF v_enrollment.status <> 'active' THEN
    RAISE EXCEPTION 'sis.program_enrollment_not_active: the program enrollment is not active'
      USING ERRCODE = 'check_violation';
  END IF;
  PERFORM sis.refuse_own_record(v_enrollment.student_id);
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
  RETURN v_id;
END
$fn$;
COMMENT ON FUNCTION sis.join_course_waitlist(uuid, uuid, uuid, uuid) IS
  'The HQ registrar puts a student on the waitlist of a full offering within the add window (task 29).';

CREATE FUNCTION sis.withdraw_waitlist_entry(p_waitlist_entry_id uuid, p_correlation_id uuid)
  RETURNS void
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_offering uuid;
  v_entry record;
BEGIN
  PERFORM sis.require_registrar();
  SELECT w.course_offering_id INTO v_offering
    FROM sis.waitlist_entries w WHERE w.id = p_waitlist_entry_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'sis.waitlist_entry_not_found: no such waitlist entry' USING ERRCODE = 'P0002';
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(73868570, pg_catalog.hashtext(v_offering::text));
  SELECT w.student_id, w.status INTO v_entry
    FROM sis.waitlist_entries w WHERE w.id = p_waitlist_entry_id FOR UPDATE;
  -- The lock sees only a live entry (the owner's update policy).
  IF NOT FOUND OR v_entry.status NOT IN ('waiting', 'offered') THEN
    RAISE EXCEPTION 'sis.waitlist_entry_not_live: the waitlist entry has ended'
      USING ERRCODE = 'check_violation';
  END IF;
  PERFORM sis.refuse_own_record(v_entry.student_id);
  UPDATE sis.waitlist_entries SET status = 'withdrawn', decided_at = pg_catalog.now()
   WHERE id = p_waitlist_entry_id;
  PERFORM sis.course_history(v_entry.student_id, 'sis.waitlist_entry', p_waitlist_entry_id,
                             v_entry.status, 'withdrawn', 'student_request');
  PERFORM sis.course_audit('sis.waitlist_entry.withdrawn', 'student_request', 'sis.waitlist_entry',
                           p_waitlist_entry_id, app.hq_tenant_id(), v_entry.student_id,
                           p_correlation_id);
  IF v_entry.status = 'offered' THEN
    PERFORM sis.offer_waitlist_seats(v_offering, p_correlation_id);
  END IF;
END
$fn$;
COMMENT ON FUNCTION sis.withdraw_waitlist_entry(uuid, uuid) IS
  'The HQ registrar takes a student off a waitlist; a held seat goes to the next entry (task 29).';

-- The worker's run (every 5 minutes): offers past their expiry and places
-- still waiting after the add deadline expire, and freed seats go to the
-- next entries. Returns how many entries expired (at most p_limit).
CREATE FUNCTION sis.expire_waitlist_offers(p_limit integer) RETURNS integer
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_entry record;
  v_expired integer := 0;
  v_offerings uuid[] := ARRAY[]::uuid[];
  v_offering uuid;
BEGIN
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 1000 THEN
    RAISE EXCEPTION 'sis.request_invalid: the batch size is 1 to 1000' USING ERRCODE = '22023';
  END IF;
  FOR v_entry IN
    SELECT w.id, w.course_offering_id
      FROM sis.waitlist_entries w
      JOIN sis.course_offerings o ON o.id = w.course_offering_id
     WHERE (w.status = 'offered' AND w.offer_expires_at <= pg_catalog.now())
        OR (w.status = 'waiting'
            AND sis.course_session_date(o.session_id, 'add_deadline') <= pg_catalog.now())
     ORDER BY w.course_offering_id, w.requested_at, w.id
     LIMIT p_limit
  LOOP
    PERFORM pg_catalog.pg_advisory_xact_lock(73868570,
                                             pg_catalog.hashtext(v_entry.course_offering_id::text));
    UPDATE sis.waitlist_entries w
       SET status = 'expired', decided_at = pg_catalog.now()
     WHERE w.id = v_entry.id
       AND ((w.status = 'offered' AND w.offer_expires_at <= pg_catalog.now())
            OR w.status = 'waiting');
    IF FOUND THEN
      v_expired := v_expired + 1;
      v_offerings := v_offerings || v_entry.course_offering_id;
      PERFORM sis.course_history(w.student_id, 'sis.waitlist_entry', w.id, 'offered', 'expired',
                                 'offer_expired')
         FROM sis.waitlist_entries w WHERE w.id = v_entry.id AND w.offered_at IS NOT NULL;
      PERFORM sis.course_history(w.student_id, 'sis.waitlist_entry', w.id, 'waiting', 'expired',
                                 'add_deadline_passed')
         FROM sis.waitlist_entries w WHERE w.id = v_entry.id AND w.offered_at IS NULL;
      PERFORM sis.course_audit('sis.waitlist_entry.expired', 'deadline_passed',
                               'sis.waitlist_entry', w.id, app.hq_tenant_id(), w.student_id, NULL)
         FROM sis.waitlist_entries w WHERE w.id = v_entry.id;
    END IF;
  END LOOP;
  -- Also every offering whose queue waits next to a free seat (a raised
  -- capacity, a withdrawn place, an offer that lapsed before this run).
  v_offerings := v_offerings || ARRAY(
    SELECT DISTINCT w.course_offering_id FROM sis.waitlist_entries w
     WHERE w.status = 'waiting'
     ORDER BY w.course_offering_id
     LIMIT p_limit);
  FOR v_offering IN SELECT DISTINCT o FROM pg_catalog.unnest(v_offerings) AS o ORDER BY o LOOP
    PERFORM pg_catalog.pg_advisory_xact_lock(73868570, pg_catalog.hashtext(v_offering::text));
    PERFORM sis.offer_waitlist_seats(v_offering, NULL);
  END LOOP;
  RETURN v_expired;
END
$fn$;
COMMENT ON FUNCTION sis.expire_waitlist_offers(integer) IS
  'The worker expires waitlist offers past their hold and places left after the add deadline, and offers every free seat to the queue (task 29).';

-- ---------------------------------------------------------------------------
-- Holds (owner fn_sis_courses; app_api)
-- ---------------------------------------------------------------------------

CREATE FUNCTION sis.place_hold(p_student_id uuid, p_hold_type text, p_reason_code text,
                               p_correlation_id uuid)
  RETURNS uuid
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_id uuid;
BEGIN
  PERFORM sis.require_registrar();
  PERFORM 1 FROM sis.students s WHERE s.student_id = p_student_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'sis.student_not_found: no such student' USING ERRCODE = 'P0002';
  END IF;
  PERFORM sis.refuse_own_record(p_student_id);
  PERFORM 1 FROM sis.hold_types t WHERE t.code = p_hold_type;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'sis.hold_type_unknown: unknown hold type' USING ERRCODE = 'check_violation';
  END IF;
  PERFORM 1 FROM sis.holds h
   WHERE h.student_id = p_student_id AND h.hold_type = p_hold_type AND h.released_at IS NULL;
  IF FOUND THEN
    RAISE EXCEPTION 'sis.hold_exists: an open hold of this type exists'
      USING ERRCODE = 'check_violation';
  END IF;
  INSERT INTO sis.holds (student_id, hold_type, source_module, reason_code, placed_by)
  VALUES (p_student_id, p_hold_type, 'sis', p_reason_code, app.person_id())
  RETURNING id INTO v_id;
  PERFORM sis.course_history(p_student_id, 'sis.hold', v_id, NULL, 'placed', p_reason_code);
  PERFORM sis.course_audit('sis.hold.placed', p_reason_code, 'sis.hold', v_id, app.hq_tenant_id(),
                           p_student_id, p_correlation_id);
  RETURN v_id;
END
$fn$;
COMMENT ON FUNCTION sis.place_hold(uuid, text, text, uuid) IS
  'The HQ registrar places a hold by hand, with a reason code; no hold blocks earned records or learning (FINF-07; task 29).';

CREATE FUNCTION sis.release_hold(p_hold_id uuid, p_reason_code text, p_correlation_id uuid)
  RETURNS void
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_hold record;
BEGIN
  PERFORM sis.require_registrar();
  SELECT h.student_id, h.released_at INTO v_hold FROM sis.holds h WHERE h.id = p_hold_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'sis.hold_not_found: no such hold' USING ERRCODE = 'P0002';
  END IF;
  PERFORM sis.refuse_own_record(v_hold.student_id);
  -- The lock sees only an open hold (the owner's update policy).
  PERFORM 1 FROM sis.holds h WHERE h.id = p_hold_id FOR UPDATE;
  IF NOT FOUND OR v_hold.released_at IS NOT NULL THEN
    RAISE EXCEPTION 'sis.hold_not_open: the hold is already released'
      USING ERRCODE = 'check_violation';
  END IF;
  UPDATE sis.holds
     SET released_at = pg_catalog.now(), released_by = app.person_id(),
         release_reason_code = p_reason_code
   WHERE id = p_hold_id;
  PERFORM sis.course_history(v_hold.student_id, 'sis.hold', p_hold_id, 'placed', 'released',
                             p_reason_code);
  PERFORM sis.course_audit('sis.hold.released', p_reason_code, 'sis.hold', p_hold_id,
                           app.hq_tenant_id(), v_hold.student_id, p_correlation_id);
END
$fn$;
COMMENT ON FUNCTION sis.release_hold(uuid, text, uuid) IS
  'The HQ registrar releases a hold, once, with a reason code (task 29).';

-- ---------------------------------------------------------------------------
-- Reads (owner fn_sis_courses)
-- ---------------------------------------------------------------------------

-- A student's registration (course enrollments with their current section,
-- waitlist places, overrides, external credit and holds) as one document, for the HQ
-- registrar or the student themself only; NULL for an unknown student.
-- The delivering tenant is not part of it.
CREATE FUNCTION sis.student_registration(p_student_id uuid) RETURNS jsonb
  LANGUAGE plpgsql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  -- Staff ids (the override's approver) only for the registrar, never for
  -- the student (data minimization; security review).
  v_registrar boolean := COALESCE(core.caller_holds_sis_permission(app.hq_tenant_id(),
                                                                   'sis.record.manage'), false);
BEGIN
  IF p_student_id IS NULL
     OR (app.person_id() IS DISTINCT FROM p_student_id AND NOT v_registrar) THEN
    RAISE EXCEPTION 'sis.permission_denied: the student or the HQ registrar reads a registration'
      USING ERRCODE = '42501';
  END IF;
  RETURN (
    SELECT pg_catalog.jsonb_build_object(
      'studentId', s.student_id,
      'studentNumber', s.student_number,
      'courseEnrollments', COALESCE((
        SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
                 'id', c.id, 'programEnrollmentId', c.program_enrollment_id,
                 'courseOfferingId', c.course_offering_id, 'courseId', c.course_id,
                 'courseCode', cc.code, 'courseTitle', cc.title,
                 'courseVersionId', c.course_version_id, 'sessionId', c.session_id,
                 'sessionName', ss.name,
                 'sectionId', (SELECT m.section_id FROM sis.section_memberships m
                                WHERE m.course_enrollment_id = c.id AND m.valid_to IS NULL),
                 'attemptNo', c.attempt_no, 'repeatCode', c.repeat_code,
                 'gradingBasis', c.grading_basis, 'status', c.status,
                 'enrolledAt', c.enrolled_at, 'endedAt', c.ended_at,
                 'deferredToId', c.deferred_to_id,
                 'requisitesOverrideId', c.requisites_override_id,
                 'lateAddOverrideId', c.late_add_override_id)
               ORDER BY c.enrolled_at, c.id)
          FROM sis.course_enrollments c
          JOIN curriculum.courses cc ON cc.id = c.course_id
          JOIN sis.academic_sessions ss ON ss.id = c.session_id
         WHERE c.student_id = s.student_id), '[]'::jsonb),
      'waitlistEntries', COALESCE((
        SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
                 'id', w.id, 'programEnrollmentId', w.program_enrollment_id,
                 'courseOfferingId', w.course_offering_id, 'sectionId', w.section_id,
                 'status', w.status, 'requestedAt', w.requested_at,
                 'offerExpiresAt', w.offer_expires_at,
                 -- The place in the queue of a live entry (1 = next), never stored.
                 'position', CASE WHEN w.status = 'waiting' THEN (
                   SELECT pg_catalog.count(*) FROM sis.waitlist_entries q
                    WHERE q.course_offering_id = w.course_offering_id AND q.status = 'waiting'
                      AND (q.requested_at, q.id) <= (w.requested_at, w.id)) END)
               ORDER BY w.requested_at, w.id)
          FROM sis.waitlist_entries w WHERE w.student_id = s.student_id), '[]'::jsonb),
      'overrides', COALESCE((
        SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
                 'id', o.id, 'programEnrollmentId', o.program_enrollment_id,
                 'courseOfferingId', o.course_offering_id, 'kind', o.kind,
                 'reasonCode', o.reason_code,
                 'approvedBy', CASE WHEN v_registrar THEN o.approved_by END,
                 'approvedAt', o.approved_at)
               ORDER BY o.approved_at, o.id)
          FROM sis.enrollment_overrides o WHERE o.student_id = s.student_id), '[]'::jsonb),
      'externalCredits', COALESCE((
        SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
                 'id', x.id, 'programEnrollmentId', x.program_enrollment_id,
                 'sourceInstitution', x.source_institution,
                 'sourceCourseCode', x.source_course_code,
                 'sourceCourseTitle', x.source_course_title,
                 'creditsX100', x.credits_x100, 'creditType', x.credit_type,
                 'equivalentCourseId', x.equivalent_course_id,
                 'equivalentCourseVersionId', x.equivalent_course_version_id,
                 'creditBasis', x.credit_basis, 'approvedAt', x.approved_at)
               ORDER BY x.approved_at, x.id)
          FROM sis.external_credits x WHERE x.student_id = s.student_id), '[]'::jsonb),
      'holds', COALESCE((
        SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
                 'id', h.id, 'holdType', h.hold_type, 'label', t.label,
                 'withholdsOfficialTranscript', t.withholds_official_transcript,
                 'withholdsAward', t.withholds_award, 'reasonCode', h.reason_code,
                 'placedAt', h.placed_at, 'releasedAt', h.released_at,
                 'releaseReasonCode', h.release_reason_code)
               ORDER BY h.placed_at, h.id)
          FROM sis.holds h JOIN sis.hold_types t ON t.code = h.hold_type
         WHERE h.student_id = s.student_id), '[]'::jsonb))
      FROM sis.students s WHERE s.student_id = p_student_id);
END
$fn$;
COMMENT ON FUNCTION sis.student_registration(uuid) IS
  'A student''s course registration, waitlist places, overrides and holds, for the student or the HQ registrar (task 29).';

-- The facts the enrollment gate needs to let an existing student's further
-- course through as continuing study (task 16's TODO(M1-29); FMS-08,
-- REG-06, Decisions 44): the program enrollment's student, recruiting
-- tenant, program version, status and kept authorization. For the HQ
-- registrar or the student themself only.
CREATE FUNCTION sis.continuing_study_facts(p_program_enrollment_id uuid)
  RETURNS TABLE (student_id uuid, tenant_id uuid, program_version_id uuid, status text,
                 program_authorization_id uuid)
  LANGUAGE plpgsql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  RETURN QUERY
    SELECT e.student_id, e.enrolled_via_tenant_id, e.program_version_id, e.status,
           e.program_authorization_id
      FROM sis.program_enrollments e
     WHERE e.id = p_program_enrollment_id
       AND (e.student_id = app.person_id()
            OR core.caller_holds_sis_permission(app.hq_tenant_id(), 'sis.record.manage'));
END
$fn$;
COMMENT ON FUNCTION sis.continuing_study_facts(uuid) IS
  'A program enrollment''s facts for the continuing-study gate, for the student or the HQ registrar (task 29).';

-- A franchise's current enrolment for the teach-out funding re-check
-- (task 21's TODO(M1-29)): its active program enrollments. A count only.
CREATE FUNCTION sis.current_enrollment_count(p_tenant_id uuid) RETURNS integer
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  RETURN (SELECT pg_catalog.count(*)::integer FROM sis.program_enrollments e
           WHERE e.enrolled_via_tenant_id = p_tenant_id AND e.status = 'active');
COMMENT ON FUNCTION sis.current_enrollment_count(uuid) IS
  'The active program enrollments made through a tenant, for the worker''s funding re-check (task 29).';

-- ---------------------------------------------------------------------------
-- Grants and hand-overs
-- ---------------------------------------------------------------------------

GRANT USAGE ON SCHEMA app TO fn_sis_courses;
GRANT EXECUTE ON FUNCTION app.person_id(), app.tenant_ids(), app.hq_tenant_id(), app.uuidv7()
  TO fn_sis_courses;
-- The curriculum rules it enforces (kind R; app roles read them too).
GRANT USAGE ON SCHEMA curriculum TO fn_sis_courses;
GRANT SELECT ON curriculum.courses, curriculum.course_versions, curriculum.program_versions,
  curriculum.program_version_courses, curriculum.academic_rules_versions,
  curriculum.prerequisite_groups, curriculum.prerequisite_courses, curriculum.grade_scheme_bands
  TO fn_sis_courses;
-- Their audit events: the writer columns, and only their own actions on
-- HQ's stream (D12).
GRANT USAGE ON SCHEMA audit TO fn_sis_courses;
GRANT INSERT (tenant_id, occurred_at, schema_version, category, action, outcome, reason_code,
              severity, actor_type, actor_id, actor_session_id, auth_method, mfa_level,
              role_grant_id, on_behalf_of_actor_id, agent_config_version_id, agent_run_id,
              target_type, target_id, target_tenant_id, acting_scope_tenant_id, request_id,
              correlation_id, route, context_key_id, src_ip_enc, user_agent_enc,
              subject_person_id, details_dek_id, details)
  ON audit.events TO fn_sis_courses;
CREATE POLICY events_insert_sis_courses ON audit.events FOR INSERT TO fn_sis_courses
  WITH CHECK (tenant_id = app.hq_tenant_id() AND category = 'academic' AND action IN (
    'sis.course_enrollment.added', 'sis.course_enrollment.dropped',
    'sis.course_enrollment.withdrawn', 'sis.course_enrollment.deferred',
    'sis.waitlist_entry.joined', 'sis.waitlist_entry.offered', 'sis.waitlist_entry.withdrawn',
    'sis.waitlist_entry.expired', 'sis.enrollment_override.approved', 'sis.hold.placed',
    'sis.hold.released', 'sis.external_credit.recorded'));

-- The replaceable earned-grade source stays the migrator's; only the
-- definers' owner runs it.
REVOKE ALL ON FUNCTION sis.earned_course_grades(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION sis.earned_course_grades(uuid) TO fn_sis_courses;

-- Privileges first: the ACL moves with the ownership.
REVOKE ALL ON FUNCTION sis.require_registrar() FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.refuse_own_record(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.course_session_date(uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.course_history(uuid, text, uuid, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.course_audit(text, text, text, uuid, uuid, uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.offering_seats_taken(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.course_of_version(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.course_in_program(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.unmet_requisite_groups(uuid, uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.offer_waitlist_seats(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.settle_course_waitlist(uuid, uuid, uuid, uuid, uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.approve_enrollment_override(uuid, uuid, text, text, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.add_course_enrollment(uuid, uuid, uuid, uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.end_course_enrollment(uuid, text, text, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.defer_course_enrollment(uuid, uuid, uuid, text, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.join_course_waitlist(uuid, uuid, uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.withdraw_waitlist_entry(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.expire_waitlist_offers(integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.place_hold(uuid, text, text, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.release_hold(uuid, text, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.student_registration(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.continuing_study_facts(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.current_enrollment_count(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION sis.approve_enrollment_override(uuid, uuid, text, text, uuid) TO app_api;
GRANT EXECUTE ON FUNCTION sis.add_course_enrollment(uuid, uuid, uuid, uuid, uuid) TO app_api;
GRANT EXECUTE ON FUNCTION sis.end_course_enrollment(uuid, text, text, uuid) TO app_api;
GRANT EXECUTE ON FUNCTION sis.defer_course_enrollment(uuid, uuid, uuid, text, uuid) TO app_api;
GRANT EXECUTE ON FUNCTION sis.join_course_waitlist(uuid, uuid, uuid, uuid) TO app_api;
GRANT EXECUTE ON FUNCTION sis.withdraw_waitlist_entry(uuid, uuid) TO app_api;
GRANT EXECUTE ON FUNCTION sis.expire_waitlist_offers(integer) TO app_worker;
GRANT EXECUTE ON FUNCTION sis.place_hold(uuid, text, text, uuid) TO app_api;
GRANT EXECUTE ON FUNCTION sis.release_hold(uuid, text, uuid) TO app_api;
GRANT EXECUTE ON FUNCTION sis.student_registration(uuid) TO app_api;
GRANT EXECUTE ON FUNCTION sis.continuing_study_facts(uuid) TO app_api;
GRANT EXECUTE ON FUNCTION sis.current_enrollment_count(uuid) TO app_worker;

-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA sis TO fn_sis_courses;
ALTER FUNCTION sis.require_registrar() OWNER TO fn_sis_courses;
ALTER FUNCTION sis.refuse_own_record(uuid) OWNER TO fn_sis_courses;
ALTER FUNCTION sis.course_session_date(uuid, text) OWNER TO fn_sis_courses;
ALTER FUNCTION sis.course_history(uuid, text, uuid, text, text, text) OWNER TO fn_sis_courses;
ALTER FUNCTION sis.course_audit(text, text, text, uuid, uuid, uuid, uuid) OWNER TO fn_sis_courses;
ALTER FUNCTION sis.offering_seats_taken(uuid, uuid) OWNER TO fn_sis_courses;
ALTER FUNCTION sis.course_of_version(uuid) OWNER TO fn_sis_courses;
ALTER FUNCTION sis.course_in_program(uuid, uuid) OWNER TO fn_sis_courses;
ALTER FUNCTION sis.unmet_requisite_groups(uuid, uuid, uuid) OWNER TO fn_sis_courses;
ALTER FUNCTION sis.offer_waitlist_seats(uuid, uuid) OWNER TO fn_sis_courses;
ALTER FUNCTION sis.settle_course_waitlist(uuid, uuid, uuid, uuid, uuid, uuid) OWNER TO fn_sis_courses;
ALTER FUNCTION sis.approve_enrollment_override(uuid, uuid, text, text, uuid) OWNER TO fn_sis_courses;
ALTER FUNCTION sis.add_course_enrollment(uuid, uuid, uuid, uuid, uuid) OWNER TO fn_sis_courses;
ALTER FUNCTION sis.end_course_enrollment(uuid, text, text, uuid) OWNER TO fn_sis_courses;
ALTER FUNCTION sis.defer_course_enrollment(uuid, uuid, uuid, text, uuid) OWNER TO fn_sis_courses;
ALTER FUNCTION sis.join_course_waitlist(uuid, uuid, uuid, uuid) OWNER TO fn_sis_courses;
ALTER FUNCTION sis.withdraw_waitlist_entry(uuid, uuid) OWNER TO fn_sis_courses;
ALTER FUNCTION sis.expire_waitlist_offers(integer) OWNER TO fn_sis_courses;
ALTER FUNCTION sis.place_hold(uuid, text, text, uuid) OWNER TO fn_sis_courses;
ALTER FUNCTION sis.release_hold(uuid, text, uuid) OWNER TO fn_sis_courses;
ALTER FUNCTION sis.student_registration(uuid) OWNER TO fn_sis_courses;
ALTER FUNCTION sis.continuing_study_facts(uuid) OWNER TO fn_sis_courses;
ALTER FUNCTION sis.current_enrollment_count(uuid) OWNER TO fn_sis_courses;
REVOKE CREATE ON SCHEMA sis FROM fn_sis_courses;
