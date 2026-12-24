-- The campus-to-learning events of SRS §19 (Milestone 2 task 16; database
-- design D9, D13; threat model OBX-1, OBX-4): `EnrollmentCreated` and
-- `CoursePublished`, with a change event for an enrollment that ends or
-- changes section, so the classroom roster follows the record.
--
-- sis cannot write the core outbox in its own transaction (D9), so, as for
-- the transfer and refund notices, triggers queue one row per change in
-- sis.lms_events and the worker publishes each as a core outbox event in a
-- core transaction:
-- - a new course enrollment: `enrollment_created` (EnrollmentCreated), on
--   the delivering tenant;
-- - a course enrollment that ends (drop, withdrawal, deferral, completion)
--   or a section membership that opens or closes: `enrollment_changed`, on
--   the delivering tenant;
-- - a new course offering: `course_published` (CoursePublished: the
--   offering of a course version in a session is open for delivery), on HQ.
--
-- Events are thin (IDs only, OBX-2): consumers re-read the state through
-- sis.course_enrollment_roster_state() and sis.course_offering_lms_state(),
-- whose `version` (the number of queued changes of the record, in the same
-- snapshot) lets a consumer refuse a state older than the one it holds, so
-- a replayed or reordered event changes nothing.
--
-- Definers owned by the NOLOGIN fn_sis_courses (20261230400000), which
-- already writes course enrollments and memberships and reads offerings:
-- - sis.queue_lms_event(), the triggers, the only writer;
-- - sis.pending_lms_events() and sis.mark_lms_event_published() for the
--   worker (app_worker);
-- - the two state readers for the classroom jobs (app_worker), in the
--   event's tenant only.
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO, AUDIT_SCHEMA -- reason: nothing names the audit schema (the text gate reads the AFTER INSERT and AFTER UPDATE trigger clauses as unqualified DML); exact grants of the RLS manifest entry; definers owned by the NOLOGIN fn_sis_courses (D3), executable only by app_worker (the trigger function by nobody) as FUNCTION_GRANTS lists

CREATE TABLE sis.lms_events (
  -- The stream the event is published on: the delivering tenant of a
  -- course enrollment, HQ for an offering.
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT app.uuidv7(),
  event text NOT NULL CONSTRAINT lms_events_event_known
    CHECK (event IN ('enrollment_created', 'enrollment_changed', 'course_published')),
  -- The course enrollment or the course offering (loose: the queue
  -- outlives nothing it names, and both are never deleted).
  aggregate_id uuid NOT NULL,
  published_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (tenant_id, id)
);
COMMENT ON TABLE sis.lms_events IS
  'Queued campus-to-learning events (SRS §19; Milestone 2 task 16), published by the worker.';
COMMENT ON COLUMN sis.lms_events.tenant_id IS 'class=internal';
COMMENT ON COLUMN sis.lms_events.id IS 'class=internal';
COMMENT ON COLUMN sis.lms_events.event IS 'class=internal';
COMMENT ON COLUMN sis.lms_events.aggregate_id IS 'class=internal';
COMMENT ON COLUMN sis.lms_events.published_at IS 'class=internal';
COMMENT ON COLUMN sis.lms_events.created_at IS 'class=internal';
CREATE INDEX lms_events_pending_idx ON sis.lms_events (tenant_id, created_at)
  WHERE published_at IS NULL;
-- The version count of a record's state.
CREATE INDEX lms_events_aggregate_idx ON sis.lms_events (tenant_id, aggregate_id);

ALTER TABLE sis.lms_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE sis.lms_events FORCE ROW LEVEL SECURITY;
CREATE POLICY courses_select ON sis.lms_events FOR SELECT TO fn_sis_courses USING (true);
CREATE POLICY courses_insert ON sis.lms_events FOR INSERT TO fn_sis_courses WITH CHECK (true);
CREATE POLICY courses_update ON sis.lms_events FOR UPDATE TO fn_sis_courses
  USING (published_at IS NULL) WITH CHECK (true);
GRANT SELECT, INSERT ON sis.lms_events TO fn_sis_courses;
GRANT UPDATE (published_at) ON sis.lms_events TO fn_sis_courses;

CREATE FUNCTION sis.queue_lms_event() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF TG_TABLE_NAME = 'course_offerings' THEN
    INSERT INTO sis.lms_events (tenant_id, event, aggregate_id)
    VALUES (app.hq_tenant_id(), 'course_published', NEW.id);
  ELSIF TG_TABLE_NAME = 'course_enrollments' THEN
    IF TG_OP = 'INSERT' THEN
      INSERT INTO sis.lms_events (tenant_id, event, aggregate_id)
      VALUES (NEW.delivering_tenant_id, 'enrollment_created', NEW.id);
    ELSIF NEW.status IS DISTINCT FROM OLD.status THEN
      INSERT INTO sis.lms_events (tenant_id, event, aggregate_id)
      VALUES (NEW.delivering_tenant_id, 'enrollment_changed', NEW.id);
    END IF;
  ELSIF TG_TABLE_NAME = 'section_memberships' THEN
    IF TG_OP = 'INSERT' OR NEW.valid_to IS DISTINCT FROM OLD.valid_to THEN
      INSERT INTO sis.lms_events (tenant_id, event, aggregate_id)
      SELECT e.delivering_tenant_id, 'enrollment_changed', e.id
        FROM sis.course_enrollments e
       WHERE e.student_id = NEW.student_id AND e.id = NEW.course_enrollment_id;
    END IF;
  END IF;
  RETURN NULL;
END
$fn$;
COMMENT ON FUNCTION sis.queue_lms_event() IS
  'Queues one campus-to-learning event per course enrollment, membership or offering change (Milestone 2 task 16).';
CREATE TRIGGER queue_lms_event AFTER INSERT OR UPDATE OF status ON sis.course_enrollments
  FOR EACH ROW EXECUTE FUNCTION sis.queue_lms_event();
CREATE TRIGGER queue_lms_event AFTER INSERT OR UPDATE OF valid_to ON sis.section_memberships
  FOR EACH ROW EXECUTE FUNCTION sis.queue_lms_event();
CREATE TRIGGER queue_lms_event AFTER INSERT ON sis.course_offerings
  FOR EACH ROW EXECUTE FUNCTION sis.queue_lms_event();

CREATE FUNCTION sis.pending_lms_events(p_limit integer)
  RETURNS TABLE (event_id uuid, tenant_id uuid, event text, aggregate_id uuid)
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
  SELECT q.id, q.tenant_id, q.event, q.aggregate_id FROM sis.lms_events q
   WHERE q.published_at IS NULL
   ORDER BY q.created_at, q.id
   LIMIT LEAST(GREATEST(COALESCE(p_limit, 100), 1), 500)
$fn$;
COMMENT ON FUNCTION sis.pending_lms_events(integer) IS
  'Unpublished campus-to-learning events for the worker (Milestone 2 task 16).';

CREATE FUNCTION sis.mark_lms_event_published(p_event_id uuid) RETURNS void
  LANGUAGE sql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
  UPDATE sis.lms_events SET published_at = pg_catalog.now()
   WHERE id = p_event_id AND published_at IS NULL
$fn$;
COMMENT ON FUNCTION sis.mark_lms_event_published(uuid) IS
  'Marks a campus-to-learning event published (Milestone 2 task 16).';

-- The roster facts of one course enrollment, in its delivering tenant only:
-- the section it is in now (none once ended or between sections) and the
-- version of that state. One statement, so the facts and the version come
-- from one snapshot. IDs and codes only.
CREATE FUNCTION sis.course_enrollment_roster_state(p_course_enrollment_id uuid)
  RETURNS TABLE (course_enrollment_id uuid, tenant_id uuid, student_id uuid,
                 course_offering_id uuid, status text, section_id uuid, version bigint)
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
  SELECT e.id, e.delivering_tenant_id, e.student_id, e.course_offering_id, e.status,
         (SELECT m.section_id FROM sis.section_memberships m
           WHERE m.student_id = e.student_id AND m.course_enrollment_id = e.id
             AND m.valid_from <= pg_catalog.now()
             AND (m.valid_to IS NULL OR m.valid_to > pg_catalog.now())
           ORDER BY m.valid_from DESC LIMIT 1),
         (SELECT pg_catalog.count(*) FROM sis.lms_events q
           WHERE q.tenant_id = e.delivering_tenant_id AND q.aggregate_id = e.id)
    FROM sis.course_enrollments e
   WHERE e.id = p_course_enrollment_id
     AND e.delivering_tenant_id = ANY (app.tenant_ids())
$fn$;
COMMENT ON FUNCTION sis.course_enrollment_roster_state(uuid) IS
  'The roster facts and their version of one course enrollment, in its delivering tenant (Milestone 2 task 16).';

-- The delivery facts of one course offering, for an HQ-scoped caller only.
CREATE FUNCTION sis.course_offering_lms_state(p_course_offering_id uuid)
  RETURNS TABLE (course_offering_id uuid, tenant_id uuid, course_version_id uuid,
                 session_id uuid, delivery_mode text, version bigint)
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
  SELECT o.id, app.hq_tenant_id(), o.course_version_id, o.session_id, o.delivery_mode,
         (SELECT pg_catalog.count(*) FROM sis.lms_events q
           WHERE q.tenant_id = app.hq_tenant_id() AND q.aggregate_id = o.id)
    FROM sis.course_offerings o
   WHERE o.id = p_course_offering_id
     AND app.hq_tenant_id() = ANY (app.tenant_ids())
$fn$;
COMMENT ON FUNCTION sis.course_offering_lms_state(uuid) IS
  'The delivery facts and their version of one course offering, for HQ (Milestone 2 task 16).';

-- Privileges first: the ACL moves with the ownership.
REVOKE ALL ON FUNCTION sis.queue_lms_event() FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.pending_lms_events(integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.mark_lms_event_published(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.course_enrollment_roster_state(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.course_offering_lms_state(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION sis.pending_lms_events(integer), sis.mark_lms_event_published(uuid),
  sis.course_enrollment_roster_state(uuid), sis.course_offering_lms_state(uuid) TO app_worker;

-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA sis TO fn_sis_courses;
ALTER FUNCTION sis.queue_lms_event() OWNER TO fn_sis_courses;
ALTER FUNCTION sis.pending_lms_events(integer) OWNER TO fn_sis_courses;
ALTER FUNCTION sis.mark_lms_event_published(uuid) OWNER TO fn_sis_courses;
ALTER FUNCTION sis.course_enrollment_roster_state(uuid) OWNER TO fn_sis_courses;
ALTER FUNCTION sis.course_offering_lms_state(uuid) OWNER TO fn_sis_courses;
REVOKE CREATE ON SCHEMA sis FROM fn_sis_courses;
