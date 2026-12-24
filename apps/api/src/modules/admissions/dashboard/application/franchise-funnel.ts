import { sql } from 'drizzle-orm';
import {
  withTransactionContext,
  type Database,
  type TransactionContext,
} from '../../../../platform/index.js';

// The franchise dashboard's admissions figures (Milestone 1 task 34; SRS
// OPS-01 "enrollment funnel", OPS-02, CMS-ADM-02, CMS-ADM-04). Counts only,
// read in the caller's own scope under the admissions policies: the
// franchise's own leads (kind T), the submitted applications it handles
// (kind H; a withdrawn one leaves its view) and the offers on them. Nothing
// is compared across tenants, so a count never tells a franchise about
// another's lead or applicant (OPS-02). Reads only `admissions`: its own
// transaction (D9).

/** The month and week to count, as civil dates in the franchise's zone (D7). */
export interface FunnelWindow {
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
  /** The instant of the read (ISO 8601), the caller's one clock. */
  readonly asOf: string;
}

/** The franchise's admissions counts. */
export interface AdmissionsFunnel {
  /** Leads recorded this month. */
  readonly enquiries: number;
  /** Applications submitted this month that the franchise handles. */
  readonly applied: number;
  /** Offers issued this month for the franchise's applicants. */
  readonly offers: number;
  /** Open offers whose reply is due on a day of the week, per day. */
  readonly repliesDueThisWeek: readonly { readonly date: string; readonly count: number }[];
}

/**
 * The admissions funnel of one franchise. `context` is the caller's scope;
 * the counts keep to `tenantId`'s own leads, the applications it handles
 * and the offers issued for it.
 */
export async function readAdmissionsFunnel(
  db: Database,
  context: TransactionContext,
  tenantId: string,
  window: FunnelWindow,
): Promise<AdmissionsFunnel> {
  return withTransactionContext(db, context, async (tx) => {
    const zone = window.timezone;
    const monthStart = sql`(${window.monthStart}::date::timestamp AT TIME ZONE ${zone})`;
    const monthEnd = sql`(${window.monthEnd}::date::timestamp AT TIME ZONE ${zone})`;
    const counts = await tx.execute<{ enquiries: number; applied: number; offers: number }>(
      sql`SELECT
            (SELECT count(*) FROM admissions.leads l
              WHERE l.tenant_id = ${tenantId}::uuid
                AND l.created_at >= ${monthStart} AND l.created_at < ${monthEnd})::integer
              AS enquiries,
            (SELECT count(*) FROM admissions.applications a
              WHERE a.handling_tenant_id = ${tenantId}::uuid
                AND a.submitted_at >= ${monthStart} AND a.submitted_at < ${monthEnd})::integer
              AS applied,
            (SELECT count(*) FROM admissions.offers o
              WHERE o.issued_for_tenant_id = ${tenantId}::uuid
                AND o.issued_at >= ${monthStart} AND o.issued_at < ${monthEnd})::integer
              AS offers`,
    );
    const weekEnd = sql`(${window.weekEnd}::date::timestamp AT TIME ZONE ${zone})`;
    const replies = await tx.execute<{ due_on: string; count: number }>(
      sql`SELECT (o.expires_at AT TIME ZONE ${zone})::date::text AS due_on,
                 count(*)::integer AS count
            FROM admissions.offers o
           WHERE o.issued_for_tenant_id = ${tenantId}::uuid AND o.status = 'issued'
             -- Still open to a reply: not past its time, even if the sweep
             -- has not marked it expired yet.
             AND o.expires_at > ${window.asOf}::timestamptz AND o.expires_at < ${weekEnd}
           GROUP BY 1
           ORDER BY 1`,
    );
    const row = counts.rows[0];
    return {
      enquiries: row?.enquiries ?? 0,
      applied: row?.applied ?? 0,
      offers: row?.offers ?? 0,
      repliesDueThisWeek: replies.rows.map((reply) => ({ date: reply.due_on, count: reply.count })),
    };
  });
}
