import type pg from 'pg';
import type { AlertSink } from '../../../../platform/index.js';

// The suspension review alert (Milestone 1 task 21; owner decision on PR
// #47 (e); Decision 12): a suspension whose review by a second HQ approver
// is still pending after 3 days raises an alert. The worker runs it as
// app_worker through core.overdue_suspension_reviews(), a definer that
// answers ids only; the alert carries the change id only (TOP-8).

/** The review period of a suspension (owner decision on PR #47 (e)). */
export const SUSPENSION_REVIEW_PERIOD = '3 days';

/** Alerts once per run for each suspension whose review is overdue; returns how many. */
export async function alertOnOverdueSuspensionReviews(
  pool: Pick<pg.Pool, 'query'>,
  alert: AlertSink,
): Promise<number> {
  const result = await pool.query<{ tenant_id: string; change_id: string }>(
    'SELECT o.tenant_id::text, o.change_id::text FROM core.overdue_suspension_reviews($1::interval) o',
    [SUSPENSION_REVIEW_PERIOD],
  );
  for (const row of result.rows) {
    alert({
      source: 'franchise',
      code: 'suspension-review-overdue',
      subject: row.change_id,
      message: `a suspension has waited more than ${SUSPENSION_REVIEW_PERIOD} for its review`,
    });
  }
  return result.rows.length;
}
