import { MIGRATOR_ROLE } from '../../platform/db/roles.js';
import { connect } from '../../platform/db/testing/test-database.js';
import type { PilotApp } from './pilot-app.js';

// Read-only checks of the CMS pilot journey (Milestone 1 task 68) that no
// route answers: how many student rows a person has, a payment's id, a
// generated letter's file. FORCE RLS binds the table owner too, so the read
// lifts FORCE inside a transaction that is always rolled back: nothing
// changes, and the journey itself only ever goes through the API.

/** Rows of `query` read as the owner of `tables`, in a transaction that is rolled back. */
export async function ownerRows<T extends Record<string, unknown>>(
  pilot: PilotApp,
  tables: readonly string[],
  query: string,
  params: readonly unknown[],
): Promise<T[]> {
  const client = await connect(MIGRATOR_ROLE, pilot.db);
  try {
    await client.query('BEGIN');
    for (const table of tables) {
      await client.query(`ALTER TABLE ${table} NO FORCE ROW LEVEL SECURITY`);
    }
    const result = await client.query<T>(query, [...params]);
    return result.rows;
  } finally {
    await client.query('ROLLBACK');
    await client.end();
  }
}

/** How many student rows the person has (a retried acceptance must not add one, CMS-ADM-05). */
export async function studentRows(pilot: PilotApp, personId: string): Promise<number> {
  const rows = await ownerRows<{ count: string }>(
    pilot,
    ['sis.students'],
    'SELECT count(*)::text AS count FROM sis.students WHERE student_id = $1',
    [personId],
  );
  return Number(rows[0]!.count);
}
