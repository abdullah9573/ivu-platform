import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

// Fixtures for the section scope (data model 2.19.1; Milestone 2 task 13).
// sis.section_memberships, sis.section_staff and app.scope_sections are
// migrated; tests that load memberships and rosters by hand in a scratch
// database (a copy of the migrated one) loosen the real tables there first,
// and build kind C tables from db/templates/section-scoped-table.sql.

/** A deterministic fake section id for fixture number `n`. */
export function fixtureSectionId(n: number): string {
  return `01920000-0000-7000-8000-${n.toString(16).padStart(12, '0')}`;
}

/**
 * Lets a scratch database load section memberships and roster rows without
 * offerings, sections or course enrollments: their foreign keys are dropped
 * and the course enrollment gets a default. The policies, the scope view and
 * the grants stay as migrated. Run as app_migrator in a scratch database
 * only, never in `ivu`; FORCE binds the owner too, so a test loads its rows
 * between `NO FORCE` and `FORCE` (app roles have no write grant).
 */
export const SECTION_SCOPE_FIXTURE_SQL = `
  ALTER TABLE sis.section_memberships
    DROP CONSTRAINT section_memberships_course_enrollment_fk,
    DROP CONSTRAINT section_memberships_section_id_fkey,
    ALTER COLUMN course_enrollment_id SET DEFAULT pg_catalog.gen_random_uuid();
  ALTER TABLE sis.section_staff DROP CONSTRAINT section_staff_section_id_fkey;
`;

/** The section-scoped table template (db/templates/section-scoped-table.sql). */
export const SECTION_TABLE_TEMPLATE = fileURLToPath(
  new URL('../../../../db/templates/section-scoped-table.sql', import.meta.url),
);

/** Renders the template for one schema and table. */
export async function renderSectionTableTemplate(schema: string, table: string): Promise<string> {
  const template = await readFile(SECTION_TABLE_TEMPLATE, 'utf8');
  return template.replaceAll('__SCHEMA__', schema).replaceAll('__TABLE__', table);
}
