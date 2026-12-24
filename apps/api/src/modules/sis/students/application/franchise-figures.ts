import { sql } from 'drizzle-orm';
import {
  withTransactionContext,
  type Database,
  type TransactionContext,
} from '../../../../platform/index.js';

// The franchise dashboard's student figures (Milestone 1 task 34; SRS
// OPS-01 "enrollment funnel, active learners", CMS-ADM-05). Counts only,
// read in the caller's own scope under the academic policy (D4): a
// franchise sees only the program enrollments made through it of students
// linked to it now, never one made through another franchise, so no count
// can tell it that a person studied elsewhere (task 25). HQ's record is not
// changed or copied. Reads only `sis`: its own transaction (D9).

/** The month and week to count, as civil dates in the franchise's zone (D7). */
export interface StudentFigureWindow {
  /** First day of the month. */
  readonly monthStart: string;
  /** First day of the next month (exclusive). */
  readonly monthEnd: string;
  /** Today. */
  readonly today: string;
  /** The day after the seven-day week that starts today (exclusive). */
  readonly weekEnd: string;
  /** The IANA zone the dates are in. */
  readonly timezone: string;
}

/** The franchise's student counts. */
export interface StudentFigures {
  /** Active enrollments made through the franchise. */
  readonly activeNow: number;
  /** Of the enrollments seen now, those that were active when the month began. */
  readonly activeAtMonthStart: number;
  /** Enrollments made through the franchise this month. */
  readonly enrolledThisMonth: number;
  /** Active enrollments whose program starts on a day of the week, per day. */
  readonly startsThisWeek: readonly { readonly date: string; readonly count: number }[];
}

/**
 * The student figures of one franchise. `context` is the caller's scope;
 * the counts keep to enrollments made through `tenantId` (the policy shows
 * them only while the student's link to it is current).
 */
export async function readStudentFigures(
  db: Database,
  context: TransactionContext,
  tenantId: string,
  window: StudentFigureWindow,
): Promise<StudentFigures> {
  return withTransactionContext(db, context, async (tx) => {
    const monthStart = sql`(${window.monthStart}::date::timestamp AT TIME ZONE ${window.timezone})`;
    const monthEnd = sql`(${window.monthEnd}::date::timestamp AT TIME ZONE ${window.timezone})`;
    const counts = await tx.execute<{
      active_now: number;
      active_at_start: number;
      enrolled_this_month: number;
    }>(
      // An enrollment's status when the month began is its latest timeline
      // entry before then (every enrollment starts active, task 28).
      sql`SELECT (count(*) FILTER (WHERE e.status = 'active'))::integer AS active_now,
                 (count(*) FILTER (
                    WHERE e.created_at < ${monthStart}
                      AND COALESCE((SELECT h.to_status FROM sis.status_history h
                                     WHERE h.student_id = e.student_id AND h.entity_id = e.id
                                       AND h.effective_at < ${monthStart}
                                     ORDER BY h.effective_at DESC, h.id DESC
                                     LIMIT 1), 'active') = 'active'))::integer
                   AS active_at_start,
                 (count(*) FILTER (WHERE e.created_at >= ${monthStart}
                                     AND e.created_at < ${monthEnd}))::integer
                   AS enrolled_this_month
            FROM sis.program_enrollments e
           WHERE e.enrolled_via_tenant_id = ${tenantId}::uuid`,
    );
    const starts = await tx.execute<{ started_on: string; count: number }>(
      sql`SELECT e.started_on::text AS started_on, count(*)::integer AS count
            FROM sis.program_enrollments e
           WHERE e.enrolled_via_tenant_id = ${tenantId}::uuid AND e.status = 'active'
             AND e.started_on >= ${window.today}::date AND e.started_on < ${window.weekEnd}::date
           GROUP BY e.started_on
           ORDER BY e.started_on`,
    );
    const row = counts.rows[0];
    return {
      activeNow: row?.active_now ?? 0,
      activeAtMonthStart: row?.active_at_start ?? 0,
      enrolledThisMonth: row?.enrolled_this_month ?? 0,
      startsThisWeek: starts.rows.map((start) => ({ date: start.started_on, count: start.count })),
    };
  });
}
