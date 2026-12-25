import { sql } from 'drizzle-orm';
import {
  getCorrelationId,
  withTransactionContext,
  type Database,
  type TransactionContext,
} from '../../../../platform/index.js';

// The admissions side of a franchise's exit (Milestone 2 task 10; SRS
// FMS-10, REG-06; decision log 2026-12-24, the task 51 and 52 follow-ups;
// migration 20270126000100). The exit's "move students" step calls it for
// the HQ operator, in an admissions transaction of its own (D9): every
// draft or published catalog entry of the franchise and its centres is
// withdrawn and every live application they handle moves to HQ, the
// teach-out successor, each with a timeline row, at most 500 per call; one
// a legal hold covers stays with it (SEC-08). What is left is counted, and
// the exit step is not stamped until nothing is. The database checks the
// caller again (core.caller_may_exit_franchise()). Safe to repeat.

/** What one close step changed. */
export interface FranchiseAdmissionsClosed {
  readonly entriesWithdrawn: number;
  readonly applicationsMoved: number;
  /**
   * Live applications still with the franchise: a legal hold covers their
   * person (SEC-08), or they were past this call's batch of 500.
   */
  readonly applicationsLeft: number;
}

/**
 * Withdraws an ended franchise's catalog entries and moves its live
 * applications to HQ. `context` is the exit operator's HQ context with the
 * franchise in scope.
 */
export async function closeEndedFranchiseAdmissions(
  db: Database,
  context: TransactionContext,
  tenantId: string,
): Promise<FranchiseAdmissionsClosed> {
  return withTransactionContext(db, context, async (tx) => {
    const result = await tx.execute<{
      entries_withdrawn: number;
      applications_moved: number;
      applications_left: number;
    }>(
      sql`SELECT c.entries_withdrawn, c.applications_moved, c.applications_left
            FROM admissions.close_ended_franchise_admissions(
                   ${tenantId}::uuid, ${getCorrelationId() ?? null}::uuid) c`,
    );
    const row = result.rows[0];
    return {
      entriesWithdrawn: Number(row?.entries_withdrawn ?? 0),
      applicationsMoved: Number(row?.applications_moved ?? 0),
      applicationsLeft: Number(row?.applications_left ?? 0),
    };
  });
}
