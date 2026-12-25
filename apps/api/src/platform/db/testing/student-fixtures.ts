import { randomInt, randomUUID } from 'node:crypto';
import { MIGRATOR_ROLE } from '../roles.js';
import { APP_DATABASE } from './postgres-container.js';
import { connect, type TestDatabase } from './test-database.js';

// Students for tests that bill or award them (Milestone 1 task 28b: a book
// bills only its own students). The only real way to create a student is
// the enrollment step of task 28 (`enrollAcceptedApplication()`), which
// needs a whole admitted application; finance tests need only the facts
// the billing check reads. So, in a scratch database only, the table owner
// writes a student record, a current link to the franchise and, when an
// intake is given, an active program enrollment through that franchise
// (the HQ book's rule). FORCE binds the owner too, so the rows are written
// between `NO FORCE` and `FORCE` in one transaction; never in `ivu`.

/** What makes a fake person a student of a franchise. */
export interface TestStudentFacts {
  /** The person (any fake id). */
  readonly personId: string;
  /** The franchise the student is linked to (and enrolled through). */
  readonly tenantId: string;
  /** An existing sis intake: adds an active program enrollment through the franchise. */
  readonly intakeId?: string;
  /** The program version of that enrollment. */
  readonly programVersionId?: string;
  /**
   * The enrollment's program authorization (a made-up id unless given): a
   * real one gives an invoice its award text at issue (Milestone 2 task 7).
   */
  readonly programAuthorizationId?: string;
  /** The tenant the student enrolled through; the linked franchise unless given. */
  readonly enrolledViaTenantId?: string;
  /** The link reason; `delivering` unless a test needs another. */
  readonly reason?: 'delivering' | 'successor' | 'teach_out' | 'exam_centre' | 'support_centre';
}

const TABLES = ['sis.students', 'sis.student_tenant_links', 'sis.program_enrollments'] as const;

/**
 * Makes `personId` a student linked to `tenantId` now (and enrolled through
 * it when an intake is given), as the table owner of a scratch database.
 * Repeating it for another franchise adds that link; the record is kept.
 */
export async function makeTestStudent(
  database: TestDatabase,
  facts: TestStudentFacts,
): Promise<void> {
  if (database === APP_DATABASE) throw new Error('test students only in a scratch database');
  const client = await connect(MIGRATOR_ROLE, database);
  try {
    await client.query('BEGIN');
    for (const table of TABLES) {
      await client.query(`ALTER TABLE ${table} NO FORCE ROW LEVEL SECURITY`);
    }
    await client.query(
      `INSERT INTO sis.students (student_id, student_number) VALUES ($1, $2)
         ON CONFLICT (student_id) DO NOTHING`,
      [facts.personId, `S${randomInt(0, 1_000_000_000).toString().padStart(9, '0')}`],
    );
    let sourceId: string = randomUUID();
    if (facts.intakeId !== undefined) {
      const enrolled = await client.query<{ id: string }>(
        `INSERT INTO sis.program_enrollments (student_id, program_version_id, intake_id,
                                              enrolled_via_tenant_id, application_id,
                                              program_authorization_id, started_on)
         VALUES ($1, $2, $3, $4, $5, $6, DATE '2027-01-01') RETURNING id::text`,
        [
          facts.personId,
          facts.programVersionId ?? randomUUID(),
          facts.intakeId,
          facts.enrolledViaTenantId ?? facts.tenantId,
          randomUUID(),
          facts.programAuthorizationId ?? randomUUID(),
        ],
      );
      sourceId = enrolled.rows[0]!.id;
    }
    await client.query(
      `INSERT INTO sis.student_tenant_links (student_id, tenant_id, valid_from, reason,
                                             source_type, source_id)
       VALUES ($1, $2, now() - interval '1 minute', $3, 'program_enrollment', $4)`,
      [facts.personId, facts.tenantId, facts.reason ?? 'delivering', sourceId],
    );
    for (const table of TABLES) await client.query(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    await client.end();
  }
}
