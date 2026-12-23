import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

// Fixtures for the academic scope (database design D4; Milestone 1 task 8).
// sis.student_tenant_links and app.scope_students exist since Milestone 1
// task 28 (migration 20261225000100). Tests that load many links by hand in
// a scratch database (a copy of the migrated one) loosen the real table
// there first, and build kind S and M tables from
// db/templates/student-keyed-table.sql.

/** A deterministic fake tenant id for fixture number `n`. */
export function fixtureTenantId(n: number): string {
  return `01900000-0000-7000-8000-${n.toString(16).padStart(12, '0')}`;
}

/** A deterministic fake student (person) id for fixture number `n`. */
export function fixtureStudentId(n: number): string {
  return `01910000-0000-7000-8000-${n.toString(16).padStart(12, '0')}`;
}

/**
 * Lets a scratch database load student links by position, `(student_id,
 * tenant_id, valid_from, valid_to)`, without student records or sources:
 * the links' foreign key to sis.students is dropped and the reason and
 * source get defaults. The policies, the scope view and the grants stay as
 * migrated. Run as app_migrator in a scratch database only, never in `ivu`;
 * FORCE binds the owner too, so a test loads its rows between `NO FORCE`
 * and `FORCE` (app roles have no write grant, 02 D4).
 */
export const STUDENT_SCOPE_FIXTURE_SQL = `
  ALTER TABLE sis.student_tenant_links
    DROP CONSTRAINT student_tenant_links_student_id_fkey,
    ALTER COLUMN reason SET DEFAULT 'delivering',
    ALTER COLUMN source_type SET DEFAULT 'program_enrollment',
    ALTER COLUMN source_id SET DEFAULT pg_catalog.gen_random_uuid();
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
