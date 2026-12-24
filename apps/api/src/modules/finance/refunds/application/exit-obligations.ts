import type { ExitRefundObligations } from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import {
  withTransactionContext,
  type Database,
  type TransactionContext,
} from '../../../../platform/index.js';

// The refund obligations of an ended franchise's own book, for its exit case
// (Milestone 1 task 51; SRS FMS-10 "reconcile funds", "exit simulation
// preserves ... refund obligations"; CMS-FIN-03; task 54 rules). Under the
// franchise-closed rule (reason `franchise_closed`) everything paid is
// refundable, up to what the payment still holds; so a payment's remaining
// amount is what it captured less its refunds that succeeded or are still
// in flight (requested, approved, sent). Refunds themselves are requested and
// approved through the task 54 routes; the exit waits only until none is in
// flight. Read in the caller's scope under the finance policies (kind T),
// in finance's own transaction (D9); money stays exact (bigint summed as
// numeric, strings of minor units, D5).

/** The open refund obligations of `tenantId`'s own book. */
export async function readExitRefundObligations(
  db: Database,
  context: TransactionContext,
  tenantId: string,
): Promise<ExitRefundObligations> {
  return withTransactionContext(db, context, async (tx) => {
    const counts = await tx.execute<{ in_flight: number; pending: number }>(
      sql`SELECT (SELECT count(*) FROM finance.refunds r
                   WHERE r.tenant_id = ${tenantId}::uuid
                     AND r.status IN ('requested', 'approved', 'sent'))::integer AS in_flight,
                 (SELECT count(*) FROM finance.payments p
                   WHERE p.tenant_id = ${tenantId}::uuid AND p.status = 'pending')::integer
                   AS pending`,
    );
    const payments = await tx.execute<{
      payment_id: string;
      currency: string;
      paid_minor: string;
      refunded_minor: string;
      remaining_minor: string;
    }>(
      sql`WITH paid AS (
            SELECT p.id, p.currency, p.amount_minor::numeric AS paid,
                   COALESCE((SELECT sum(r.amount_minor) FROM finance.refunds r
                              WHERE r.tenant_id = p.tenant_id AND r.payment_id = p.id
                                AND r.status IN ('requested', 'approved', 'sent', 'succeeded')),
                            0)::numeric AS refunded
              FROM finance.payments p
             WHERE p.tenant_id = ${tenantId}::uuid AND p.status = 'succeeded')
          SELECT id::text AS payment_id, currency, paid::text AS paid_minor,
                 refunded::text AS refunded_minor, (paid - refunded)::text AS remaining_minor
            FROM paid
           WHERE paid > refunded
           ORDER BY id
           LIMIT 201`,
    );
    return {
      refundsInFlight: counts.rows[0]?.in_flight ?? 0,
      paymentsPending: counts.rows[0]?.pending ?? 0,
      paymentsTruncated: payments.rows.length > 200,
      payments: payments.rows.slice(0, 200).map((row) => ({
        paymentId: row.payment_id,
        currency: row.currency,
        paidMinor: row.paid_minor,
        refundedMinor: row.refunded_minor,
        remainingMinor: row.remaining_minor,
      })),
    };
  });
}
