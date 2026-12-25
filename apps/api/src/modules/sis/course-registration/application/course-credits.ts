import { NotFoundException } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import type pg from 'pg';
import {
  getCorrelationId,
  withTransactionContext,
  type Database,
  type TransactionContext,
} from '../../../../platform/index.js';
import { structureContext } from '../../academic-structure/application/structure-access.js';
import { logger, mapped, sqlStateOf } from './course-errors.js';
import type { RegistrarWrite } from './course-registration.js';

// Course registration's external credits, waitlist expiry and seat counts
// (Milestone 1 task 29; SRS CMS-SIS-03), split from course-registration.ts
// (size rule SIZE-1).

/** The program enrollment in the body is the path student's (404 otherwise). */
export async function assertProgramEnrollmentOf(
  db: Database,
  request: RegistrarWrite,
  studentId: string,
  programEnrollmentId: string,
): Promise<void> {
  const owner = await mapped(() =>
    withTransactionContext(db, structureContext(request.caller), async (tx) => {
      const result = await tx.execute<{ student_id: string }>(
        sql`SELECT f.student_id::text FROM sis.continuing_study_facts(${programEnrollmentId}::uuid) f`,
      );
      return result.rows[0]?.student_id;
    }),
  );
  if (owner !== studentId) throw new NotFoundException();
}

/**
 * Records the approved transfer credit of one application on the student
 * record (sis.external_credits; CMS-ADM-06, HEF-02, task 56's hand-over),
 * once per approved request; a no-op until the application is enrolled.
 * Called right after an enrollment is created and right after an approval
 * completes, each in a transaction of its own (D9); it never fails its
 * caller: an error is logged by code and the worker's repair copies it.
 */
export async function recordExternalCredits(
  db: Database,
  context: TransactionContext,
  applicationId: string,
): Promise<number | undefined> {
  try {
    return await withTransactionContext(db, context, async (tx) => {
      const result = await tx.execute<{ copied: number }>(
        sql`SELECT sis.record_external_credits(${applicationId}::uuid,
                                               ${getCorrelationId() ?? null}::uuid) AS copied`,
      );
      return result.rows[0]?.copied ?? 0;
    });
  } catch (error) {
    logger.warn(
      { code: 'sis.external_credits_deferred', sqlState: sqlStateOf(error).state },
      'External credit deferred to the worker',
    );
    return undefined;
  }
}

/** Approvals read per page of the worker's external-credit repair. */
const EXTERNAL_CREDIT_PAGE = 200;

/**
 * The worker's repair (every 15 minutes): one bounded run over the
 * completed approvals after a cursor, copying what a path missed. Returns
 * the next cursor, or null when the run reached the end (the next starts
 * over).
 */
export async function syncExternalCredits(
  pool: Pick<pg.Pool, 'query'>,
  after: string | null,
): Promise<string | null> {
  let cursor = after;
  for (let page = 0; page < 20; page += 1) {
    const result = await pool.query<{ last_decision_id: string | null; rows_read: number }>(
      `SELECT s.last_decision_id::text, s.rows_read
         FROM sis.sync_external_credits($1::uuid, $2::int) s`,
      [cursor, EXTERNAL_CREDIT_PAGE],
    );
    const row = result.rows[0];
    if (row === undefined || row.rows_read < EXTERNAL_CREDIT_PAGE) return null;
    cursor = row.last_decision_id;
  }
  return cursor;
}

/** Expires waitlist offers and places past their time; the worker's run (every 5 minutes). */
export async function expireWaitlistOffers(pool: Pick<pg.Pool, 'query'>): Promise<number> {
  const result = await pool.query<{ expired: number }>(
    'SELECT sis.expire_waitlist_offers(500) AS expired',
  );
  return result.rows[0]?.expired ?? 0;
}

/**
 * A franchise's active program enrollments, by the tenant that serves them
 * now (task 30: transfers in count, transfers out do not), for the
 * teach-out funding re-check (task 21: a rise above 20% opens a re-check).
 * A count only.
 */
export async function countCurrentEnrollments(
  pool: Pick<pg.Pool, 'query'>,
  tenantId: string,
): Promise<number> {
  const result = await pool.query<{ enrolled: number }>(
    'SELECT sis.current_serving_enrollment_count($1::uuid) AS enrolled',
    [tenantId],
  );
  return result.rows[0]?.enrolled ?? 0;
}
