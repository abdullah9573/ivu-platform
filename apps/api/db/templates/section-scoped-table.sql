-- Template: section-scoped shared data (kind C), database design D2, D4;
-- data model 2.19.1; Milestone 2 task 13. Copy into a pre-deploy migration
-- and replace __SCHEMA__ and __TABLE__. Not run by the migration runner; the
-- integration test (platform/db/tenancy/section-table-template.int.spec.ts)
-- renders it, runs it and checks it with the database checks and the
-- section mode of the cross-tenant kit.
--
-- Classmates from several tenants share a section (classroom posts,
-- recordings), so the wall is the section, not the tenant. Needs
-- app.scope_sections (sis, migration 20270103000000) and app.scope_students
-- (sis, 02 D4).
--
-- Rules shown here:
-- - Reads (app_api): the members and staff of the section now
--   (app.scope_sections), or a caller in whose academic scope the row's
--   student is (app.scope_students: the student themself, or franchise staff
--   whose tenant holds a current link to them). So franchise staff outside
--   the section see only their own students' rows, never a classmate's from
--   another tenant (data model 2.19, posts).
-- - Both scopes in the array form chosen after the Q-10 load test (decision
--   log 2026-12-21; student-keyed-table.sql): built once per statement, an
--   index condition, and "= ANY (NULL)" is never true, so an empty scope sees
--   nothing (fails closed). Never "section_id IN (SELECT ...)".
-- - Writes (app_api): the caller inserts only their own row, only into a
--   section in scope. section_id and the author never change (no UPDATE grant
--   on them); a module that lets section staff change a status adds a column
--   UPDATE grant and its own staff policy.
-- - An index leads with section_id (the kind C database check); the student
--   branch needs an index leading with the author.
-- - RLS ENABLE and FORCE; per-command policies (never FOR ALL), each TO a
--   named role; app_api_hq reads only with all-tenant scope (D3).
-- - A manifest entry in platform/db/checks/rls-manifest.ts with kind C and
--   scopeColumns ['section_id', 'author_person_id'].

CREATE TABLE __SCHEMA__.__TABLE__ (
  id uuid NOT NULL DEFAULT app.uuidv7(),
  section_id uuid NOT NULL,
  author_person_id uuid NOT NULL,
  body text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (id)
);
CREATE INDEX __TABLE___section_idx ON __SCHEMA__.__TABLE__ (section_id, created_at, id);
CREATE INDEX __TABLE___author_idx ON __SCHEMA__.__TABLE__ (author_person_id, id);
COMMENT ON COLUMN __SCHEMA__.__TABLE__.id IS 'class=internal';
COMMENT ON COLUMN __SCHEMA__.__TABLE__.section_id IS 'class=internal';
COMMENT ON COLUMN __SCHEMA__.__TABLE__.author_person_id IS 'class=internal';
COMMENT ON COLUMN __SCHEMA__.__TABLE__.body IS 'class=pii';
COMMENT ON COLUMN __SCHEMA__.__TABLE__.created_at IS 'class=internal';

ALTER TABLE __SCHEMA__.__TABLE__ ENABLE ROW LEVEL SECURITY;
ALTER TABLE __SCHEMA__.__TABLE__ FORCE ROW LEVEL SECURITY;
CREATE POLICY section_select ON __SCHEMA__.__TABLE__ FOR SELECT TO app_api
  USING (   section_id = ANY ((SELECT array_agg(s.section_id) FROM app.scope_sections s)::uuid[])
         OR author_person_id = ANY ((SELECT array_agg(s.student_id) FROM app.scope_students s)::uuid[]));
CREATE POLICY own_insert ON __SCHEMA__.__TABLE__ FOR INSERT TO app_api
  WITH CHECK (author_person_id = (SELECT app.person_id())
              AND section_id = ANY ((SELECT array_agg(s.section_id) FROM app.scope_sections s)::uuid[]));
CREATE POLICY hq_select ON __SCHEMA__.__TABLE__ FOR SELECT TO app_api_hq
  USING ((SELECT app.scope_all()));

-- migration-safety: allow GRANT -- reason: exact grants of the manifest entry; members insert their own rows, app_api_hq reads with all-tenant scope
GRANT SELECT, INSERT (section_id, author_person_id, body) ON __SCHEMA__.__TABLE__ TO app_api;
GRANT SELECT ON __SCHEMA__.__TABLE__ TO app_api_hq;
