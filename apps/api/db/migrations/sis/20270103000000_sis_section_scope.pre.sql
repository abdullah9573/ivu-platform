-- The section scope (Milestone 2 task 13; data model 2.7, 2.19.1; database
-- design D2 kind C, D4): classmates from several tenants share a section,
-- so the wall of section-scoped shared data (classroom posts, recordings)
-- is the section, not the tenant. This migration adds what the kind C
-- template (db/templates/section-scoped-table.sql) reads:
--
-- - sis.section_staff (kind G): the roster roles of a section (teacher,
--   marker, moderator, proctor, administrator) over time. Roster roles, not
--   permission roles (data model 3.4): permissions stay object-scoped
--   core.role_grants. Person ids only, never names (names stay in
--   core.person_pii under its own wall), so the table stays global. HQ owns
--   the academic structure, so the structure guard lets only HQ staff write
--   it; no app role has a write grant yet (the roster writes come with the
--   classroom roster task).
-- - app.scope_sections: the sections the caller studies in or staffs now,
--   with the caller's rights (security_invoker), so section_memberships'
--   own policy (a student reads their own rows) applies.
--
-- The index of section_memberships the view needs is built CONCURRENTLY in
-- the next, no-transaction migration (D20).

CREATE TABLE sis.section_staff (
  id uuid PRIMARY KEY DEFAULT app.uuidv7(),
  section_id uuid NOT NULL REFERENCES sis.sections (id),
  -- A core person (loose: no foreign key across module schemas, D9).
  person_id uuid NOT NULL,
  roster_role text NOT NULL CONSTRAINT section_staff_roster_role_known
    CHECK (roster_role IN ('teacher', 'marker', 'moderator', 'proctor', 'administrator')),
  is_primary boolean NOT NULL DEFAULT false,
  is_instructor_of_record boolean NOT NULL DEFAULT false,
  valid_from timestamptz NOT NULL DEFAULT pg_catalog.now(),
  valid_to timestamptz,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_by uuid NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  row_version integer NOT NULL DEFAULT 1
    CONSTRAINT section_staff_row_version_positive CHECK (row_version > 0),
  CONSTRAINT section_staff_valid_range CHECK (valid_to IS NULL OR valid_to >= valid_from),
  -- One current assignment of a role per person and section (btree_gist).
  CONSTRAINT section_staff_no_overlap EXCLUDE USING gist (
    section_id WITH =, person_id WITH =, roster_role WITH =,
    pg_catalog.tstzrange(valid_from, valid_to) WITH &&)
);
COMMENT ON TABLE sis.section_staff IS
  'Roster roles of a section over time; person ids only, read by app.scope_sections (task M2-13).';
COMMENT ON COLUMN sis.section_staff.id IS 'class=internal';
COMMENT ON COLUMN sis.section_staff.section_id IS 'class=internal';
COMMENT ON COLUMN sis.section_staff.person_id IS 'class=internal';
COMMENT ON COLUMN sis.section_staff.roster_role IS 'class=internal';
COMMENT ON COLUMN sis.section_staff.is_primary IS 'class=internal';
COMMENT ON COLUMN sis.section_staff.is_instructor_of_record IS 'class=internal';
COMMENT ON COLUMN sis.section_staff.valid_from IS 'class=internal';
COMMENT ON COLUMN sis.section_staff.valid_to IS 'class=internal';
COMMENT ON COLUMN sis.section_staff.created_by IS 'class=internal';
COMMENT ON COLUMN sis.section_staff.created_at IS 'class=internal';
COMMENT ON COLUMN sis.section_staff.updated_by IS 'class=internal';
COMMENT ON COLUMN sis.section_staff.updated_at IS 'class=internal';
COMMENT ON COLUMN sis.section_staff.row_version IS 'class=internal';
-- The view's staff branch (data model 2.19.1).
CREATE INDEX section_staff_person_idx
  ON sis.section_staff (person_id, section_id) INCLUDE (valid_from, valid_to);

CREATE TRIGGER guard_structure_write BEFORE INSERT OR UPDATE ON sis.section_staff
  FOR EACH ROW EXECUTE FUNCTION sis.guard_structure_write();

-- Sections I study in or staff now (data model 2.19.1). Used by kind C
-- policies in the array form of the student template (decision log
-- 2026-12-21, Q-10): "section_id = ANY ((SELECT array_agg(...))::uuid[])".
CREATE VIEW app.scope_sections WITH (security_invoker = true) AS
  SELECT m.section_id
    FROM sis.section_memberships m
   WHERE m.student_id = (SELECT app.person_id())
     AND m.valid_from <= pg_catalog.now()
     AND (m.valid_to IS NULL OR m.valid_to > pg_catalog.now())
  UNION ALL
  SELECT s.section_id
    FROM sis.section_staff s
   WHERE s.person_id = (SELECT app.person_id())
     AND s.valid_from <= pg_catalog.now()
     AND (s.valid_to IS NULL OR s.valid_to > pg_catalog.now());
COMMENT ON VIEW app.scope_sections IS
  'The sections the caller studies in or staffs now (data model 2.19.1, task M2-13).';

-- migration-safety: allow GRANT -- reason: exact grants of the manifest entry; app_api reads the roster and the scope view, nothing writes the roster yet
GRANT SELECT ON sis.section_staff TO app_api;
GRANT SELECT ON app.scope_sections TO app_api;
