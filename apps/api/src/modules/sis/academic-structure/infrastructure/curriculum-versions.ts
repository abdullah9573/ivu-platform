import { sql } from 'drizzle-orm';
import {
  withTransactionContext,
  type Database,
  type TransactionContext,
} from '../../../../platform/index.js';

// The curriculum facts an intake or an offering is checked against
// (Milestone 1 task 22; D9 loose references). Curriculum is kind R reference
// data with no module of its own yet, so sis reads its tables directly, in
// a transaction of its own (D9: never in the same transaction as a sis
// write), like the enrollment gate does (task 16).

/** A curriculum version's status, or undefined when the id names none. */
export type VersionStatus = 'approved' | 'retired' | undefined;

/** The status of a program version. */
export function programVersionStatus(
  db: Database,
  context: TransactionContext,
  programVersionId: string,
): Promise<VersionStatus> {
  return withTransactionContext(db, context, async (tx) => {
    const result = await tx.execute<{ status: 'approved' | 'retired' }>(
      sql`SELECT v.status FROM curriculum.program_versions v
           WHERE v.id = ${programVersionId}::uuid`,
    );
    return result.rows[0]?.status;
  });
}

/** The status of a course version. */
export function courseVersionStatus(
  db: Database,
  context: TransactionContext,
  courseVersionId: string,
): Promise<VersionStatus> {
  return withTransactionContext(db, context, async (tx) => {
    const result = await tx.execute<{ status: 'approved' | 'retired' }>(
      sql`SELECT v.status FROM curriculum.course_versions v
           WHERE v.id = ${courseVersionId}::uuid`,
    );
    return result.rows[0]?.status;
  });
}
