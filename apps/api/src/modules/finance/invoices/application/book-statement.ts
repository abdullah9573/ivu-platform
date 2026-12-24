import { sql, type SQL } from 'drizzle-orm';
import {
  withTransactionContext,
  type Database,
  type TransactionContext,
} from '../../../../platform/index.js';

// A book's monthly statement for the franchise dashboard (Milestone 1 task
// 34; SRS OPS-01 "fees", CMS-FIN-06 figures; database design D5, D6, D7).
// Totals per currency of one tenant's own book, read in the caller's scope
// under the finance policies (kind T): issued invoices and issued credit
// notes by their document date, succeeded payments and succeeded refunds
// (task 54) by their payment and refund dates,
// all civil dates in the book's zone. Totals are derived from the lines and
// taxes (no stored total, data model 2.11) and summed in the database as
// numeric, so they stay exact past 2^53 and reach the client as a string
// of digits (D5). Reads only `finance`: its own transaction (D9).

/** One currency's totals, in minor units. */
export interface BookStatementTotal {
  readonly currency: string;
  readonly invoicedMinor: string;
  readonly creditedMinor: string;
  readonly collectedMinor: string;
  readonly refundedMinor: string;
}

/** The statement query; split out only for the function size rule (SIZE-1). */
function bookStatementQuery(
  tenantId: string,
  period: { readonly from: string; readonly to: string },
): SQL {
  return sql`WITH invoiced AS (
            SELECT i.currency,
                   (SELECT coalesce(sum(l.amount_minor), 0) FROM finance.invoice_lines l
                     WHERE l.tenant_id = i.tenant_id AND l.invoice_id = i.id)
                 + (SELECT coalesce(sum(t.tax_minor), 0) FROM finance.invoice_line_taxes t
                     WHERE t.tenant_id = i.tenant_id AND t.invoice_id = i.id) AS amount
              FROM finance.invoices i
             WHERE i.tenant_id = ${tenantId}::uuid AND i.status = 'issued'
               AND i.issued_on >= ${period.from}::date AND i.issued_on < ${period.to}::date
          ), credited AS (
            SELECT i.currency,
                   (SELECT coalesce(sum(l.amount_minor), 0) FROM finance.credit_note_lines l
                     WHERE l.tenant_id = c.tenant_id AND l.credit_note_id = c.id)
                 + (SELECT coalesce(sum(t.tax_minor), 0) FROM finance.credit_note_line_taxes t
                     WHERE t.tenant_id = c.tenant_id AND t.credit_note_id = c.id) AS amount
              FROM finance.credit_notes c
              JOIN finance.invoices i ON i.tenant_id = c.tenant_id AND i.id = c.invoice_id
             WHERE c.tenant_id = ${tenantId}::uuid AND c.status = 'issued'
               AND c.issued_on >= ${period.from}::date AND c.issued_on < ${period.to}::date
          ), collected AS (
            SELECT p.currency, p.amount_minor AS amount
              FROM finance.payments p
             WHERE p.tenant_id = ${tenantId}::uuid AND p.status = 'succeeded'
               AND p.payment_date >= ${period.from}::date AND p.payment_date < ${period.to}::date
          ), refunded AS (
            SELECT r.currency, r.amount_minor AS amount
              FROM finance.refunds r
             WHERE r.tenant_id = ${tenantId}::uuid AND r.status = 'succeeded'
               AND r.refund_date >= ${period.from}::date AND r.refund_date < ${period.to}::date
          ), amounts AS (
            SELECT currency, amount::numeric AS invoiced, 0::numeric AS credited,
                   0::numeric AS collected, 0::numeric AS refunded FROM invoiced
            UNION ALL
            SELECT currency, 0, amount::numeric, 0, 0 FROM credited
            UNION ALL
            SELECT currency, 0, 0, amount::numeric, 0 FROM collected
            UNION ALL
            SELECT currency, 0, 0, 0, amount::numeric FROM refunded
          )
          SELECT currency, sum(invoiced)::text AS invoiced_minor,
                 sum(credited)::text AS credited_minor, sum(collected)::text AS collected_minor,
                 sum(refunded)::text AS refunded_minor
            FROM amounts
           GROUP BY currency
           ORDER BY currency
           LIMIT 20`;
}

/**
 * The totals of `tenantId`'s own book for the civil dates from `from` up to
 * (not including) `to`, one entry per currency with any amount, ordered by
 * currency. `context` is the caller's scope; another tenant's book is never
 * read.
 */
export async function readBookStatement(
  db: Database,
  context: TransactionContext,
  tenantId: string,
  period: { readonly from: string; readonly to: string },
): Promise<BookStatementTotal[]> {
  return withTransactionContext(db, context, async (tx) => {
    const result = await tx.execute<{
      currency: string;
      invoiced_minor: string;
      credited_minor: string;
      collected_minor: string;
      refunded_minor: string;
    }>(bookStatementQuery(tenantId, period));
    return result.rows.map((row) => ({
      currency: row.currency,
      invoicedMinor: row.invoiced_minor,
      creditedMinor: row.credited_minor,
      collectedMinor: row.collected_minor,
      refundedMinor: row.refunded_minor,
    }));
  });
}
