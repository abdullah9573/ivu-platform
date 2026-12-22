import { randomUUID } from 'node:crypto';
import { MIGRATOR_ROLE } from '../roles.js';
import { connect, type TestDatabase } from './test-database.js';

/** The fixture program EX-CERT v2 (apps/api/refdata/fixtures/curriculum.json). */
export const FIXTURE_PROGRAM_VERSION = '019b2a01-0000-7000-8000-000000000412';

/**
 * Test-only: a catalog entry published now for `tenantId` (Milestone 1 task
 * 22), written as the table owner past the guard trigger, as a repair would
 * be, for tests that need a lead to name one of its franchise's published
 * entries (task 23) without the gate and the academic structure. FORCE binds
 * the owner too, so the table is unforced for this one transaction only.
 * The intake, authorization and actors are made-up ids (loose references).
 */
export async function publishedCatalogEntry(
  database: TestDatabase,
  tenantId: string,
  countryCode = 'XA',
): Promise<string> {
  const id = randomUUID();
  const client = await connect(MIGRATOR_ROLE, database);
  try {
    await client.query('BEGIN');
    await client.query('ALTER TABLE admissions.catalog_entries NO FORCE ROW LEVEL SECURITY');
    await client.query(
      `INSERT INTO admissions.catalog_entries (tenant_id, id, program_version_id, intake_id,
         country_code, delivery_mode, published_from, status, program_authorization_id,
         created_by, published_by, published_at)
       VALUES ($1, $2, $3, $4, $5, 'online', '2020-01-01T00:00:00Z', 'published', $6, $7, $8,
               now())`,
      [
        tenantId,
        id,
        FIXTURE_PROGRAM_VERSION,
        randomUUID(),
        countryCode,
        randomUUID(),
        randomUUID(),
        randomUUID(),
      ],
    );
    await client.query('ALTER TABLE admissions.catalog_entries FORCE ROW LEVEL SECURITY');
    await client.query('COMMIT');
    return id;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    await client.end();
  }
}
