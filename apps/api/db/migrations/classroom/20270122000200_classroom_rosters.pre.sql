-- The classroom module's first tables (Milestone 2 task 16; SRS §19; data
-- model 2.8; database design D2, D4, D9): projections of the campus record
-- that the classroom reads, so it never joins sis (D9):
--
-- - classroom.course_offerings (kind G): the offerings open for delivery,
--   from the offering opening (CoursePublished is task M2-24's release);
-- - classroom.section_rosters (kind C, the section wall of task 13): the
--   students in a section now, from `EnrollmentCreated` and the change
--   event; person ids only, never a name; the delivering franchise only
--   for the wall, never shown to app_api;
-- - classroom.projection_versions (kind G): the newest state version
--   applied per record, so a replayed or reordered event changes nothing.
--
-- The worker reads the state through the sis definers and writes it here
-- through two definers owned by the NOLOGIN fn_classroom_roster
-- (20270122000000), in a classroom transaction of its own. A roster row is
-- kept while the enrollment is active and has a section now; a drop,
-- withdrawal, deferral, completion or the end of the section membership
-- removes it in the same transaction that records the version (one step).
-- A student of an offering without sections is on no roster: classroom
-- delivery is by section (decision log 2026-12-25, task 16).
-- Access after completion is decided with the classroom content task
-- (decision log 2026-12-25, task 13 recommendation 4).
--
-- migration-safety: allow AUDIT_SCHEMA -- reason: nothing names the audit schema; the text gate reads the definers' UPDATE and DELETE of classroom tables as unqualified DML in a file whose functions set search_path, and every table is schema-qualified
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: exact grants of the RLS manifest entries (app roles read the projections, app_api the roster without its delivering tenant; only the NOLOGIN fn_classroom_roster writes them); definers owned by fn_classroom_roster (D3), executable only by app_worker as FUNCTION_GRANTS lists

CREATE SCHEMA classroom;
COMMENT ON SCHEMA classroom IS
  'Delivery: rosters, sessions, content progress and forums (data model 2.8); task M2-16 adds the roster projections.';

CREATE TABLE classroom.course_offerings (
  course_offering_id uuid PRIMARY KEY,
  -- Loose references (D9): curriculum.course_versions and sis.academic_sessions.
  course_version_id uuid NOT NULL,
  session_id uuid NOT NULL,
  delivery_mode text NOT NULL CONSTRAINT course_offerings_mode_known
    CHECK (delivery_mode IN ('ai_live', 'async', 'hybrid')),
  synced_at timestamptz NOT NULL DEFAULT pg_catalog.now()
);
COMMENT ON TABLE classroom.course_offerings IS
  'Course offerings open for delivery, projected from the offering opening (task M2-16).';
COMMENT ON COLUMN classroom.course_offerings.course_offering_id IS 'class=public';
COMMENT ON COLUMN classroom.course_offerings.course_version_id IS 'class=public';
COMMENT ON COLUMN classroom.course_offerings.session_id IS 'class=public';
COMMENT ON COLUMN classroom.course_offerings.delivery_mode IS 'class=public';
COMMENT ON COLUMN classroom.course_offerings.synced_at IS 'class=internal';
CREATE INDEX course_offerings_course_version_idx ON classroom.course_offerings (course_version_id);

CREATE TABLE classroom.section_rosters (
  -- One row per course enrollment: one section at a time (sis, D7).
  course_enrollment_id uuid PRIMARY KEY,
  section_id uuid NOT NULL,
  student_id uuid NOT NULL,
  course_offering_id uuid NOT NULL,
  -- The tenant that delivers the enrollment (history, never changes, D4):
  -- the franchise branch of the wall reads it; classmates never see it
  -- (no column grant to app_api).
  delivering_tenant_id uuid NOT NULL,
  synced_at timestamptz NOT NULL DEFAULT pg_catalog.now()
);
COMMENT ON TABLE classroom.section_rosters IS
  'The students in a section now, projected from the campus events (SRS §19; task M2-16).';
COMMENT ON COLUMN classroom.section_rosters.course_enrollment_id IS 'class=internal';
COMMENT ON COLUMN classroom.section_rosters.section_id IS 'class=internal';
COMMENT ON COLUMN classroom.section_rosters.student_id IS 'class=internal';
COMMENT ON COLUMN classroom.section_rosters.course_offering_id IS 'class=internal';
COMMENT ON COLUMN classroom.section_rosters.delivering_tenant_id IS 'class=internal';
COMMENT ON COLUMN classroom.section_rosters.synced_at IS 'class=internal';
CREATE INDEX section_rosters_section_idx ON classroom.section_rosters (section_id, student_id);
CREATE INDEX section_rosters_student_idx ON classroom.section_rosters (student_id, section_id);
CREATE INDEX section_rosters_delivering_idx
  ON classroom.section_rosters (delivering_tenant_id, student_id);

CREATE TABLE classroom.projection_versions (
  -- A course enrollment or a course offering.
  record_type text NOT NULL CONSTRAINT projection_versions_type_known
    CHECK (record_type IN ('course_enrollment', 'course_offering')),
  record_id uuid NOT NULL,
  version bigint NOT NULL CONSTRAINT projection_versions_version_positive CHECK (version > 0),
  applied_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (record_type, record_id)
);
COMMENT ON TABLE classroom.projection_versions IS
  'The newest state version applied per record, so replayed events change nothing (task M2-16).';
COMMENT ON COLUMN classroom.projection_versions.record_type IS 'class=internal';
COMMENT ON COLUMN classroom.projection_versions.record_id IS 'class=internal';
COMMENT ON COLUMN classroom.projection_versions.version IS 'class=internal';
COMMENT ON COLUMN classroom.projection_versions.applied_at IS 'class=internal';

-- The section wall (task 13 template, data model 2.19.7): the members and
-- staff of the section now; the student themself; or franchise staff of
-- the delivering tenant who may read the course enrollment itself under
-- the sis rules (app.scope_course_enrollments: a current link to the
-- student, never a franchise a transferred program enrollment left). So a
-- franchise linked to the student for another program, or one the program
-- left, never sees the row (cross-tenant review). Array form (02 D4).
ALTER TABLE classroom.section_rosters ENABLE ROW LEVEL SECURITY;
ALTER TABLE classroom.section_rosters FORCE ROW LEVEL SECURITY;
CREATE POLICY section_select ON classroom.section_rosters FOR SELECT TO app_api
  USING (   section_id = ANY ((SELECT array_agg(s.section_id) FROM app.scope_sections s)::uuid[])
         OR student_id = (SELECT app.person_id())
         OR (delivering_tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
             AND course_enrollment_id = ANY ((SELECT array_agg(e.course_enrollment_id)
                                                FROM app.scope_course_enrollments e)::uuid[])));
CREATE POLICY hq_select ON classroom.section_rosters FOR SELECT TO app_api_hq
  USING ((SELECT app.scope_all()));
CREATE POLICY roster_select ON classroom.section_rosters FOR SELECT TO fn_classroom_roster
  USING (true);
CREATE POLICY roster_insert ON classroom.section_rosters FOR INSERT TO fn_classroom_roster
  WITH CHECK (true);
CREATE POLICY roster_update ON classroom.section_rosters FOR UPDATE TO fn_classroom_roster
  USING (true) WITH CHECK (true);
CREATE POLICY roster_delete ON classroom.section_rosters FOR DELETE TO fn_classroom_roster
  USING (true);

GRANT USAGE ON SCHEMA classroom TO app_api, app_api_hq, app_worker, fn_classroom_roster;
GRANT SELECT ON classroom.course_offerings TO app_api, app_api_hq;
GRANT SELECT (course_enrollment_id, section_id, student_id, course_offering_id, synced_at)
  ON classroom.section_rosters TO app_api;
GRANT SELECT ON classroom.section_rosters TO app_api_hq;
GRANT SELECT, INSERT, UPDATE ON classroom.course_offerings TO fn_classroom_roster;
GRANT SELECT, INSERT, UPDATE, DELETE ON classroom.section_rosters TO fn_classroom_roster;
GRANT SELECT, INSERT, UPDATE ON classroom.projection_versions TO fn_classroom_roster;

-- Records a state version; true when it is newer than the one applied, so
-- the caller writes the state. The row lock serialises two jobs of one record.
CREATE FUNCTION classroom.claim_projection_version(p_record_type text, p_record_id uuid,
                                                   p_version bigint)
  RETURNS boolean
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_applied bigint;
BEGIN
  IF p_version IS NULL OR p_version < 1 THEN
    RAISE EXCEPTION 'classroom.projection_version_invalid: a state version is positive'
      USING ERRCODE = '22023';
  END IF;
  INSERT INTO classroom.projection_versions (record_type, record_id, version)
  VALUES (p_record_type, p_record_id, p_version)
  ON CONFLICT (record_type, record_id) DO NOTHING;
  IF FOUND THEN
    RETURN true;
  END IF;
  SELECT v.version INTO v_applied FROM classroom.projection_versions v
   WHERE v.record_type = p_record_type AND v.record_id = p_record_id
   FOR UPDATE;
  IF p_version <= v_applied THEN
    RETURN false;
  END IF;
  UPDATE classroom.projection_versions SET version = p_version, applied_at = pg_catalog.now()
   WHERE record_type = p_record_type AND record_id = p_record_id;
  RETURN true;
END
$fn$;
COMMENT ON FUNCTION classroom.claim_projection_version(text, uuid, bigint) IS
  'True when a state version is newer than the one applied, and records it (task M2-16).';

-- One course enrollment's roster state, as sis.course_enrollment_roster_state()
-- returned it. Returns 'applied', or 'unchanged' for a state not newer than
-- the applied one (a replay or a late, older event).
CREATE FUNCTION classroom.apply_roster_state(p_course_enrollment_id uuid, p_version bigint,
                                             p_student_id uuid, p_course_offering_id uuid,
                                             p_delivering_tenant_id uuid, p_status text,
                                             p_section_id uuid)
  RETURNS text
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF p_course_enrollment_id IS NULL OR p_student_id IS NULL OR p_course_offering_id IS NULL
     OR p_delivering_tenant_id IS NULL OR p_status IS NULL
     OR p_status NOT IN ('enrolled', 'dropped', 'withdrawn', 'deferred', 'completed') THEN
    RAISE EXCEPTION 'classroom.roster_state_invalid: the roster state is incomplete'
      USING ERRCODE = '22023';
  END IF;
  IF NOT classroom.claim_projection_version('course_enrollment', p_course_enrollment_id,
                                            p_version) THEN
    RETURN 'unchanged';
  END IF;
  IF p_status = 'enrolled' AND p_section_id IS NOT NULL THEN
    INSERT INTO classroom.section_rosters
      (course_enrollment_id, section_id, student_id, course_offering_id, delivering_tenant_id)
    VALUES (p_course_enrollment_id, p_section_id, p_student_id, p_course_offering_id,
            p_delivering_tenant_id)
    ON CONFLICT (course_enrollment_id) DO UPDATE
       SET section_id = EXCLUDED.section_id, synced_at = pg_catalog.now()
     WHERE classroom.section_rosters.section_id IS DISTINCT FROM EXCLUDED.section_id;
  ELSE
    DELETE FROM classroom.section_rosters WHERE course_enrollment_id = p_course_enrollment_id;
  END IF;
  RETURN 'applied';
END
$fn$;
COMMENT ON FUNCTION classroom.apply_roster_state(uuid, bigint, uuid, uuid, uuid, text, uuid) IS
  'Applies one course enrollment''s roster state once, newest version only (SRS §19; task M2-16).';

-- One course offering's delivery facts, as sis.course_offering_lms_state()
-- returned them; same outcomes.
CREATE FUNCTION classroom.apply_offering_state(p_course_offering_id uuid, p_version bigint,
                                               p_course_version_id uuid, p_session_id uuid,
                                               p_delivery_mode text)
  RETURNS text
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF p_course_offering_id IS NULL OR p_course_version_id IS NULL OR p_session_id IS NULL
     OR p_delivery_mode IS NULL THEN
    RAISE EXCEPTION 'classroom.offering_state_invalid: the offering state is incomplete'
      USING ERRCODE = '22023';
  END IF;
  IF NOT classroom.claim_projection_version('course_offering', p_course_offering_id,
                                            p_version) THEN
    RETURN 'unchanged';
  END IF;
  INSERT INTO classroom.course_offerings
    (course_offering_id, course_version_id, session_id, delivery_mode)
  VALUES (p_course_offering_id, p_course_version_id, p_session_id, p_delivery_mode)
  ON CONFLICT (course_offering_id) DO UPDATE
     SET course_version_id = EXCLUDED.course_version_id, session_id = EXCLUDED.session_id,
         delivery_mode = EXCLUDED.delivery_mode, synced_at = pg_catalog.now();
  RETURN 'applied';
END
$fn$;
COMMENT ON FUNCTION classroom.apply_offering_state(uuid, bigint, uuid, uuid, text) IS
  'Applies one course offering''s delivery facts once, newest version only (SRS §19; task M2-16).';

-- Privileges first: the ACL moves with the ownership. The version claim is
-- called only by the two definers, as their owner.
REVOKE ALL ON FUNCTION classroom.claim_projection_version(text, uuid, bigint) FROM PUBLIC;
REVOKE ALL ON FUNCTION classroom.apply_roster_state(uuid, bigint, uuid, uuid, uuid, text, uuid)
  FROM PUBLIC;
REVOKE ALL ON FUNCTION classroom.apply_offering_state(uuid, bigint, uuid, uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION classroom.apply_roster_state(uuid, bigint, uuid, uuid, uuid, text, uuid),
  classroom.apply_offering_state(uuid, bigint, uuid, uuid, text) TO app_worker;

-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA classroom TO fn_classroom_roster;
ALTER FUNCTION classroom.claim_projection_version(text, uuid, bigint) OWNER TO fn_classroom_roster;
ALTER FUNCTION classroom.apply_roster_state(uuid, bigint, uuid, uuid, uuid, text, uuid)
  OWNER TO fn_classroom_roster;
ALTER FUNCTION classroom.apply_offering_state(uuid, bigint, uuid, uuid, text)
  OWNER TO fn_classroom_roster;
REVOKE CREATE ON SCHEMA classroom FROM fn_classroom_roster;
