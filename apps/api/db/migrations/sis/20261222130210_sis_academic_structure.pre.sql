-- The academic structure (Milestone 1 task 22; data model 2.7; database
-- design D2 kind G, D7, D8, D23; CMS-SIS-03, CMS-ADM-01; OneRoster
-- academicSession and class): calendars, typed and nested sessions, their
-- key dates, intakes, course offerings and sections, and the module's
-- idempotency keys. The rules are in 20261222130200.
--
-- Kind G (D2): global, HQ-operational, no personal data. App roles get
-- table and column grants and no RLS; the guard trigger lets only HQ staff
-- write (sis.guard_structure_write()). Rows are never deleted: a session,
-- intake or offering is history that admissions and enrollment point at.
-- program_version_id and course_version_id are loose references to
-- curriculum (no foreign key across schemas, D9), checked by the API on
-- insert.
--
-- Not here yet: section staff (rosters) and an offering's instructor of
-- record come with teaching delivery; a section's hosting tenant comes with
-- centre-hosted cohorts (decision log 2026-12-22, task 22).
--
-- Squawk: capacities, positions and row versions are small bounded
-- integers, not keys.
-- squawk-ignore-file prefer-bigint-over-int, prefer-bigint-over-smallint
--
-- migration-safety: allow GRANT -- reason: exact grants of the RLS manifest entries (app_api reads the structure and writes the declared columns; app_api reads and inserts its own idempotency keys; the NOLOGIN purge owner sees and deletes expired keys only)

-- ---------------------------------------------------------------------------
-- idempotency_keys (kind T): the module's own copy (D9, data model 2.18)
-- ---------------------------------------------------------------------------

-- The registrar's writes and their key commit in one transaction; a sis
-- transaction may not touch core (D9), so sis keeps its own copy of
-- core.idempotency_keys, like finance and franchise. HQ staff act in their
-- tenant scope, so their keys use the HQ tenant.
CREATE TABLE sis.idempotency_keys (
  tenant_id uuid NOT NULL,
  principal_id uuid NOT NULL,
  key text NOT NULL,
  route text NOT NULL,
  request_hash bytea NOT NULL,
  -- An HTTP status code (data model 2.18), not a key or a counter.
  status_code smallint NOT NULL,
  resource_type text,
  resource_id uuid,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  -- The retention period (threat model OBX-6): set only by this default.
  expires_at timestamptz NOT NULL DEFAULT pg_catalog.now() + interval '24 hours',
  PRIMARY KEY (tenant_id, principal_id, key),
  CONSTRAINT idempotency_keys_key_format CHECK (key ~ '^[A-Za-z0-9_.:-]{8,128}$'),
  CONSTRAINT idempotency_keys_route_format
    CHECK (route ~ '^(POST|PUT|PATCH|DELETE) /[A-Za-z0-9_/:{}.-]{0,199}$'),
  CONSTRAINT idempotency_keys_hash_size CHECK (pg_catalog.length(request_hash) = 32),
  CONSTRAINT idempotency_keys_status_success CHECK (status_code BETWEEN 200 AND 299),
  CONSTRAINT idempotency_keys_resource_type_format
    CHECK (resource_type ~ '^[a-z][a-z0-9_.]{0,63}$'),
  CONSTRAINT idempotency_keys_resource_pair CHECK ((resource_type IS NULL) = (resource_id IS NULL)),
  CONSTRAINT idempotency_keys_retention
    CHECK (expires_at > created_at AND expires_at <= created_at + interval '7 days')
);
COMMENT ON TABLE sis.idempotency_keys IS
  'Idempotency keys of sis routes, scoped by (tenant, principal, key), with the request hash and result; no response body (D13, SRS §19).';
COMMENT ON COLUMN sis.idempotency_keys.tenant_id IS 'class=internal';
COMMENT ON COLUMN sis.idempotency_keys.principal_id IS 'class=internal';
COMMENT ON COLUMN sis.idempotency_keys.key IS 'class=internal';
COMMENT ON COLUMN sis.idempotency_keys.route IS 'class=internal';
COMMENT ON COLUMN sis.idempotency_keys.request_hash IS 'class=internal';
COMMENT ON COLUMN sis.idempotency_keys.status_code IS 'class=internal';
COMMENT ON COLUMN sis.idempotency_keys.resource_type IS 'class=internal';
COMMENT ON COLUMN sis.idempotency_keys.resource_id IS 'class=internal';
COMMENT ON COLUMN sis.idempotency_keys.created_at IS 'class=internal';
COMMENT ON COLUMN sis.idempotency_keys.expires_at IS 'class=internal';

-- The retention purge reads expired rows across tenants.
CREATE INDEX idempotency_keys_expiry_idx ON sis.idempotency_keys (tenant_id, expires_at);

ALTER TABLE sis.idempotency_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE sis.idempotency_keys FORCE ROW LEVEL SECURITY;

-- Every policy also binds the principal, so one caller can never read or
-- block another caller's key (threat model OBX-5).
CREATE POLICY idempotency_keys_select ON sis.idempotency_keys FOR SELECT TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
         AND principal_id = (SELECT app.person_id()));
CREATE POLICY idempotency_keys_insert ON sis.idempotency_keys FOR INSERT TO app_api
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
              AND principal_id = (SELECT app.person_id()));
CREATE POLICY idempotency_keys_purge_select ON sis.idempotency_keys FOR SELECT
  TO fn_sis_retention
  USING (expires_at < pg_catalog.now());
CREATE POLICY idempotency_keys_purge_delete ON sis.idempotency_keys FOR DELETE
  TO fn_sis_retention
  USING (expires_at < pg_catalog.now());

-- ---------------------------------------------------------------------------
-- session_types (kind G lookup, D18)
-- ---------------------------------------------------------------------------

CREATE TABLE sis.session_types (
  code text PRIMARY KEY CONSTRAINT session_types_code_format
    CHECK (code ~ '^([a-z][a-z_]{0,31}|ext:[a-z0-9][a-z0-9_.-]{0,31})$'),
  label text NOT NULL CONSTRAINT session_types_label_shape
    CHECK (char_length(label) BETWEEN 1 AND 100 AND label !~ '[[:cntrl:]]'),
  -- The standard the code comes from (OneRoster academicSession type).
  source_standard text NOT NULL DEFAULT ''
    CONSTRAINT session_types_standard_shape CHECK (char_length(source_standard) <= 100),
  created_at timestamptz NOT NULL DEFAULT now()
);
COMMENT ON TABLE sis.session_types IS 'Academic session types (OneRoster academicSession type, D18).';
COMMENT ON COLUMN sis.session_types.code IS 'class=public';
COMMENT ON COLUMN sis.session_types.label IS 'class=public';
COMMENT ON COLUMN sis.session_types.source_standard IS 'class=public';
COMMENT ON COLUMN sis.session_types.created_at IS 'class=internal';

INSERT INTO sis.session_types (code, label, source_standard) VALUES
  ('school_year', 'Academic year', 'OneRoster 1.2 schoolYear'),
  ('semester', 'Semester', 'OneRoster 1.2 semester'),
  ('term', 'Term', 'OneRoster 1.2 term'),
  ('module', 'Module block', ''),
  ('grading_period', 'Grading period', 'OneRoster 1.2 gradingPeriod');

-- ---------------------------------------------------------------------------
-- academic_calendars and academic_sessions
-- ---------------------------------------------------------------------------

CREATE TABLE sis.academic_calendars (
  id uuid PRIMARY KEY DEFAULT app.uuidv7(),
  code text NOT NULL CONSTRAINT academic_calendars_code_format
    CHECK (code ~ '^[A-Z0-9][A-Z0-9_-]{0,39}$'),
  name text NOT NULL CONSTRAINT academic_calendars_name_shape
    CHECK (char_length(name) BETWEEN 1 AND 200 AND name !~ '[[:cntrl:]]'),
  -- The program level the calendar serves (curriculum.programs.level);
  -- NULL for a calendar every level uses.
  level text CONSTRAINT academic_calendars_level_known CHECK (level IN ('ug', 'pg', 'ce', 'micro')),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_by uuid NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  row_version integer NOT NULL DEFAULT 1
    CONSTRAINT academic_calendars_row_version_positive CHECK (row_version > 0),
  CONSTRAINT academic_calendars_code_unique UNIQUE (code)
);
COMMENT ON TABLE sis.academic_calendars IS 'Academic calendars, one per program level or country (data model 2.7).';
COMMENT ON COLUMN sis.academic_calendars.id IS 'class=public';
COMMENT ON COLUMN sis.academic_calendars.code IS 'class=public';
COMMENT ON COLUMN sis.academic_calendars.name IS 'class=public';
COMMENT ON COLUMN sis.academic_calendars.level IS 'class=public';
COMMENT ON COLUMN sis.academic_calendars.created_by IS 'class=internal';
COMMENT ON COLUMN sis.academic_calendars.created_at IS 'class=internal';
COMMENT ON COLUMN sis.academic_calendars.updated_by IS 'class=internal';
COMMENT ON COLUMN sis.academic_calendars.updated_at IS 'class=internal';
COMMENT ON COLUMN sis.academic_calendars.row_version IS 'class=internal';

CREATE TABLE sis.academic_sessions (
  id uuid PRIMARY KEY DEFAULT app.uuidv7(),
  calendar_id uuid NOT NULL REFERENCES sis.academic_calendars (id),
  -- A term inside a year, a module block inside a term (OneRoster parent).
  parent_id uuid,
  session_type text NOT NULL REFERENCES sis.session_types (code),
  code text NOT NULL CONSTRAINT academic_sessions_code_format
    CHECK (code ~ '^[A-Z0-9][A-Z0-9_-]{0,39}$'),
  name text NOT NULL CONSTRAINT academic_sessions_name_shape
    CHECK (char_length(name) BETWEEN 1 AND 200 AND name !~ '[[:cntrl:]]'),
  -- Civil dates read in the session's time zone (D7).
  starts_on date NOT NULL CONSTRAINT academic_sessions_starts_range
    CHECK (starts_on >= DATE '2000-01-01' AND starts_on < DATE '2200-01-01'),
  ends_on date NOT NULL,
  timezone text NOT NULL CONSTRAINT academic_sessions_timezone_shape
    CHECK (timezone ~ '^[A-Za-z][A-Za-z0-9_+/-]{0,63}$'),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_by uuid NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  row_version integer NOT NULL DEFAULT 1
    CONSTRAINT academic_sessions_row_version_positive CHECK (row_version > 0),
  CONSTRAINT academic_sessions_dates_order CHECK (ends_on >= starts_on),
  CONSTRAINT academic_sessions_code_unique UNIQUE (calendar_id, code),
  -- A parent is in the same calendar (the composite foreign key below).
  CONSTRAINT academic_sessions_calendar_key UNIQUE (calendar_id, id),
  CONSTRAINT academic_sessions_parent_fk FOREIGN KEY (calendar_id, parent_id)
    REFERENCES sis.academic_sessions (calendar_id, id),
  CONSTRAINT academic_sessions_not_own_parent CHECK (parent_id IS DISTINCT FROM id)
);
COMMENT ON TABLE sis.academic_sessions IS
  'Typed, nested academic sessions keyed by UUID, never by name (OneRoster academicSession, data model 2.7).';
COMMENT ON COLUMN sis.academic_sessions.id IS 'class=public';
COMMENT ON COLUMN sis.academic_sessions.calendar_id IS 'class=public';
COMMENT ON COLUMN sis.academic_sessions.parent_id IS 'class=public';
COMMENT ON COLUMN sis.academic_sessions.session_type IS 'class=public';
COMMENT ON COLUMN sis.academic_sessions.code IS 'class=public';
COMMENT ON COLUMN sis.academic_sessions.name IS 'class=public';
COMMENT ON COLUMN sis.academic_sessions.starts_on IS 'class=public';
COMMENT ON COLUMN sis.academic_sessions.ends_on IS 'class=public';
COMMENT ON COLUMN sis.academic_sessions.timezone IS 'class=public';
COMMENT ON COLUMN sis.academic_sessions.created_by IS 'class=internal';
COMMENT ON COLUMN sis.academic_sessions.created_at IS 'class=internal';
COMMENT ON COLUMN sis.academic_sessions.updated_by IS 'class=internal';
COMMENT ON COLUMN sis.academic_sessions.updated_at IS 'class=internal';
COMMENT ON COLUMN sis.academic_sessions.row_version IS 'class=internal';
CREATE INDEX academic_sessions_parent_idx ON sis.academic_sessions (calendar_id, parent_id);
CREATE INDEX academic_sessions_starts_idx ON sis.academic_sessions (starts_on);

-- ---------------------------------------------------------------------------
-- session_dates: the deadlines of CMS-SIS-03
-- ---------------------------------------------------------------------------

CREATE TABLE sis.session_dates (
  session_id uuid NOT NULL REFERENCES sis.academic_sessions (id),
  kind text NOT NULL CONSTRAINT session_dates_kind_known CHECK (kind IN (
    'registration_open', 'registration_close', 'add_deadline', 'drop_deadline', 'census', 'withdraw_with_w',
    'last_withdrawal', 'grades_due', 'grade_release', 'conferral')),
  -- An enforced deadline is an instant (D7).
  at timestamptz NOT NULL CONSTRAINT session_dates_at_range CHECK (
    pg_catalog.isfinite(at) AND at BETWEEN '2000-01-01T00:00:00Z' AND '2200-01-01T00:00:00Z'),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_by uuid NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  row_version integer NOT NULL DEFAULT 1
    CONSTRAINT session_dates_row_version_positive CHECK (row_version > 0),
  PRIMARY KEY (session_id, kind)
);
COMMENT ON TABLE sis.session_dates IS
  'Key dates of a session (CMS-SIS-03): registration, course changes, census, withdrawal, grades and conferral.';
COMMENT ON COLUMN sis.session_dates.session_id IS 'class=public';
COMMENT ON COLUMN sis.session_dates.kind IS 'class=public';
COMMENT ON COLUMN sis.session_dates.at IS 'class=public';
COMMENT ON COLUMN sis.session_dates.created_by IS 'class=internal';
COMMENT ON COLUMN sis.session_dates.created_at IS 'class=internal';
COMMENT ON COLUMN sis.session_dates.updated_by IS 'class=internal';
COMMENT ON COLUMN sis.session_dates.updated_at IS 'class=internal';
COMMENT ON COLUMN sis.session_dates.row_version IS 'class=internal';

-- ---------------------------------------------------------------------------
-- intakes: where a program version starts
-- ---------------------------------------------------------------------------

CREATE TABLE sis.intakes (
  id uuid PRIMARY KEY DEFAULT app.uuidv7(),
  -- Loose reference to curriculum.program_versions (D9).
  program_version_id uuid NOT NULL,
  session_id uuid NOT NULL REFERENCES sis.academic_sessions (id),
  -- When applications close (an instant, D7; CMS-ADM-01 deadlines).
  application_deadline timestamptz NOT NULL CONSTRAINT intakes_deadline_range CHECK (
    pg_catalog.isfinite(application_deadline)
    AND application_deadline BETWEEN '2000-01-01T00:00:00Z' AND '2200-01-01T00:00:00Z'),
  -- NULL when the intake has no cap.
  capacity integer CONSTRAINT intakes_capacity_range CHECK (capacity BETWEEN 1 AND 100000),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_by uuid NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  row_version integer NOT NULL DEFAULT 1
    CONSTRAINT intakes_row_version_positive CHECK (row_version > 0),
  CONSTRAINT intakes_program_session_unique UNIQUE (program_version_id, session_id)
);
COMMENT ON TABLE sis.intakes IS 'Intakes: a program version starting in a session, with its application deadline (data model 2.7).';
COMMENT ON COLUMN sis.intakes.id IS 'class=public';
COMMENT ON COLUMN sis.intakes.program_version_id IS 'class=public';
COMMENT ON COLUMN sis.intakes.session_id IS 'class=public';
COMMENT ON COLUMN sis.intakes.application_deadline IS 'class=public';
COMMENT ON COLUMN sis.intakes.capacity IS 'class=internal';
COMMENT ON COLUMN sis.intakes.created_by IS 'class=internal';
COMMENT ON COLUMN sis.intakes.created_at IS 'class=internal';
COMMENT ON COLUMN sis.intakes.updated_by IS 'class=internal';
COMMENT ON COLUMN sis.intakes.updated_at IS 'class=internal';
COMMENT ON COLUMN sis.intakes.row_version IS 'class=internal';
CREATE INDEX intakes_session_idx ON sis.intakes (session_id);

-- ---------------------------------------------------------------------------
-- course_offerings and sections
-- ---------------------------------------------------------------------------

CREATE TABLE sis.course_offerings (
  id uuid PRIMARY KEY DEFAULT app.uuidv7(),
  -- Loose reference to curriculum.course_versions (D9).
  course_version_id uuid NOT NULL,
  session_id uuid NOT NULL REFERENCES sis.academic_sessions (id),
  -- The cell the offering runs in (D23, TEN-06): one cell in the pilot.
  cell_code text NOT NULL DEFAULT 'primary'
    CONSTRAINT course_offerings_cell_format CHECK (cell_code ~ '^[a-z][a-z0-9-]{1,31}$'),
  delivery_mode text NOT NULL CONSTRAINT course_offerings_mode_known
    CHECK (delivery_mode IN ('ai_live', 'async', 'hybrid')),
  capacity integer CONSTRAINT course_offerings_capacity_range CHECK (capacity BETWEEN 1 AND 100000),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_by uuid NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  row_version integer NOT NULL DEFAULT 1
    CONSTRAINT course_offerings_row_version_positive CHECK (row_version > 0),
  -- One offering of a course version per session and cell; sections split it.
  CONSTRAINT course_offerings_unique UNIQUE (course_version_id, session_id, cell_code)
);
COMMENT ON TABLE sis.course_offerings IS 'A course version offered in a session, per cell (D23; data model 2.7).';
COMMENT ON COLUMN sis.course_offerings.id IS 'class=public';
COMMENT ON COLUMN sis.course_offerings.course_version_id IS 'class=public';
COMMENT ON COLUMN sis.course_offerings.session_id IS 'class=public';
COMMENT ON COLUMN sis.course_offerings.cell_code IS 'class=internal';
COMMENT ON COLUMN sis.course_offerings.delivery_mode IS 'class=public';
COMMENT ON COLUMN sis.course_offerings.capacity IS 'class=internal';
COMMENT ON COLUMN sis.course_offerings.created_by IS 'class=internal';
COMMENT ON COLUMN sis.course_offerings.created_at IS 'class=internal';
COMMENT ON COLUMN sis.course_offerings.updated_by IS 'class=internal';
COMMENT ON COLUMN sis.course_offerings.updated_at IS 'class=internal';
COMMENT ON COLUMN sis.course_offerings.row_version IS 'class=internal';
CREATE INDEX course_offerings_session_idx ON sis.course_offerings (session_id);

CREATE TABLE sis.sections (
  id uuid PRIMARY KEY DEFAULT app.uuidv7(),
  course_offering_id uuid NOT NULL REFERENCES sis.course_offerings (id),
  code text NOT NULL CONSTRAINT sections_code_format CHECK (code ~ '^[A-Z0-9][A-Z0-9_-]{0,19}$'),
  -- A ref.languages code, checked by sis.check_structure_row().
  language text NOT NULL CONSTRAINT sections_language_format
    CHECK (language ~ '^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$'),
  timezone text NOT NULL CONSTRAINT sections_timezone_shape
    CHECK (timezone ~ '^[A-Za-z][A-Za-z0-9_+/-]{0,63}$'),
  capacity integer CONSTRAINT sections_capacity_range CHECK (capacity BETWEEN 1 AND 100000),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_by uuid NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  row_version integer NOT NULL DEFAULT 1
    CONSTRAINT sections_row_version_positive CHECK (row_version > 0),
  CONSTRAINT sections_code_unique UNIQUE (course_offering_id, code)
);
COMMENT ON TABLE sis.sections IS 'Sections of an offering (OneRoster class, LTI context, Ed-Fi Section; data model 2.7).';
COMMENT ON COLUMN sis.sections.id IS 'class=public';
COMMENT ON COLUMN sis.sections.course_offering_id IS 'class=public';
COMMENT ON COLUMN sis.sections.code IS 'class=public';
COMMENT ON COLUMN sis.sections.language IS 'class=public';
COMMENT ON COLUMN sis.sections.timezone IS 'class=public';
COMMENT ON COLUMN sis.sections.capacity IS 'class=internal';
COMMENT ON COLUMN sis.sections.created_by IS 'class=internal';
COMMENT ON COLUMN sis.sections.created_at IS 'class=internal';
COMMENT ON COLUMN sis.sections.updated_by IS 'class=internal';
COMMENT ON COLUMN sis.sections.updated_at IS 'class=internal';
COMMENT ON COLUMN sis.sections.row_version IS 'class=internal';

-- ---------------------------------------------------------------------------
-- Triggers: the guard on every structure table, the row rules where needed
-- ---------------------------------------------------------------------------

CREATE TRIGGER guard_structure_write BEFORE INSERT OR UPDATE ON sis.academic_calendars
  FOR EACH ROW EXECUTE FUNCTION sis.guard_structure_write();
CREATE TRIGGER guard_structure_write BEFORE INSERT OR UPDATE ON sis.academic_sessions
  FOR EACH ROW EXECUTE FUNCTION sis.guard_structure_write();
CREATE TRIGGER guard_structure_write BEFORE INSERT OR UPDATE ON sis.session_dates
  FOR EACH ROW EXECUTE FUNCTION sis.guard_structure_write();
CREATE TRIGGER guard_structure_write BEFORE INSERT OR UPDATE ON sis.intakes
  FOR EACH ROW EXECUTE FUNCTION sis.guard_structure_write();
CREATE TRIGGER guard_structure_write BEFORE INSERT OR UPDATE ON sis.course_offerings
  FOR EACH ROW EXECUTE FUNCTION sis.guard_structure_write();
CREATE TRIGGER guard_structure_write BEFORE INSERT OR UPDATE ON sis.sections
  FOR EACH ROW EXECUTE FUNCTION sis.guard_structure_write();

CREATE TRIGGER check_structure_row BEFORE INSERT OR UPDATE ON sis.academic_sessions
  FOR EACH ROW EXECUTE FUNCTION sis.check_structure_row();
CREATE TRIGGER check_structure_row BEFORE INSERT OR UPDATE ON sis.intakes
  FOR EACH ROW EXECUTE FUNCTION sis.check_structure_row();
CREATE TRIGGER check_structure_row BEFORE INSERT OR UPDATE ON sis.sections
  FOR EACH ROW EXECUTE FUNCTION sis.check_structure_row();

-- ---------------------------------------------------------------------------
-- Grants (they must match apps/api/src/platform/db/checks/rls-manifest.ts)
-- ---------------------------------------------------------------------------

-- app_worker calls the idempotency purge (schema USAGE to name the function).
GRANT USAGE ON SCHEMA sis TO app_api, app_worker, fn_sis_retention;
GRANT SELECT ON sis.idempotency_keys TO app_api;
-- Without created_at and expires_at: the retention period is not the caller's choice.
GRANT INSERT (tenant_id, principal_id, key, route, request_hash, status_code, resource_type,
              resource_id)
  ON sis.idempotency_keys TO app_api;
GRANT SELECT, DELETE ON sis.idempotency_keys TO fn_sis_retention;

GRANT SELECT ON sis.session_types TO app_api;
-- Inserts name the content columns only: ids, actors, times and row
-- versions come from the defaults and the guard. Updates change only what
-- may change after creation (a deadline, a capacity, a date).
GRANT SELECT ON sis.academic_calendars, sis.academic_sessions, sis.session_dates, sis.intakes,
                sis.course_offerings, sis.sections
  TO app_api;
GRANT INSERT (code, name, level) ON sis.academic_calendars TO app_api;
GRANT INSERT (calendar_id, parent_id, session_type, code, name, starts_on, ends_on, timezone)
  ON sis.academic_sessions TO app_api;
GRANT INSERT (session_id, kind, at), UPDATE (at) ON sis.session_dates TO app_api;
GRANT INSERT (program_version_id, session_id, application_deadline, capacity),
      UPDATE (application_deadline, capacity)
  ON sis.intakes TO app_api;
GRANT INSERT (course_version_id, session_id, delivery_mode, capacity), UPDATE (capacity)
  ON sis.course_offerings TO app_api;
GRANT INSERT (course_offering_id, code, language, timezone, capacity), UPDATE (capacity)
  ON sis.sections TO app_api;
