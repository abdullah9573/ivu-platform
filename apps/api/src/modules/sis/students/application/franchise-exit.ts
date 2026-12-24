import { sql } from 'drizzle-orm';
import {
  withTransactionContext,
  type Database,
  type TransactionContext,
} from '../../../../platform/index.js';

// Students leave an ended franchise (Milestone 1 task 51; SRS FMS-10,
// FMS-08, REG-06; migration 20261230500200). sis.end_franchise_student_links()
// (owner fn_sis_links, the only writer of the scope-defining links) checks
// the caller and the franchise's status again, opens a `teach_out` link to
// the successor (HQ) and closes every open link of the franchise and its
// centres, in one transaction; academic rows never change. Then each
// student's person links follow (core.link_student(), task 28), each in a
// core-only transaction (D9); the worker's repair task covers a call that
// fails here.

/**
 * Moves every student of an ended franchise to the teach-out successor (a
 * `teach_out` link opens, the franchise's links close); returns how many
 * students it moved (0 on a repeat).
 */
export async function endFranchiseStudentLinks(
  db: Database,
  context: TransactionContext,
  move: {
    readonly tenantId: string;
    /** The teach-out successor (HQ in the pilot, Decisions 18). */
    readonly successorTenantId: string;
    /** The active teach-out plan the move follows; null only without students. */
    readonly teachOutPlanId: string | null;
    readonly correlationId: string | undefined;
  },
): Promise<number> {
  const students = await withTransactionContext(db, context, async (tx) => {
    const result = await tx.execute<{ moved_student_id: string }>(
      sql`SELECT m.moved_student_id::text
            FROM sis.end_franchise_student_links(${move.tenantId}::uuid,
                                                 ${move.successorTenantId}::uuid,
                                                 ${move.teachOutPlanId}::uuid,
                                                 ${move.correlationId ?? null}::uuid) m`,
    );
    return result.rows.map((row) => row.moved_student_id);
  });
  for (const studentId of students) {
    await withTransactionContext(db, context, (tx) =>
      tx.execute(sql`SELECT core.link_student(${studentId}::uuid)`),
    );
  }
  return students.length;
}
