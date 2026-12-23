-- The student record, program enrollments and the academic scope
-- (Milestone 1 task 28; SRS CMS-ADM-05, CMS-SIS-01, CMS-SIS-02, FMS-08,
-- REG-06, TEN-02; data model 2.7, 2.19.3; database design D2 kind S, D4,
-- D8, D9; decision log 2026-12-25).
--
-- HQ owns the academic record (FMS-09, OPS-06, HEF-04): every table here is
-- kind S, keyed by the student (the person id, D4), never by a tenant.
-- Franchise access comes only from sis.student_tenant_links, the
-- scope-defining table read by app.scope_students; a student sees their
-- own rows through self scope. App roles only read: the rows are written by
-- the definers of 20261225000300 (fn_sis_enrollment for the record, the
-- enrollment and its history; fn_sis_links for the links).
--
-- - sis.students: one row per person, created once from an accepted
--   application; the student number is made by the server from
--   sis.student_number_seq and never changes. No status column: a
--   student's state follows from their program enrollments (data model
--   3.1). The key is named student_id (the person id), so the kind S
--   checks apply as to every other student table.
-- - sis.student_tenant_links: which tenant may see a student's academic
--   data and why, over a time range (D4). Only valid_to changes (a link
--   closes); a link is never reopened or deleted.
-- - sis.program_enrollments: a student's study of one program version,
--   from one accepted application (UNIQUE: a retried acceptance never
--   makes a second one, CMS-ADM-05). program_version_id is the curriculum
--   version kept for life (CMS-SIS-02) and enrolled_via_tenant_id the
--   tenant that recruited the student, history that is never updated (D4);
--   a guard trigger refuses any change of either, for every role.
-- - sis.status_history: the module's append-only business timeline (D8).
--
-- Squawk: row versions are the D8 optimistic-lock counter, not keys.
-- squawk-ignore-file prefer-bigint-over-int
--
-- migration-safety: allow GRANT, AUDIT_SCHEMA -- reason: nothing here names the audit schema (the text gate reads the guard triggers' BEFORE UPDATE OR DELETE and TRUNCATE clauses as unqualified DML in a file whose functions set search_path; every table is schema-qualified); exact grants of the RLS manifest entries (app roles read under the academic policy; the NOLOGIN fn_sis_enrollment and fn_sis_links write through their definers; fn_core_person_links reads the links for the student person links)

-- ---------------------------------------------------------------------------
-- Student numbers
-- ---------------------------------------------------------------------------

CREATE SEQUENCE sis.student_number_seq AS bigint;
COMMENT ON SEQUENCE sis.student_number_seq IS
  'Student numbers (task 28): used only by sis.enroll_accepted_application().';

-- ---------------------------------------------------------------------------
-- students (kind S)
-- ---------------------------------------------------------------------------

CREATE TABLE sis.students (
  -- The person (core.persons.id, loose, D9): the student_id everywhere.
  student_id uuid NOT NULL,
  -- Made by the server at creation: S<year>-<seven or more digits>.
  student_number text NOT NULL
    CONSTRAINT students_number_format CHECK (student_number ~ '^S[0-9]{4}-[0-9]{7,}$'),
  first_enrolled_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (student_id),
  CONSTRAINT students_number_unique UNIQUE (student_number)
);
COMMENT ON TABLE sis.students IS
  'The HQ student record of a person, created once from an accepted application (CMS-ADM-05; task 28).';
COMMENT ON COLUMN sis.students.student_id IS 'class=internal';
COMMENT ON COLUMN sis.students.student_number IS 'class=internal';
COMMENT ON COLUMN sis.students.first_enrolled_at IS 'class=internal';
COMMENT ON COLUMN sis.students.created_at IS 'class=internal';

-- ---------------------------------------------------------------------------
-- student_tenant_links (kind S, scope-defining)
-- ---------------------------------------------------------------------------

-- The first four columns come first so a scratch-database fixture can load
-- rows by position (platform/db/testing/academic-fixtures.ts).
CREATE TABLE sis.student_tenant_links (
  student_id uuid NOT NULL REFERENCES sis.students (student_id),
  -- The tenant (core.tenants.id, loose, D9).
  tenant_id uuid NOT NULL,
  valid_from timestamptz NOT NULL,
  valid_to timestamptz,
  reason text NOT NULL CONSTRAINT student_tenant_links_reason_known
    CHECK (reason IN ('delivering', 'successor', 'teach_out', 'exam_centre', 'support_centre')),
  source_type text NOT NULL CONSTRAINT student_tenant_links_source_known
    CHECK (source_type IN ('program_enrollment', 'transfer', 'teach_out_plan')),
  -- The row behind the link (a program enrollment, a transfer or a
  -- teach-out plan), loose.
  source_id uuid NOT NULL,
  -- The person whose step opened the link; NULL for the worker (system).
  created_by uuid,
  -- The link's own id: the source event of its student person link
  -- (core.person_tenant_links.source_event_id, core.link_student()).
  id uuid NOT NULL DEFAULT app.uuidv7(),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (student_id, tenant_id, valid_from),
  CONSTRAINT student_tenant_links_id_unique UNIQUE (id),
  CONSTRAINT student_tenant_links_valid_range CHECK (valid_to IS NULL OR valid_to > valid_from),
  -- One link per student, tenant and reason at any instant (D7, btree_gist).
  CONSTRAINT student_tenant_links_no_overlap EXCLUDE USING gist (
    student_id WITH =, tenant_id WITH =, reason WITH =,
    pg_catalog.tstzrange(valid_from, valid_to) WITH &&)
);
COMMENT ON TABLE sis.student_tenant_links IS
  'The only source of franchise access to academic data (D4). Scope-defining: written only by fn_sis_links.';
COMMENT ON COLUMN sis.student_tenant_links.student_id IS 'class=internal';
COMMENT ON COLUMN sis.student_tenant_links.tenant_id IS 'class=internal';
COMMENT ON COLUMN sis.student_tenant_links.valid_from IS 'class=internal';
COMMENT ON COLUMN sis.student_tenant_links.valid_to IS 'class=internal';
COMMENT ON COLUMN sis.student_tenant_links.reason IS 'class=internal';
COMMENT ON COLUMN sis.student_tenant_links.source_type IS 'class=internal';
COMMENT ON COLUMN sis.student_tenant_links.source_id IS 'class=internal';
COMMENT ON COLUMN sis.student_tenant_links.created_by IS 'class=internal';
COMMENT ON COLUMN sis.student_tenant_links.id IS 'class=internal';
COMMENT ON COLUMN sis.student_tenant_links.created_at IS 'class=internal';
-- The scope view reads by tenant (02 D4).
CREATE INDEX student_tenant_links_scope_idx
  ON sis.student_tenant_links (tenant_id, student_id) INCLUDE (valid_from, valid_to);

-- ---------------------------------------------------------------------------
-- program_enrollments (kind S)
-- ---------------------------------------------------------------------------

CREATE TABLE sis.program_enrollments (
  id uuid NOT NULL DEFAULT app.uuidv7(),
  student_id uuid NOT NULL REFERENCES sis.students (student_id),
  -- The curriculum version, kept for life (CMS-SIS-02; loose, kind R).
  program_version_id uuid NOT NULL,
  -- The cohort: the intake the student was admitted to.
  intake_id uuid NOT NULL REFERENCES sis.intakes (id),
  -- The tenant that recruited the student: set once, never updated (D4).
  enrolled_via_tenant_id uuid NOT NULL,
  -- The accepted application (admissions.applications, loose): one
  -- enrollment per application (CMS-ADM-05).
  application_id uuid NOT NULL,
  -- The enrollment gate's authorization at enrollment (task 16, HEF-01).
  program_authorization_id uuid NOT NULL,
  -- The person who applied (core.persons, loose): the student, or a person
  -- HQ linked to the student as the same human (task 25; owner decision
  -- 2026-12-24), whose enrollment joined the surviving record.
  applicant_person_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'active' CONSTRAINT program_enrollments_status_known
    CHECK (status IN ('active', 'completed', 'withdrawn', 'transferred_out', 'dismissed')),
  -- The intake session's first day (D7: a civil date).
  started_on date NOT NULL,
  completed_on date,
  row_version integer NOT NULL DEFAULT 1
    CONSTRAINT program_enrollments_row_version_positive CHECK (row_version > 0),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (id),
  CONSTRAINT program_enrollments_student_id_unique UNIQUE (student_id, id),
  CONSTRAINT program_enrollments_application_unique UNIQUE (application_id),
  CONSTRAINT program_enrollments_completed_after_start
    CHECK (completed_on IS NULL OR completed_on >= started_on)
);
COMMENT ON TABLE sis.program_enrollments IS
  'A student''s study of one program version from one accepted application; the version and the recruiting tenant never change (CMS-SIS-02, D4; task 28).';
COMMENT ON COLUMN sis.program_enrollments.id IS 'class=internal';
COMMENT ON COLUMN sis.program_enrollments.student_id IS 'class=internal';
COMMENT ON COLUMN sis.program_enrollments.program_version_id IS 'class=internal';
COMMENT ON COLUMN sis.program_enrollments.intake_id IS 'class=internal';
COMMENT ON COLUMN sis.program_enrollments.enrolled_via_tenant_id IS 'class=internal';
COMMENT ON COLUMN sis.program_enrollments.application_id IS 'class=internal';
COMMENT ON COLUMN sis.program_enrollments.program_authorization_id IS 'class=internal';
COMMENT ON COLUMN sis.program_enrollments.applicant_person_id IS 'class=internal';
COMMENT ON COLUMN sis.program_enrollments.status IS 'class=internal';
COMMENT ON COLUMN sis.program_enrollments.started_on IS 'class=internal';
COMMENT ON COLUMN sis.program_enrollments.completed_on IS 'class=internal';
COMMENT ON COLUMN sis.program_enrollments.row_version IS 'class=internal';
COMMENT ON COLUMN sis.program_enrollments.created_at IS 'class=internal';
COMMENT ON COLUMN sis.program_enrollments.updated_at IS 'class=internal';
CREATE INDEX program_enrollments_intake_idx ON sis.program_enrollments (intake_id);
-- A franchise reads its own enrollments (the per-enrollment policy).
CREATE INDEX program_enrollments_via_idx
  ON sis.program_enrollments (enrolled_via_tenant_id, student_id);

-- ---------------------------------------------------------------------------
-- status_history (kind S, append-only)
-- ---------------------------------------------------------------------------

CREATE TABLE sis.status_history (
  id uuid NOT NULL DEFAULT app.uuidv7(),
  student_id uuid NOT NULL,
  entity_type text NOT NULL CONSTRAINT status_history_entity_known
    CHECK (entity_type IN ('sis.program_enrollment')),
  entity_id uuid NOT NULL,
  from_status text,
  to_status text NOT NULL,
  reason_code text NOT NULL CONSTRAINT status_history_reason_format
    CHECK (reason_code ~ '^[a-z][a-z0-9_]{0,63}$'),
  actor_type text NOT NULL CONSTRAINT status_history_actor_known
    CHECK (actor_type IN ('person', 'system')),
  actor_id uuid,
  effective_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (id),
  CONSTRAINT status_history_student_id_unique UNIQUE (student_id, id),
  CONSTRAINT status_history_actor_pair CHECK ((actor_type = 'person') = (actor_id IS NOT NULL))
);
COMMENT ON TABLE sis.status_history IS
  'Append-only business timeline of sis records (D8; task 28): codes and ids only.';
COMMENT ON COLUMN sis.status_history.id IS 'class=internal';
COMMENT ON COLUMN sis.status_history.student_id IS 'class=internal';
COMMENT ON COLUMN sis.status_history.entity_type IS 'class=internal';
COMMENT ON COLUMN sis.status_history.entity_id IS 'class=internal';
COMMENT ON COLUMN sis.status_history.from_status IS 'class=internal';
COMMENT ON COLUMN sis.status_history.to_status IS 'class=internal';
COMMENT ON COLUMN sis.status_history.reason_code IS 'class=internal';
COMMENT ON COLUMN sis.status_history.actor_type IS 'class=internal';
COMMENT ON COLUMN sis.status_history.actor_id IS 'class=internal';
COMMENT ON COLUMN sis.status_history.effective_at IS 'class=internal';
COMMENT ON COLUMN sis.status_history.created_at IS 'class=internal';

-- ---------------------------------------------------------------------------
-- Guards: history is never rewritten (D4, D8)
-- ---------------------------------------------------------------------------

-- The student record and the timeline are append-only, for every role and
-- the owner too (D8).
CREATE TRIGGER append_only_row BEFORE UPDATE OR DELETE ON sis.students
  FOR EACH ROW EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER append_only_truncate BEFORE TRUNCATE ON sis.students
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER append_only_row BEFORE UPDATE OR DELETE ON sis.status_history
  FOR EACH ROW EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER append_only_truncate BEFORE TRUNCATE ON sis.status_history
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();

-- A program enrollment keeps its keys, its curriculum version, its cohort,
-- its recruiting tenant and its source for life (CMS-SIS-02, D4); it is
-- never deleted. Later tasks change its status and dates only.
CREATE FUNCTION sis.guard_program_enrollment_change() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF TG_OP <> 'UPDATE' THEN
    RAISE EXCEPTION 'sis.enrollment_immutable: a program enrollment is never deleted'
      USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.student_id IS DISTINCT FROM OLD.student_id
     OR NEW.program_version_id IS DISTINCT FROM OLD.program_version_id
     OR NEW.intake_id IS DISTINCT FROM OLD.intake_id
     OR NEW.enrolled_via_tenant_id IS DISTINCT FROM OLD.enrolled_via_tenant_id
     OR NEW.application_id IS DISTINCT FROM OLD.application_id
     OR NEW.program_authorization_id IS DISTINCT FROM OLD.program_authorization_id
     OR NEW.applicant_person_id IS DISTINCT FROM OLD.applicant_person_id
     OR NEW.started_on IS DISTINCT FROM OLD.started_on
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'sis.enrollment_immutable: the version, cohort, recruiting tenant and source never change'
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION sis.guard_program_enrollment_change() IS
  'A program enrollment keeps its version, cohort, recruiting tenant and source for life and is never deleted (CMS-SIS-02, D4; task 28).';
REVOKE ALL ON FUNCTION sis.guard_program_enrollment_change() FROM PUBLIC;
CREATE TRIGGER guard_change BEFORE UPDATE OR DELETE ON sis.program_enrollments
  FOR EACH ROW EXECUTE FUNCTION sis.guard_program_enrollment_change();
CREATE TRIGGER append_only_truncate BEFORE TRUNCATE ON sis.program_enrollments
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();

-- A link only closes: valid_to is set once, never moved, cleared or set
-- before the link starts; nothing else changes and no link is deleted, so
-- the history of who could see a student stays (D4).
CREATE FUNCTION sis.guard_student_link_change() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF TG_OP <> 'UPDATE' THEN
    RAISE EXCEPTION 'sis.link_immutable: a student link is never deleted'
      USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW.student_id IS DISTINCT FROM OLD.student_id
     OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.valid_from IS DISTINCT FROM OLD.valid_from
     OR NEW.reason IS DISTINCT FROM OLD.reason
     OR NEW.source_type IS DISTINCT FROM OLD.source_type
     OR NEW.source_id IS DISTINCT FROM OLD.source_id
     OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.id IS DISTINCT FROM OLD.id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR OLD.valid_to IS NOT NULL
     OR NEW.valid_to IS NULL THEN
    RAISE EXCEPTION 'sis.link_immutable: a student link only closes, once'
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION sis.guard_student_link_change() IS
  'A student link only closes, once; it is never reopened, changed or deleted (D4; task 28).';
REVOKE ALL ON FUNCTION sis.guard_student_link_change() FROM PUBLIC;
CREATE TRIGGER guard_change BEFORE UPDATE OR DELETE ON sis.student_tenant_links
  FOR EACH ROW EXECUTE FUNCTION sis.guard_student_link_change();
CREATE TRIGGER append_only_truncate BEFORE TRUNCATE ON sis.student_tenant_links
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();

-- ---------------------------------------------------------------------------
-- The academic scope (02 D4)
-- ---------------------------------------------------------------------------

-- The student themselves, and the students linked to the caller's tenants
-- now. Caller rights (security_invoker), so the links' own policy applies.
CREATE VIEW app.scope_students WITH (security_invoker = true) AS
  SELECT (SELECT app.person_id()) AS student_id
   WHERE (SELECT app.person_id()) IS NOT NULL
  UNION ALL
  SELECT l.student_id
    FROM sis.student_tenant_links l
   WHERE l.tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
     AND l.valid_from <= pg_catalog.now()
     AND (l.valid_to IS NULL OR l.valid_to > pg_catalog.now());
COMMENT ON VIEW app.scope_students IS
  'The students in the caller''s academic scope: self, and links to the caller''s tenants now (02 D4).';

-- ---------------------------------------------------------------------------
-- Row-level security
-- ---------------------------------------------------------------------------

ALTER TABLE sis.students ENABLE ROW LEVEL SECURITY;
ALTER TABLE sis.students FORCE ROW LEVEL SECURITY;
ALTER TABLE sis.student_tenant_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE sis.student_tenant_links FORCE ROW LEVEL SECURITY;
ALTER TABLE sis.program_enrollments ENABLE ROW LEVEL SECURITY;
ALTER TABLE sis.program_enrollments FORCE ROW LEVEL SECURITY;
ALTER TABLE sis.status_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE sis.status_history FORCE ROW LEVEL SECURITY;

-- The academic policy of the student-keyed template
-- (db/templates/student-keyed-table.sql): the in-scope students as one
-- array per statement; an empty scope sees nothing. HQ reads only with
-- all-tenant scope (D3).
CREATE POLICY academic_select ON sis.students FOR SELECT TO app_api
  USING (student_id = ANY ((SELECT pg_catalog.array_agg(s.student_id)
                              FROM app.scope_students s)::uuid[]));
CREATE POLICY hq_select ON sis.students FOR SELECT TO app_api_hq
  USING ((SELECT app.scope_all()));
-- An enrollment is seen per enrollment, not per student (owner decision
-- 2026-12-24): the student themself, or a franchise in whose academic
-- scope the student is and through which the enrollment was made, never
-- one made through another franchise.
CREATE POLICY academic_select ON sis.program_enrollments FOR SELECT TO app_api
  USING (student_id = (SELECT app.person_id())
         OR (enrolled_via_tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
             AND student_id = ANY ((SELECT pg_catalog.array_agg(s.student_id)
                                      FROM app.scope_students s)::uuid[])
             -- The link of that same tenant is current: a caller holding
             -- two tenants never sees one's enrollment through the other's
             -- link (domain review).
             AND EXISTS (SELECT 1 FROM sis.student_tenant_links l
                          WHERE l.student_id = program_enrollments.student_id
                            AND l.tenant_id = program_enrollments.enrolled_via_tenant_id
                            AND l.valid_from <= pg_catalog.now()
                            AND (l.valid_to IS NULL OR l.valid_to > pg_catalog.now()))));
CREATE POLICY hq_select ON sis.program_enrollments FOR SELECT TO app_api_hq
  USING ((SELECT app.scope_all()));
-- The timeline of an enrollment follows the enrollment's visibility.
CREATE POLICY academic_select ON sis.status_history FOR SELECT TO app_api
  USING (student_id = (SELECT app.person_id())
         OR (student_id = ANY ((SELECT pg_catalog.array_agg(s.student_id)
                                  FROM app.scope_students s)::uuid[])
             AND entity_id IN (SELECT e.id FROM sis.program_enrollments e
                                WHERE e.student_id = status_history.student_id)));
CREATE POLICY hq_select ON sis.status_history FOR SELECT TO app_api_hq
  USING ((SELECT app.scope_all()));

-- The links' own policy (data model 2.7): a tenant's links, or the
-- student's own (any time range, so the view can apply the window).
CREATE POLICY links_select ON sis.student_tenant_links FOR SELECT TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
         OR student_id = (SELECT app.person_id()));
CREATE POLICY links_hq_select ON sis.student_tenant_links FOR SELECT TO app_api_hq
  USING ((SELECT app.scope_all()));

-- The definers' owners (20261225000300 and the core student person links
-- of 20261225000400): each sees and writes only what its functions need.
CREATE POLICY enrollment_select ON sis.students FOR SELECT TO fn_sis_enrollment USING (true);
CREATE POLICY enrollment_insert ON sis.students FOR INSERT TO fn_sis_enrollment
  WITH CHECK (true);
CREATE POLICY enrollment_select ON sis.program_enrollments FOR SELECT TO fn_sis_enrollment
  USING (true);
CREATE POLICY enrollment_insert ON sis.program_enrollments FOR INSERT TO fn_sis_enrollment
  WITH CHECK (status = 'active' AND row_version = 1);
CREATE POLICY enrollment_insert ON sis.status_history FOR INSERT TO fn_sis_enrollment
  WITH CHECK ((actor_type = 'person' AND actor_id = (SELECT app.person_id()))
              OR (actor_type = 'system' AND actor_id IS NULL
                  AND (SELECT app.person_id()) IS NULL));
CREATE POLICY fn_links_src_select ON sis.program_enrollments FOR SELECT TO fn_sis_links
  USING (true);
CREATE POLICY fn_links_select ON sis.student_tenant_links FOR SELECT TO fn_sis_links
  USING (true);
CREATE POLICY fn_links_insert ON sis.student_tenant_links FOR INSERT TO fn_sis_links
  WITH CHECK (created_by IS NOT DISTINCT FROM (SELECT app.person_id()));
CREATE POLICY fn_links_update ON sis.student_tenant_links FOR UPDATE TO fn_sis_links
  USING (valid_to IS NULL) WITH CHECK (valid_to IS NOT NULL);
CREATE POLICY person_links_select ON sis.student_tenant_links FOR SELECT
  TO fn_core_person_links USING (true);

-- ---------------------------------------------------------------------------
-- Grants
-- ---------------------------------------------------------------------------

-- app_api (franchise staff, and the student in self scope) reads neither
-- who applied (applicant_person_id) nor when the human first enrolled
-- (first_enrolled_at, created_at): a franchise never learns that the person is known
-- or studied elsewhere (task 25; privacy review of the owner decision of
-- 2026-12-24). HQ reads every column with all-tenant scope.
GRANT SELECT ON sis.students, sis.student_tenant_links, sis.program_enrollments,
  sis.status_history TO app_api_hq;
GRANT SELECT ON sis.student_tenant_links, sis.status_history TO app_api;
GRANT SELECT (student_id, student_number) ON sis.students TO app_api;
GRANT SELECT (id, student_id, program_version_id, intake_id, enrolled_via_tenant_id,
              application_id, program_authorization_id, status, started_on, completed_on,
              row_version, created_at, updated_at)
  ON sis.program_enrollments TO app_api;
GRANT SELECT ON app.scope_students TO app_api, app_api_hq;

GRANT USAGE ON SCHEMA sis TO fn_sis_enrollment, fn_sis_links, fn_core_person_links;
GRANT SELECT, INSERT ON sis.students TO fn_sis_enrollment;
GRANT SELECT, INSERT ON sis.program_enrollments TO fn_sis_enrollment;
GRANT INSERT ON sis.status_history TO fn_sis_enrollment;
GRANT SELECT ON sis.intakes, sis.academic_sessions TO fn_sis_enrollment;
GRANT USAGE ON SEQUENCE sis.student_number_seq TO fn_sis_enrollment;
GRANT SELECT ON sis.program_enrollments TO fn_sis_links;
GRANT SELECT, INSERT, UPDATE (valid_to) ON sis.student_tenant_links TO fn_sis_links;
GRANT SELECT ON sis.student_tenant_links TO fn_core_person_links;
