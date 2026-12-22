import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

// Fixtures for the academic scope (database design D4; Milestone 1 task 8).
// sis.student_tenant_links and app.scope_students arrive with the sis
// module; until then tests create them in a scratch database from here,
// as a subset of 02 D4 and 03 §2.7 (the columns the policies read), and
// build kind S and M tables from db/templates/student-keyed-table.sql.

/** A deterministic fake tenant id for fixture number `n`. */
export function fixtureTenantId(n: number): string {
  return `01900000-0000-7000-8000-${n.toString(16).padStart(12, '0')}`;
}

/** A deterministic fake student (person) id for fixture number `n`. */
export function fixtureStudentId(n: number): string {
  return `01910000-0000-7000-8000-${n.toString(16).padStart(12, '0')}`;
}

/**
 * The link table, its own RLS (franchise or self), and the D4 scope view,
 * as the sis module will create them. Run as app_migrator in a scratch
 * database; the `sis` schema exists since Milestone 1 task 22 (academic
 * structure), so the fixture only adds to it. FORCE binds the owner too, so a
 * test loads its rows between `NO FORCE` and `FORCE` (app roles have no
 * write grant here, 02 D4).
 */
export const STUDENT_SCOPE_FIXTURE_SQL = `
  CREATE SCHEMA IF NOT EXISTS sis;
  CREATE TABLE sis.student_tenant_links (
    student_id uuid NOT NULL, tenant_id uuid NOT NULL,
    valid_from timestamptz NOT NULL, valid_to timestamptz,
    PRIMARY KEY (student_id, tenant_id, valid_from));
  CREATE INDEX student_tenant_links_scope_idx
    ON sis.student_tenant_links (tenant_id, student_id) INCLUDE (valid_from, valid_to);
  COMMENT ON COLUMN sis.student_tenant_links.student_id IS 'class=internal';
  COMMENT ON COLUMN sis.student_tenant_links.tenant_id IS 'class=internal';
  COMMENT ON COLUMN sis.student_tenant_links.valid_from IS 'class=internal';
  COMMENT ON COLUMN sis.student_tenant_links.valid_to IS 'class=internal';

  CREATE VIEW app.scope_students WITH (security_invoker = true) AS
    SELECT (SELECT app.person_id()) AS student_id
     WHERE (SELECT app.person_id()) IS NOT NULL
    UNION ALL
    SELECT l.student_id
      FROM sis.student_tenant_links l
     WHERE l.tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
       AND l.valid_from <= now()
       AND (l.valid_to IS NULL OR l.valid_to > now());

  ALTER TABLE sis.student_tenant_links ENABLE ROW LEVEL SECURITY;
  ALTER TABLE sis.student_tenant_links FORCE ROW LEVEL SECURITY;
  CREATE POLICY links_select ON sis.student_tenant_links FOR SELECT TO app_api
    USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
           OR student_id = (SELECT app.person_id()));
  CREATE POLICY links_hq_select ON sis.student_tenant_links FOR SELECT TO app_api_hq
    USING ((SELECT app.scope_all()));

  GRANT USAGE ON SCHEMA sis TO app_api, app_api_hq;
  GRANT SELECT ON sis.student_tenant_links TO app_api, app_api_hq;
  GRANT SELECT ON app.scope_students TO app_api, app_api_hq;
`;

/** The student-keyed table template (db/templates/student-keyed-table.sql). */
export const STUDENT_TABLE_TEMPLATE = fileURLToPath(
  new URL('../../../../db/templates/student-keyed-table.sql', import.meta.url),
);

/** Renders the template for one schema with a kind S and a kind M table. */
export async function renderStudentTableTemplate(
  schema: string,
  studentTable: string,
  mixedTable: string,
): Promise<string> {
  const template = await readFile(STUDENT_TABLE_TEMPLATE, 'utf8');
  return template
    .replaceAll('__SCHEMA__', schema)
    .replaceAll('__STUDENT_TABLE__', studentTable)
    .replaceAll('__MIXED_TABLE__', mixedTable);
}
