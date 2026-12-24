import { sql } from 'drizzle-orm';
import {
  withTransactionContext,
  type Database,
  type TransactionContext,
} from '../../../../platform/index.js';

// The program enrollments an exited franchise delivered, for its
// offboarding export (Milestone 1 task 52; SRS TEN-09; migration
// 20261230800600). Since task 30 (migration 20261230900500) by the tenant
// serving each enrollment now: one that moved away keeps a row frozen at
// the transfer, never the receiving franchise's data. HQ keeps the
// authoritative record; this is a read in a sis transaction of its own
// (D9), checked again by the definer.

/** One enrollment row of the export: a count, or one enrollment. */
export interface OffboardingEnrollmentRow {
  readonly recordType: 'program_enrollment';
  readonly recordId: string | null;
  readonly status: string;
  /** The student number (per-record rows only, under a recorded lawful basis). */
  readonly code: string | null;
  readonly date: string | null;
  readonly endDate: string | null;
  readonly count: number;
  /** The student (per-record rows only), to count the people in the package. */
  readonly personId: string | null;
}

/**
 * The enrollments the franchise or its centres serve now, and those that
 * moved away from them (frozen at the transfer): counts per status, or (`detailed`, only under an approved export with a recorded
 * lawful basis) one row each with the student number.
 */
export async function offboardingExportEnrollments(
  db: Database,
  context: TransactionContext,
  tenantId: string,
  detailed: boolean,
): Promise<OffboardingEnrollmentRow[]> {
  return withTransactionContext(db, context, async (tx) => {
    const result = await tx.execute<{
      record_id: string | null;
      status: string;
      code: string | null;
      record_date: string | null;
      end_date: string | null;
      n: string;
      person_id: string | null;
    }>(
      sql`SELECT r.record_id::text, r.status, r.code, r.record_date::text, r.end_date::text,
                 r.n::text, r.person_id::text
            FROM sis.offboarding_export_rows_v2(${tenantId}::uuid, ${detailed}) r`,
    );
    return result.rows.map((row) => ({
      recordType: 'program_enrollment' as const,
      recordId: row.record_id,
      status: row.status,
      code: row.code,
      date: row.record_date,
      endDate: row.end_date,
      count: Number(row.n),
      personId: row.person_id,
    }));
  });
}
