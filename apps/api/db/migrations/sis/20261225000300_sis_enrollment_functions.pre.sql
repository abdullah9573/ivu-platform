-- Creating the student record and the program enrollment (Milestone 1 task
-- 28; SRS CMS-ADM-05, CMS-SIS-01, CMS-SIS-02, HEF-01, OPS-02; data model
-- 2.7, 2.19.3; database design D3 "SECURITY DEFINER rules", D4, D8, D9;
-- decision log 2026-12-25).
--
-- sis.enroll_accepted_application(p_application_id, p_program_authorization_id,
-- p_correlation_id)
-- (owner fn_sis_enrollment; app_api and app_worker) is the one step that
-- turns an accepted application into a student. Nothing comes from the
-- caller but the application, the request's correlation id (recorded on
-- the audit events only) and the authorization the enrollment gate
-- (task 16, activity `enrol`) just allowed, which it checks against the
-- application's program, market and the current time. It reads the
-- admissions facts under the application's offers lock (advisory key 33,
-- admissions.enrollment_facts()) and the person's record under advisory key
-- 37 (keyed class 73868537, hashtext(person id)), and then, in one
-- transaction:
--   1. an existing enrollment of the application is answered again
--      (CMS-ADM-05: a retried acceptance creates no second student or
--      enrollment; the UNIQUE (application_id) is the backstop);
--   2. an application not ready (not accepted, a condition not met, a
--      check not passed, a duplicate-person review open) is answered with
--      its waiting code and nothing is written; a ready one called without
--      an authorization (the API's probe) answers `gate_required`;
--   3. the human's student record is created once, with a server-made
--      student number: the applicant's own, or, when HQ linked the
--      applicant to persons it found to be the same human (task 25), the
--      oldest record among them (owner decision 2026-12-24), audited as
--      `sis.student.linked_person_enrolled`;
--   4. the program enrollment keeps the application's program version and
--      intake for life and the handling tenant as enrolled_via_tenant_id;
--   5. the status history gets `active` (reason `offer_accepted`, the same
--      for an enrollment that joined a survivor's record: that fact is
--      HQ's, in its audit event only);
--   6. the delivering link to the recruiting tenant opens through
--      sis.open_enrollment_link() (owner fn_sis_links, the only writer of
--      links; executable only by fn_sis_enrollment).
-- Each definer writes its audit event in the same transaction (02 D4
-- protected write paths): `sis.student.enrolled` on HQ's stream and
-- `sis.student_link.opened` on the linked tenant's; the API then brings the
-- person links in line (core.link_student(), 20261225000400).
--
-- sis.pending_enrollments(p_after, p_limit, p_accepted_since) (owner
-- fn_sis_enrollment; app_worker) gives the worker's repair sweep one page of
-- applications accepted since a time, with a flag for those still without
-- an enrollment whose intake has not ended.
--
-- sis.refuse_enrolled_offer_withdrawal() (owner fn_sis_enrollment) is a
-- trigger on admissions.offers: once the accepted offer has become a
-- student record, withdrawing it is refused (task 27's TODO(M1-28) in
-- admissions.withdraw_offer(), which belongs to fn_admissions_offers and
-- cannot be replaced). The definer and the withdrawal take the same key 33
-- lock, so they never interleave.
--
-- The general sis.open_student_link() / close_student_link() of data model
-- 2.19.3 (transfer and teach-out sources) come with sis.transfers (task 30):
-- a definer owned by an fn_* role can never be replaced, so it is created
-- once its sources exist (decision log 2026-12-25).
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO, AUDIT_SCHEMA -- reason: the two definers insert their own audit events (codes and ids only, D12), with the audit writer column grants and one insert policy per owner limited to its own action and stream; definers owned by the NOLOGIN fn_sis_enrollment and fn_sis_links (D3), executable only as FUNCTION_GRANTS lists; their context-function grants and the exact source read of program authorizations (kind R)

-- ---------------------------------------------------------------------------
-- The delivering link of a new enrollment (owner fn_sis_links)
-- ---------------------------------------------------------------------------

CREATE FUNCTION sis.open_enrollment_link(p_program_enrollment_id uuid, p_correlation_id uuid)
  RETURNS uuid
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_enrollment record;
  v_link uuid;
BEGIN
  SELECT e.student_id, e.enrolled_via_tenant_id, e.status INTO v_enrollment
    FROM sis.program_enrollments e
   WHERE e.id = p_program_enrollment_id;
  IF NOT FOUND OR v_enrollment.status <> 'active' THEN
    RAISE EXCEPTION 'sis.link_source_invalid: no active enrollment for this link'
      USING ERRCODE = '42501';
  END IF;
  -- The link of this enrollment, or an open delivering link of the same
  -- student to the same tenant (a second program there): either already
  -- gives the access.
  SELECT l.id INTO v_link
    FROM sis.student_tenant_links l
   WHERE l.student_id = v_enrollment.student_id
     AND l.tenant_id = v_enrollment.enrolled_via_tenant_id
     AND l.reason = 'delivering'
     AND ((l.source_type = 'program_enrollment' AND l.source_id = p_program_enrollment_id)
          OR l.valid_to IS NULL)
   ORDER BY l.valid_from DESC
   LIMIT 1;
  IF FOUND THEN
    RETURN v_link;
  END IF;
  INSERT INTO sis.student_tenant_links (student_id, tenant_id, valid_from, reason, source_type,
                                        source_id, created_by)
  VALUES (v_enrollment.student_id, v_enrollment.enrolled_via_tenant_id,
          pg_catalog.clock_timestamp(), 'delivering', 'program_enrollment',
          p_program_enrollment_id, app.person_id())
  RETURNING id INTO v_link;
  -- The scope-defining write audits itself (02 D4), on the linked tenant's
  -- stream: codes and ids only (D12).
  INSERT INTO audit.events (tenant_id, occurred_at, schema_version, category, action, outcome,
                            reason_code, actor_type, actor_id, target_type, target_id,
                            target_tenant_id, subject_person_id, correlation_id)
  VALUES (v_enrollment.enrolled_via_tenant_id, pg_catalog.now(), 1, 'authorization',
          'sis.student_link.opened', 'success', 'delivering',
          CASE WHEN app.person_id() IS NULL THEN 'system' ELSE 'person' END, app.person_id(),
          'sis.student', v_enrollment.student_id, v_enrollment.enrolled_via_tenant_id,
          v_enrollment.student_id, p_correlation_id);
  RETURN v_link;
END
$fn$;
COMMENT ON FUNCTION sis.open_enrollment_link(uuid, uuid) IS
  'Opens the delivering link of an active program enrollment to its recruiting tenant, once (D4; task 28); for fn_sis_enrollment only.';

-- ---------------------------------------------------------------------------
-- The student record and the program enrollment (owner fn_sis_enrollment)
-- ---------------------------------------------------------------------------

CREATE FUNCTION sis.enroll_accepted_application(p_application_id uuid,
                                                p_program_authorization_id uuid,
                                                p_correlation_id uuid)
  RETURNS TABLE (enrollment_outcome text, enrolled_student_id uuid, enrollment_id uuid,
                 enrollment_created boolean, student_created boolean)
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_facts record;
  v_existing record;
  v_starts_on date;
  v_intake_version uuid;
  v_new_student boolean := false;
  v_seq bigint;
  v_enrollment uuid;
  v_me uuid := app.person_id();
  v_persons uuid[];
  v_person uuid;
  v_student uuid;
BEGIN
  IF p_application_id IS NULL THEN
    RAISE EXCEPTION 'sis.application_not_found: no application' USING ERRCODE = 'P0002';
  END IF;
  SELECT f.* INTO v_facts FROM admissions.enrollment_facts(p_application_id) f;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'sis.application_not_found: no submitted application' USING ERRCODE = 'P0002';
  END IF;
  -- 1. Idempotent: the application's enrollment, however often asked.
  SELECT e.id, e.student_id INTO v_existing
    FROM sis.program_enrollments e
   WHERE e.application_id = p_application_id;
  IF FOUND THEN
    RETURN QUERY SELECT 'enrolled'::text, v_existing.student_id, v_existing.id, false, false;
    RETURN;
  END IF;
  -- 2. Not ready: nothing is written. A duplicate-person review is HQ's
  -- knowledge (task 25: the franchise and the applicant never learn a match
  -- exists): only the worker or an all-tenant HQ caller sees its code.
  IF v_facts.waiting_code IS NOT NULL THEN
    RETURN QUERY SELECT CASE WHEN v_facts.waiting_code = 'duplicate_person_review'
                              AND NOT ((v_me IS NULL AND SESSION_USER = 'app_worker')
                                       OR app.scope_all())
                             THEN 'checks_not_passed' ELSE v_facts.waiting_code END,
                        NULL::uuid, NULL::uuid, false, false;
    RETURN;
  END IF;
  -- A ready application without an authorization is a probe: the API runs
  -- the gate next and calls again with its authorization.
  IF p_program_authorization_id IS NULL THEN
    RETURN QUERY SELECT 'gate_required'::text, NULL::uuid, NULL::uuid, false, false;
    RETURN;
  END IF;
  -- One record per human: the applicant and the persons HQ linked to them
  -- (task 25), each under advisory key 37 in sorted order, so two
  -- applications of one human never race their student record.
  SELECT pg_catalog.array_agg(DISTINCT p ORDER BY p) INTO v_persons
    FROM pg_catalog.unnest(v_facts.person_id || v_facts.linked_person_ids) p;
  FOREACH v_person IN ARRAY v_persons LOOP
    PERFORM pg_catalog.pg_advisory_xact_lock(73868537, pg_catalog.hashtext(v_person::text));
  END LOOP;
  -- Every person of the human must still be active (an erased or deceased
  -- person's record takes no new enrollment): otherwise HQ settles it, and
  -- the caller hears only what a duplicate review answers.
  IF pg_catalog.cardinality(v_persons) > 1 AND EXISTS (
       SELECT 1 FROM pg_catalog.unnest(v_persons) p
        WHERE NOT EXISTS (SELECT 1 FROM core.persons c
                           WHERE c.id = p AND c.status = 'active')) THEN
    RETURN QUERY SELECT CASE WHEN (v_me IS NULL AND SESSION_USER = 'app_worker')
                                  OR app.scope_all()
                             THEN 'duplicate_person_review' ELSE 'checks_not_passed' END,
                        NULL::uuid, NULL::uuid, false, false;
    RETURN;
  END IF;
  -- The gate's authorization covers this program, market and moment
  -- (HEF-01); only a code bug reaches this refusal: the API runs the gate.
  PERFORM 1 FROM compliance.program_authorizations a
   WHERE a.id = p_program_authorization_id
     AND a.program_version_id = v_facts.program_version_id
     AND a.country_code = v_facts.country_code
     AND a.delivery_mode = v_facts.delivery_mode
     AND a.valid_from <= pg_catalog.now()
     AND (a.valid_to IS NULL OR a.valid_to > pg_catalog.now());
  IF NOT FOUND THEN
    RAISE EXCEPTION 'sis.gate_required: an enrollment keeps the gate''s authorization'
      USING ERRCODE = 'check_violation';
  END IF;
  -- The cohort: the application's intake, of the same program version.
  SELECT s.starts_on, i.program_version_id INTO v_starts_on, v_intake_version
    FROM sis.intakes i
    JOIN sis.academic_sessions s ON s.id = i.session_id
   WHERE i.id = v_facts.intake_id;
  IF NOT FOUND OR v_intake_version IS DISTINCT FROM v_facts.program_version_id THEN
    RAISE EXCEPTION 'sis.intake_mismatch: the intake is not of the application''s program version'
      USING ERRCODE = 'check_violation';
  END IF;
  -- 3. The student record, once per human: the surviving person is the one
  -- of the linked persons whose record is oldest (owner decision 2026-12-24,
  -- task 25's consolidation); with none, the applicant's own.
  SELECT s.student_id INTO v_student
    FROM sis.students s
   WHERE s.student_id = ANY (v_persons)
   ORDER BY s.first_enrolled_at, s.student_id
   LIMIT 1;
  IF NOT FOUND THEN
    v_student := v_facts.person_id;
    v_seq := pg_catalog.nextval('sis.student_number_seq');
    INSERT INTO sis.students (student_id, student_number)
    VALUES (v_student,
            'S' || pg_catalog.to_char(pg_catalog.clock_timestamp() AT TIME ZONE 'UTC', 'YYYY')
                || '-' || pg_catalog.lpad(v_seq::text,
                                          GREATEST(7, pg_catalog.length(v_seq::text)), '0'));
    v_new_student := true;
  END IF;
  -- 4. The program enrollment: version, cohort and recruiting tenant for life.
  INSERT INTO sis.program_enrollments (student_id, program_version_id, intake_id,
                                       enrolled_via_tenant_id, application_id,
                                       program_authorization_id, started_on,
                                       applicant_person_id)
  VALUES (v_student, v_facts.program_version_id, v_facts.intake_id,
          v_facts.handling_tenant_id, p_application_id, p_program_authorization_id, v_starts_on,
          v_facts.person_id)
  RETURNING id INTO v_enrollment;
  -- 5. The timeline (D8), with the same neutral reason for every
  -- enrollment: the franchise reads it, and a franchise never learns that
  -- the person is known elsewhere (task 25); the linked-person fact is only
  -- in HQ's audit event below.
  INSERT INTO sis.status_history (student_id, entity_type, entity_id, from_status, to_status,
                                  reason_code, actor_type, actor_id)
  VALUES (v_student, 'sis.program_enrollment', v_enrollment, NULL, 'active', 'offer_accepted',
          CASE WHEN v_me IS NULL THEN 'system' ELSE 'person' END, v_me);
  -- 6. The delivering link (D4).
  PERFORM sis.open_enrollment_link(v_enrollment, p_correlation_id);
  -- 7. The audit event, in the same transaction (02 D4 protected write
  -- paths), on HQ's stream: the academic record is HQ's (FMS-09).
  INSERT INTO audit.events (tenant_id, occurred_at, schema_version, category, action, outcome,
                            reason_code, actor_type, actor_id, target_type, target_id,
                            target_tenant_id, subject_person_id, correlation_id)
  VALUES (app.hq_tenant_id(), pg_catalog.now(), 1, 'academic', 'sis.student.enrolled', 'success',
          CASE WHEN v_new_student THEN 'student_created' ELSE 'student_existing' END,
          CASE WHEN v_me IS NULL THEN 'system' ELSE 'person' END, v_me,
          'sis.program_enrollment', v_enrollment, v_facts.handling_tenant_id, v_student,
          p_correlation_id);
  -- An enrollment under the surviving person of an HQ link has its own
  -- record: who applied, and whose student record it joined (codes and ids
  -- only, D12).
  IF v_student <> v_facts.person_id THEN
    INSERT INTO audit.events (tenant_id, occurred_at, schema_version, category, action,
                              outcome, reason_code, actor_type, actor_id, target_type,
                              target_id, target_tenant_id, subject_person_id, correlation_id)
    VALUES (app.hq_tenant_id(), pg_catalog.now(), 1, 'academic',
            'sis.student.linked_person_enrolled', 'success', 'duplicate_person_linked',
            CASE WHEN v_me IS NULL THEN 'system' ELSE 'person' END, v_me, 'core.person',
            v_facts.person_id, v_facts.handling_tenant_id, v_student, p_correlation_id);
  END IF;
  RETURN QUERY SELECT 'enrolled'::text, v_student, v_enrollment, true, v_new_student;
END
$fn$;
COMMENT ON FUNCTION sis.enroll_accepted_application(uuid, uuid, uuid) IS
  'Turns an accepted, ready application into the student record, its program enrollment, history and delivering link, once (CMS-ADM-05; task 28).';

CREATE FUNCTION sis.pending_enrollments(p_after uuid, p_limit integer,
                                        p_accepted_since timestamptz)
  RETURNS TABLE (application_id uuid, handling_tenant_id uuid, program_version_id uuid,
                 country_code text, delivery_mode text, pending boolean)
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
  SELECT c.application_id, c.handling_tenant_id, c.program_version_id, c.country_code,
         c.delivery_mode,
         NOT EXISTS (SELECT 1 FROM sis.program_enrollments e
                      WHERE e.application_id = c.application_id)
         AND EXISTS (SELECT 1 FROM sis.intakes i
                       JOIN sis.academic_sessions s ON s.id = i.session_id
                      WHERE i.id = c.intake_id
                        AND s.ends_on >= (pg_catalog.now() AT TIME ZONE 'UTC')::date)
    FROM admissions.enrollment_candidates(p_after, p_limit, p_accepted_since) c
   ORDER BY c.application_id
$fn$;
COMMENT ON FUNCTION sis.pending_enrollments(uuid, integer, timestamp with time zone) IS
  'One page of accepted applications, flagged when still without an enrollment and their intake has not ended, for the worker''s repair sweep (task 28).';

-- Once the accepted offer has become a student record it is not withdrawn
-- (task 27's TODO(M1-28)); the student's record and learning stay
-- (FMS-08, REG-06). Withdrawal of an enrolled student comes with the
-- enrollment status changes, not through the offer.
CREATE FUNCTION sis.refuse_enrolled_offer_withdrawal() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF EXISTS (SELECT 1 FROM sis.program_enrollments e WHERE e.application_id = NEW.application_id)
  THEN
    RAISE EXCEPTION 'admissions.offer_enrolled: the accepted offer has become a student record'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION sis.refuse_enrolled_offer_withdrawal() IS
  'Refuses withdrawing an accepted offer that has become a student record (task 28).';
CREATE TRIGGER refuse_enrolled_withdrawal BEFORE UPDATE OF status ON admissions.offers
  FOR EACH ROW WHEN (OLD.status = 'accepted' AND NEW.status = 'withdrawn')
  EXECUTE FUNCTION sis.refuse_enrolled_offer_withdrawal();

-- A link HQ made between two persons cannot be reopened once an enrollment
-- joined the surviving record through it (security review of the owner
-- decision of 2026-12-24): the enrollment cannot be moved back, so the
-- person who applied would keep their program on another person's record.
-- The duplicate-person definers take key 29 of both persons, which the
-- enrollment holds too, so the two never interleave.
CREATE FUNCTION sis.refuse_reopening_joined_link() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF EXISTS (SELECT 1 FROM sis.program_enrollments e
              WHERE e.applicant_person_id <> e.student_id
                AND ((e.applicant_person_id = OLD.person_id AND e.student_id = OLD.other_person_id)
                     OR (e.applicant_person_id = OLD.other_person_id
                         AND e.student_id = OLD.person_id))) THEN
    RAISE EXCEPTION 'admissions.duplicate_person_enrolled: an enrollment joined the surviving record through this link'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION sis.refuse_reopening_joined_link() IS
  'Refuses reopening a duplicate-person link once an enrollment joined the surviving record through it (task 28).';
CREATE TRIGGER refuse_reopening_joined_link BEFORE UPDATE OF status
  ON admissions.duplicate_person_flags
  FOR EACH ROW WHEN (OLD.status = 'linked' AND NEW.status IS DISTINCT FROM 'linked')
  EXECUTE FUNCTION sis.refuse_reopening_joined_link();

-- ---------------------------------------------------------------------------
-- Grants and hand-overs
-- ---------------------------------------------------------------------------

GRANT USAGE ON SCHEMA app TO fn_sis_enrollment, fn_sis_links;
GRANT EXECUTE ON FUNCTION app.person_id(), app.tenant_ids(), app.hq_tenant_id(), app.uuidv7()
  TO fn_sis_enrollment, fn_sis_links;
GRANT EXECUTE ON FUNCTION app.scope_all() TO fn_sis_enrollment;
-- Whether the persons of a human are still active (ids and status only).
GRANT USAGE ON SCHEMA core TO fn_sis_enrollment;
GRANT SELECT (id, status) ON core.persons TO fn_sis_enrollment;
CREATE POLICY persons_sis_enrollment_select ON core.persons FOR SELECT TO fn_sis_enrollment
  USING (true);
-- Their audit events: the writer columns, and each owner only its own
-- action on its own stream (D12).
GRANT USAGE ON SCHEMA audit TO fn_sis_enrollment, fn_sis_links;
GRANT INSERT (tenant_id, occurred_at, schema_version, category, action, outcome, reason_code,
              severity, actor_type, actor_id, actor_session_id, auth_method, mfa_level,
              role_grant_id, on_behalf_of_actor_id, agent_config_version_id, agent_run_id,
              target_type, target_id, target_tenant_id, acting_scope_tenant_id, request_id,
              correlation_id, route, context_key_id, src_ip_enc, user_agent_enc,
              subject_person_id, details_dek_id, details)
  ON audit.events TO fn_sis_enrollment, fn_sis_links;
CREATE POLICY events_insert_sis_enrollment ON audit.events FOR INSERT TO fn_sis_enrollment
  WITH CHECK (tenant_id = app.hq_tenant_id() AND category = 'academic'
              AND action IN ('sis.student.enrolled', 'sis.student.linked_person_enrolled'));
CREATE POLICY events_insert_sis_links ON audit.events FOR INSERT TO fn_sis_links
  WITH CHECK (category = 'authorization' AND action = 'sis.student_link.opened'
              AND tenant_id = target_tenant_id);
-- The authorization check (kind R; app roles read it too).
GRANT USAGE ON SCHEMA compliance TO fn_sis_enrollment;
GRANT SELECT (id, program_version_id, country_code, delivery_mode, valid_from, valid_to)
  ON compliance.program_authorizations TO fn_sis_enrollment;

-- Privileges first: the ACL moves with the ownership.
REVOKE ALL ON FUNCTION sis.open_enrollment_link(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.enroll_accepted_application(uuid, uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.pending_enrollments(uuid, integer, timestamp with time zone) FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.refuse_enrolled_offer_withdrawal() FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.refuse_reopening_joined_link() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION sis.open_enrollment_link(uuid, uuid) TO fn_sis_enrollment;
GRANT EXECUTE ON FUNCTION sis.enroll_accepted_application(uuid, uuid, uuid) TO app_api, app_worker;
GRANT EXECUTE ON FUNCTION sis.pending_enrollments(uuid, integer, timestamp with time zone) TO app_worker;

-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA sis TO fn_sis_enrollment, fn_sis_links;
ALTER FUNCTION sis.open_enrollment_link(uuid, uuid) OWNER TO fn_sis_links;
ALTER FUNCTION sis.enroll_accepted_application(uuid, uuid, uuid) OWNER TO fn_sis_enrollment;
ALTER FUNCTION sis.pending_enrollments(uuid, integer, timestamp with time zone) OWNER TO fn_sis_enrollment;
ALTER FUNCTION sis.refuse_enrolled_offer_withdrawal() OWNER TO fn_sis_enrollment;
ALTER FUNCTION sis.refuse_reopening_joined_link() OWNER TO fn_sis_enrollment;
REVOKE CREATE ON SCHEMA sis FROM fn_sis_enrollment, fn_sis_links;
