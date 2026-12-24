-- The student record: academic history and accommodations (Milestone 1 task
-- 67; SRS CMS-SIS-01 "maintain student profile, program, cohort, academic
-- history, accommodations and emergency contact with scoped access", NFR-06;
-- data model 2.7, 2.16; database design D3, D4, D9, D12, D15; owner decision
-- 2026-12-21, Decisions 46; decision log 2026-12-24, task 67).
--
-- sis.academic_history(p_student_id) (owner fn_sis_record; app_api) answers
-- the read-only academic history as one document, to the student themself
-- or the HQ registrar (`sis.record.manage`, checked again here): every
-- program enrollment with its program version, cohort and the admission
-- evidence of its accepted application (admissions.admission_evidence(): the
-- number, the submission, the encrypted answers for the API to show the
-- highest qualification only, and the documents' kinds), every course
-- enrollment and every approved transfer credit. No grades, GPA or standing
-- (CMS-SIS-04/05 come with the grade ledger in Phase 3). A registrar's read
-- writes `sis.academic_history.read` on HQ's stream. It has no franchise
-- branch: franchise staff hold no code that reads a student record in the
-- pilot. The owner's own policies below read every row (USING true), so the
-- per-enrollment table policies of tasks 28 and 29 do not guard this
-- function: a franchise read (task 67b) must check a current student link of
-- the caller's tenant inside the definer itself.
--
-- sis.record_accommodation(...) (owner fn_sis_accommodations; app_api) turns
-- an accessibility case of task 55, closed as agreed, into accommodations on
-- the requester's student record: only the HQ support specialist who holds
-- the case (`services.sensitive_case.handle`, checked again here, then
-- services.agreed_accessibility_case()), never for their own record, with an
-- active type from ref.accommodation_types; the optional details arrive
-- already encrypted under a data key the API made for the row (D15).
--
-- sis.student_accommodations(p_student_id) (owner fn_sis_accommodations;
-- app_api) answers the accommodations to the student themself or the HQ
-- registrar (`sis.accommodation.read`, the only holder, Decisions 46) and
-- audits every read, the student's own too (D15 "every read ... writes an
-- audit event"). Audit events hold codes and ids only: never a type, an
-- extra time or a detail.
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO, AUDIT_SCHEMA -- reason: the definers insert their own audit events (codes and ids only, D12), with the audit writer column grants and one insert policy per owner limited to its own actions on HQ's stream; definers owned by the NOLOGIN fn_sis_record and fn_sis_accommodations (D3), executable only as FUNCTION_GRANTS lists; their exact reads of sis, curriculum and the sensitive table

-- ---------------------------------------------------------------------------
-- The academic history (owner fn_sis_record)
-- ---------------------------------------------------------------------------

CREATE FUNCTION sis.academic_history(p_student_id uuid, p_correlation_id uuid) RETURNS jsonb
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
  v_self boolean;
  v_document jsonb;
BEGIN
  v_self := p_student_id IS NOT NULL AND v_me IS NOT NULL AND v_me = p_student_id;
  -- IS NOT TRUE: a NULL answer fails closed.
  IF NOT v_self AND core.caller_holds_record_permission('sis.record.manage') IS NOT TRUE THEN
    RAISE EXCEPTION 'sis.permission_denied: the student or the HQ registrar reads the history'
      USING ERRCODE = '42501';
  END IF;
  SELECT pg_catalog.jsonb_build_object(
    'studentId', s.student_id,
    'studentNumber', s.student_number,
    'programs', COALESCE((
      SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
               'programEnrollmentId', e.id, 'status', e.status,
               'startedOn', e.started_on, 'completedOn', e.completed_on,
               'programVersionId', e.program_version_id, 'programCode', p.code,
               'programName', p.name, 'versionNo', v.version_no,
               'intakeId', e.intake_id, 'sessionName', ses.name,
               'admission', (SELECT pg_catalog.jsonb_build_object(
                                      'applicationNumber', x.application_number,
                                      'submittedAt', x.submitted_at,
                                      'answersDekId', x.answers_dek_id,
                                      'answersEnc', pg_catalog.encode(x.form_answers_enc, 'base64'),
                                      'documents', x.documents)
                               FROM admissions.admission_evidence(e.application_id) x))
             ORDER BY e.created_at, e.id)
        FROM sis.program_enrollments e
        JOIN curriculum.program_versions v ON v.id = e.program_version_id
        JOIN curriculum.programs p ON p.id = v.program_id
        JOIN sis.intakes i ON i.id = e.intake_id
        JOIN sis.academic_sessions ses ON ses.id = i.session_id
       WHERE e.student_id = s.student_id), '[]'::jsonb),
    'courses', COALESCE((
      SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
               'courseEnrollmentId', c.id, 'programEnrollmentId', c.program_enrollment_id,
               'courseCode', cc.code, 'courseTitle', cc.title, 'sessionName', cs.name,
               'attemptNo', c.attempt_no, 'repeatCode', c.repeat_code, 'status', c.status,
               'enrolledAt', c.enrolled_at, 'endedAt', c.ended_at)
             ORDER BY c.enrolled_at, c.id)
        FROM sis.course_enrollments c
        JOIN curriculum.courses cc ON cc.id = c.course_id
        JOIN sis.academic_sessions cs ON cs.id = c.session_id
       WHERE c.student_id = s.student_id), '[]'::jsonb),
    'externalCredits', COALESCE((
      SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
               'id', x.id, 'programEnrollmentId', x.program_enrollment_id,
               'sourceInstitution', x.source_institution,
               'sourceCourseCode', x.source_course_code,
               'sourceCourseTitle', x.source_course_title, 'creditsX100', x.credits_x100,
               'creditType', x.credit_type, 'equivalentCourseCode', ec.code,
               'creditBasis', x.credit_basis, 'approvedAt', x.approved_at)
             ORDER BY x.approved_at, x.id)
        FROM sis.external_credits x
        JOIN curriculum.courses ec ON ec.id = x.equivalent_course_id
       WHERE x.student_id = s.student_id), '[]'::jsonb))
    INTO v_document
    FROM sis.students s WHERE s.student_id = p_student_id;
  -- A staff read of a student's record is audited (SEC-07); the student's
  -- own read is not (it is theirs).
  IF v_document IS NOT NULL AND NOT v_self THEN
    INSERT INTO audit.events (tenant_id, occurred_at, schema_version, category, action, outcome,
                              reason_code, actor_type, actor_id, target_type, target_id,
                              target_tenant_id, subject_person_id, correlation_id)
    VALUES (app.hq_tenant_id(), pg_catalog.now(), 1, 'academic', 'sis.academic_history.read',
            'success', 'registrar', 'person', v_me, 'sis.student', p_student_id,
            app.hq_tenant_id(), p_student_id, p_correlation_id);
  END IF;
  RETURN v_document;
END
$fn$;
COMMENT ON FUNCTION sis.academic_history(uuid, uuid) IS
  'A student''s read-only academic history, for the student or the HQ registrar; staff reads audited (CMS-SIS-01; task 67).';

-- ---------------------------------------------------------------------------
-- Accommodations (owner fn_sis_accommodations)
-- ---------------------------------------------------------------------------

CREATE FUNCTION sis.record_accommodation(p_ticket_id uuid, p_accommodation_type text,
                                         p_dek_id uuid, p_details_enc bytea,
                                         p_valid_to timestamptz, p_correlation_id uuid)
  RETURNS uuid
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
  v_case record;
  v_type record;
  v_id uuid;
BEGIN
  IF core.caller_holds_record_permission('services.sensitive_case.handle') IS NOT TRUE THEN
    RAISE EXCEPTION 'sis.permission_denied: the HQ support specialist records an accommodation'
      USING ERRCODE = '42501';
  END IF;
  -- The specialist's own agreed case (task 55's checks, in services).
  SELECT c.requester_person_id, c.ticket_tenant_id INTO v_case
    FROM services.agreed_accessibility_case(p_ticket_id) c;
  IF NOT FOUND OR v_case.requester_person_id IS NULL THEN
    RAISE EXCEPTION 'services.accommodation_not_agreed: the case is not an agreed accessibility request'
      USING ERRCODE = 'check_violation';
  END IF;
  PERFORM 1 FROM sis.students s WHERE s.student_id = v_case.requester_person_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'sis.requester_not_student: the person who asked has no student record'
      USING ERRCODE = 'check_violation';
  END IF;
  IF v_case.requester_person_id IS NOT DISTINCT FROM v_me THEN
    RAISE EXCEPTION 'sis.self_approval: a specialist never records their own accommodation'
      USING ERRCODE = '42501';
  END IF;
  SELECT t.extra_time_bp INTO v_type
    FROM ref.accommodation_types t
   WHERE t.code = p_accommodation_type AND t.status = 'active';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'sis.accommodation_type_unknown: no active accommodation type with this code'
      USING ERRCODE = 'check_violation';
  END IF;
  IF p_dek_id IS NULL OR (p_valid_to IS NOT NULL AND p_valid_to <= pg_catalog.now()) THEN
    RAISE EXCEPTION 'sis.request_invalid: a data key and a future end are needed'
      USING ERRCODE = '22023';
  END IF;
  INSERT INTO sensitive.accommodations (student_id, accommodation_type, extra_time_bp, dek_id,
                                        details_enc, source_ticket_id, source_ticket_tenant_id,
                                        approved_by, valid_to)
  VALUES (v_case.requester_person_id, p_accommodation_type, v_type.extra_time_bp, p_dek_id,
          p_details_enc, p_ticket_id, v_case.ticket_tenant_id, v_me, p_valid_to)
  RETURNING id INTO v_id;
  -- Codes and ids only: never the type or the details (D12, D15), and no
  -- student in a clear column: the event would tell every audit reader that
  -- the person has an accommodation (security review; as task 55's helpdesk
  -- audit). The accommodation id resolves only through the audited definer.
  INSERT INTO audit.events (tenant_id, occurred_at, schema_version, category, action, outcome,
                            reason_code, severity, actor_type, actor_id, target_type, target_id,
                            target_tenant_id, correlation_id)
  VALUES (app.hq_tenant_id(), pg_catalog.now(), 1, 'academic', 'sis.accommodation.recorded',
          'success', 'agreed_case', 'medium', 'person', v_me, 'sis.accommodation', v_id,
          app.hq_tenant_id(), p_correlation_id);
  RETURN v_id;
END
$fn$;
COMMENT ON FUNCTION sis.record_accommodation(uuid, text, uuid, bytea, timestamp with time zone, uuid) IS
  'The HQ support specialist records an accommodation from an agreed accessibility case they hold (CMS-SIS-01, NFR-06; task 67).';

CREATE FUNCTION sis.student_accommodations(p_student_id uuid, p_correlation_id uuid)
  RETURNS TABLE (id uuid, accommodation_type text, label text, extra_time_bp integer,
                 dek_id uuid, details_enc bytea, valid_from timestamptz, valid_to timestamptz)
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
#variable_conflict use_column
DECLARE
  v_me uuid := app.person_id();
  v_self boolean;
BEGIN
  v_self := p_student_id IS NOT NULL AND v_me IS NOT NULL AND v_me = p_student_id;
  IF NOT v_self AND core.caller_holds_record_permission('sis.accommodation.read') IS NOT TRUE THEN
    RAISE EXCEPTION 'sis.permission_denied: the student or the HQ registrar reads accommodations'
      USING ERRCODE = '42501';
  END IF;
  PERFORM 1 FROM sis.students s WHERE s.student_id = p_student_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'sis.student_not_found: no such student' USING ERRCODE = 'P0002';
  END IF;
  -- Every read of special-category data is audited, the student's own too
  -- (D15); codes and ids only. The event is written whether or not any row
  -- exists, so it says that someone looked, never that the student has an
  -- accommodation; the student is the target only (no subject column).
  INSERT INTO audit.events (tenant_id, occurred_at, schema_version, category, action, outcome,
                            reason_code, severity, actor_type, actor_id, target_type, target_id,
                            target_tenant_id, correlation_id)
  VALUES (app.hq_tenant_id(), pg_catalog.now(), 1, 'academic', 'sis.accommodation.read',
          'success', CASE WHEN v_self THEN 'self' ELSE 'registrar' END, 'medium', 'person', v_me,
          'sis.student', p_student_id, app.hq_tenant_id(), p_correlation_id);
  RETURN QUERY
    SELECT a.id, a.accommodation_type, t.label, a.extra_time_bp, a.dek_id, a.details_enc,
           a.valid_from, a.valid_to
      FROM sensitive.accommodations a
      LEFT JOIN ref.accommodation_types t ON t.code = a.accommodation_type
     WHERE a.student_id = p_student_id
     ORDER BY a.valid_from, a.id;
END
$fn$;
COMMENT ON FUNCTION sis.student_accommodations(uuid, uuid) IS
  'A student''s accommodations, for the student or the HQ registrar only; every read audited (D15, Decisions 46; task 67).';

-- ---------------------------------------------------------------------------
-- Grants, policies and hand-overs
-- ---------------------------------------------------------------------------

GRANT USAGE ON SCHEMA app TO fn_sis_record, fn_sis_accommodations;
GRANT EXECUTE ON FUNCTION app.person_id(), app.hq_tenant_id(), app.uuidv7()
  TO fn_sis_record, fn_sis_accommodations;
GRANT USAGE ON SCHEMA sis TO fn_sis_record, fn_sis_accommodations;
GRANT SELECT ON sis.students, sis.program_enrollments, sis.course_enrollments, sis.external_credits,
  sis.intakes, sis.academic_sessions TO fn_sis_record;
GRANT SELECT ON sis.students TO fn_sis_accommodations;
GRANT USAGE ON SCHEMA curriculum TO fn_sis_record;
GRANT SELECT ON curriculum.programs, curriculum.program_versions, curriculum.courses
  TO fn_sis_record;
CREATE POLICY record_select ON sis.students FOR SELECT TO fn_sis_record USING (true);
CREATE POLICY record_select ON sis.program_enrollments FOR SELECT TO fn_sis_record USING (true);
CREATE POLICY record_select ON sis.course_enrollments FOR SELECT TO fn_sis_record USING (true);
CREATE POLICY record_select ON sis.external_credits FOR SELECT TO fn_sis_record USING (true);
CREATE POLICY accommodations_select ON sis.students FOR SELECT TO fn_sis_accommodations
  USING (true);

-- Their audit events: the writer columns, and each owner only its own
-- actions on HQ's stream (D12).
GRANT USAGE ON SCHEMA audit TO fn_sis_record, fn_sis_accommodations;
GRANT INSERT (tenant_id, occurred_at, schema_version, category, action, outcome, reason_code,
              severity, actor_type, actor_id, actor_session_id, auth_method, mfa_level,
              role_grant_id, on_behalf_of_actor_id, agent_config_version_id, agent_run_id,
              target_type, target_id, target_tenant_id, acting_scope_tenant_id, request_id,
              correlation_id, route, context_key_id, src_ip_enc, user_agent_enc,
              subject_person_id, details_dek_id, details)
  ON audit.events TO fn_sis_record, fn_sis_accommodations;
CREATE POLICY events_insert_sis_record ON audit.events FOR INSERT TO fn_sis_record
  WITH CHECK (tenant_id = app.hq_tenant_id() AND category = 'academic'
              AND action = 'sis.academic_history.read');
CREATE POLICY events_insert_sis_accommodations ON audit.events FOR INSERT
  TO fn_sis_accommodations
  WITH CHECK (tenant_id = app.hq_tenant_id() AND category = 'academic'
              AND action IN ('sis.accommodation.recorded', 'sis.accommodation.read'));

-- Privileges first: the ACL moves with the ownership.
REVOKE ALL ON FUNCTION sis.academic_history(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.record_accommodation(uuid, text, uuid, bytea, timestamp with time zone, uuid)
  FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.student_accommodations(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION sis.academic_history(uuid, uuid) TO app_api;
GRANT EXECUTE ON FUNCTION sis.record_accommodation(uuid, text, uuid, bytea, timestamp with time zone, uuid)
  TO app_api;
GRANT EXECUTE ON FUNCTION sis.student_accommodations(uuid, uuid) TO app_api;

-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA sis TO fn_sis_record, fn_sis_accommodations;
ALTER FUNCTION sis.academic_history(uuid, uuid) OWNER TO fn_sis_record;
ALTER FUNCTION sis.record_accommodation(uuid, text, uuid, bytea, timestamp with time zone, uuid)
  OWNER TO fn_sis_accommodations;
ALTER FUNCTION sis.student_accommodations(uuid, uuid) OWNER TO fn_sis_accommodations;
REVOKE CREATE ON SCHEMA sis FROM fn_sis_record, fn_sis_accommodations;
