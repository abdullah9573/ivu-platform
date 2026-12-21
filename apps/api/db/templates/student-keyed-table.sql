-- Template: student-keyed academic tables (kind S) and mixed tenant and
-- student tables (kind M), database design D2, D4, DM-6; Milestone 1 task 8.
-- Copy into a pre-deploy migration and replace __SCHEMA__, __STUDENT_TABLE__
-- and __MIXED_TABLE__. Not run by the migration runner; integration tests
-- (platform/db/tenancy/student-table-template.int.spec.ts and the Q-10 load
-- test, academic-rls.load.spec.ts) render it, run it and check it with the
-- database checks and the student-scope mode of the cross-tenant kit.
--
-- Needs app.scope_students (02 D4), which the sis module creates together
-- with sis.student_tenant_links; until then the tests create both as
-- fixtures (platform/db/testing/academic-fixtures.ts).
--
-- Rules shown here:
-- - The academic policy is the D4 fallback chosen after the Q-10 load test
--   (decision log 2026-12-21): the in-scope students are built once per
--   statement as an array (an InitPlan over app.scope_students), and the
--   row test is "student_id = ANY (array)". PostgreSQL can use that as an
--   index condition, so a read costs what is in scope, not the table size.
--   The first D4 form, "student_id IN (SELECT ... app.scope_students)",
--   stays a hashed SubPlan inside a policy and scans the whole table
--   (apps/api/db/explain/academic-rls-load.md). Never write that form.
-- - The ::uuid[] cast keeps "= ANY (array)"; array_agg over no rows gives
--   NULL, and "= ANY (NULL)" is never true, so an empty scope sees nothing
--   (fails closed).
-- - Kind S: an index leading with student_id (UNIQUE (student_id, id)).
--   App roles only read; writes go through SECURITY DEFINER functions or
--   the named writer roles (02 D4 "Write policies", D17).
-- - Keys never change: id, student_id and delivering_tenant_id (history,
--   AGENTS.md section 4) never appear in an UPDATE grant, column-level or
--   whole-table. A module that grants UPDATE on a kind S table to any role
--   adds a BEFORE UPDATE trigger that refuses a change of these columns.
--   The kind M table carries app.refuse_tenant_key_change() (SEC-2).
-- - Kind M (DM-6): a row with a student is reachable only through the
--   academic scope, never through tenant_id alone; a row without a student
--   is reachable through tenant_id.
-- - RLS ENABLE and FORCE; per-command policies (never FOR ALL), each TO a
--   named role; app_api_hq reads only with all-tenant scope (D3).
-- - A manifest entry in platform/db/checks/rls-manifest.ts with kind S
--   (scopeColumns ['student_id']) or M (['tenant_id', 'student_id']).

CREATE TABLE __SCHEMA__.__STUDENT_TABLE__ (
  id uuid NOT NULL DEFAULT app.uuidv7(),
  student_id uuid NOT NULL,
  delivering_tenant_id uuid NOT NULL,
  status text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (id),
  UNIQUE (student_id, id)
);
COMMENT ON COLUMN __SCHEMA__.__STUDENT_TABLE__.id IS 'class=internal';
COMMENT ON COLUMN __SCHEMA__.__STUDENT_TABLE__.student_id IS 'class=internal';
COMMENT ON COLUMN __SCHEMA__.__STUDENT_TABLE__.delivering_tenant_id IS 'class=internal';
COMMENT ON COLUMN __SCHEMA__.__STUDENT_TABLE__.status IS 'class=internal';
COMMENT ON COLUMN __SCHEMA__.__STUDENT_TABLE__.created_at IS 'class=internal';

CREATE TABLE __SCHEMA__.__MIXED_TABLE__ (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT app.uuidv7(),
  student_id uuid,
  purpose text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id)
);
-- The student branch of the policy needs an index leading with student_id.
CREATE INDEX __MIXED_TABLE___student_idx ON __SCHEMA__.__MIXED_TABLE__ (student_id, id);
COMMENT ON COLUMN __SCHEMA__.__MIXED_TABLE__.tenant_id IS 'class=internal';
COMMENT ON COLUMN __SCHEMA__.__MIXED_TABLE__.id IS 'class=internal';
COMMENT ON COLUMN __SCHEMA__.__MIXED_TABLE__.student_id IS 'class=internal';
COMMENT ON COLUMN __SCHEMA__.__MIXED_TABLE__.purpose IS 'class=internal';
COMMENT ON COLUMN __SCHEMA__.__MIXED_TABLE__.created_at IS 'class=internal';

ALTER TABLE __SCHEMA__.__STUDENT_TABLE__ ENABLE ROW LEVEL SECURITY;
ALTER TABLE __SCHEMA__.__STUDENT_TABLE__ FORCE ROW LEVEL SECURITY;
CREATE POLICY academic_select ON __SCHEMA__.__STUDENT_TABLE__ FOR SELECT TO app_api
  USING (student_id = ANY ((SELECT array_agg(s.student_id) FROM app.scope_students s)::uuid[]));
CREATE POLICY hq_select ON __SCHEMA__.__STUDENT_TABLE__ FOR SELECT TO app_api_hq
  USING ((SELECT app.scope_all()));

ALTER TABLE __SCHEMA__.__MIXED_TABLE__ ENABLE ROW LEVEL SECURITY;
ALTER TABLE __SCHEMA__.__MIXED_TABLE__ FORCE ROW LEVEL SECURITY;
CREATE POLICY m_select ON __SCHEMA__.__MIXED_TABLE__ FOR SELECT TO app_api
  USING (   (student_id IS NULL AND tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]))
         OR  student_id = ANY ((SELECT array_agg(s.student_id) FROM app.scope_students s)::uuid[]));
CREATE POLICY hq_select ON __SCHEMA__.__MIXED_TABLE__ FOR SELECT TO app_api_hq
  USING ((SELECT app.scope_all()));

CREATE TRIGGER keep_tenant_key BEFORE UPDATE ON __SCHEMA__.__MIXED_TABLE__
  FOR EACH ROW EXECUTE FUNCTION app.refuse_tenant_key_change();

-- migration-safety: allow GRANT -- reason: exact grants of the manifest entries; app roles only read kind S and M rows here (02 D4 write policies)
GRANT SELECT ON __SCHEMA__.__STUDENT_TABLE__, __SCHEMA__.__MIXED_TABLE__ TO app_api, app_api_hq;
