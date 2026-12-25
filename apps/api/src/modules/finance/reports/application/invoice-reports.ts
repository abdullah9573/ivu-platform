import type { FinanceReportQuery } from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import type { ContextTransaction } from '../../../../platform/index.js';
import { MAX_REPORT_ROWS } from '../domain/report-csv.js';
import { AGEING_BUCKETS, ageInvoice } from '../domain/ageing.js';
import { reportRefusal, type ComputedReport } from './report-common.js';

// The invoice and refund reports of one book (Milestone 1 task 66;
// CMS-FIN-06): receivables ageing (by installment due dates since Milestone
// 2 task 8), invoices and collections, and refunds.
// The rules of each report are described in reports.ts.

/** One invoice open at the end of the period, with its installments. */
interface OpenInvoice {
  person: string;
  currency: string;
  credited_minor: string;
  paid_minor: string;
  /** `[{ due, amount }]`: the plan's installments, or the total on its due date. */
  installments: { due: string; amount: string }[];
}

/** Each student's invoices open at the period's end, with their installments. */
async function receivablesAgeingRows(
  tx: ContextTransaction,
  tenantId: string,
  query: FinanceReportQuery,
  cap: number = MAX_REPORT_ROWS,
): Promise<OpenInvoice[]> {
  const result = await tx.execute<OpenInvoice>(
    sql`SELECT o.person, o.currency, o.credited_minor::text, o.paid_minor::text,
               o.installments
          FROM (SELECT i.bill_to_person_id::text AS person, i.currency, i.tenant_id, i.id,
                       -- As the receivable stood at the period's end (task 66
                       -- domain review): credit notes issued and money
                       -- allocated from payments dated by then, kept apart so
                       -- credits age against the latest installments (task 8).
                       (SELECT coalesce(sum(cl.amount_minor), 0)
                          FROM finance.credit_note_lines cl
                          JOIN finance.credit_notes c
                            ON c.tenant_id = cl.tenant_id AND c.id = cl.credit_note_id
                         WHERE cl.tenant_id = i.tenant_id AND cl.invoice_id = i.id
                           AND c.status = 'issued' AND c.issued_on <= ${query.periodTo}::date)
                       + (SELECT coalesce(sum(ct.tax_minor), 0)
                            FROM finance.credit_note_line_taxes ct
                            JOIN finance.credit_notes c
                              ON c.tenant_id = ct.tenant_id AND c.id = ct.credit_note_id
                           WHERE ct.tenant_id = i.tenant_id AND c.invoice_id = i.id
                             AND c.status = 'issued' AND c.issued_on <= ${query.periodTo}::date)
                         AS credited_minor,
                       (SELECT coalesce(sum(al.amount_minor), 0)
                          FROM finance.payment_allocations al
                          JOIN finance.payments p
                            ON p.tenant_id = al.tenant_id AND p.id = al.payment_id
                         WHERE al.tenant_id = i.tenant_id AND al.invoice_id = i.id
                           AND p.payment_date <= ${query.periodTo}::date) AS paid_minor,
                       -- Ageing by installment due dates (task 8): amounts as
                       -- text, so no minor unit passes through a JSON number.
                       coalesce(
                         (SELECT json_agg(json_build_object('due', s.due_on::text,
                                                            'amount', s.amount_minor::text)
                                          ORDER BY s.installment_no)
                            FROM finance.invoice_installments s
                           WHERE s.tenant_id = i.tenant_id AND s.invoice_id = i.id),
                         json_build_array(json_build_object(
                           'due', i.due_on::text,
                           'amount', finance.invoice_total_minor(i.tenant_id, i.id)::text)))
                         AS installments
                  FROM finance.invoices i
                 WHERE i.tenant_id = ${tenantId}::uuid AND i.status = 'issued'
                   AND i.issued_on <= ${query.periodTo}::date) o
         WHERE finance.invoice_total_minor(o.tenant_id, o.id) - o.credited_minor - o.paid_minor > 0
         ORDER BY o.person, o.currency
         LIMIT ${cap * 10 + 1}`,
  );
  return result.rows;
}

/** The receivables_ageing report (see reports.ts). */
export async function receivablesAgeing(
  tx: ContextTransaction,
  tenantId: string,
  query: FinanceReportQuery,
  cap: number = MAX_REPORT_ROWS,
): Promise<ComputedReport> {
  const found = await receivablesAgeingRows(tx, tenantId, query, cap);
  if (found.length > cap * 10) throw reportRefusal('finance.report_too_large');
  const byStudent = new Map<string, bigint[]>();
  for (const row of found) {
    const key = `${row.person}|${row.currency}`;
    const buckets = byStudent.get(key) ?? AGEING_BUCKETS.map(() => 0n);
    const aged = ageInvoice(
      row.installments.map((item) => ({ dueOn: item.due, amountMinor: BigInt(item.amount) })),
      { creditedMinor: BigInt(row.credited_minor), paidMinor: BigInt(row.paid_minor) },
      query.periodTo,
    );
    aged.forEach((value, index) => {
      buckets[index]! += value;
    });
    byStudent.set(key, buckets);
  }
  const rows = [...byStudent].map(([key, buckets]) => {
    const [person, currency] = key.split('|') as [string, string];
    const total = buckets.reduce((sum, value) => sum + value, 0n);
    return [person, currency, ...buckets.map((value) => value.toString()), total.toString()];
  });
  return {
    columns: [
      'student_person_id',
      'currency',
      ...AGEING_BUCKETS.map((bucket) => `${bucket}_minor`),
      'total_minor',
    ],
    rows,
    subjectCount: new Set(rows.map((row) => row[0])).size,
  };
}

/** Issued and collected totals of one franchise, intake and currency. */
interface CollectedRow {
  franchise: string;
  intake: string | null;
  currency: string;
  invoice_count: number;
  issued_minor: string;
  collected_minor: string;
}

/** The issued invoices and collections per franchise, intake and currency. */
async function invoicesCollectedRows(
  tx: ContextTransaction,
  tenantId: string,
  query: FinanceReportQuery,
  cap: number = MAX_REPORT_ROWS,
): Promise<CollectedRow[]> {
  const result = await tx.execute<CollectedRow>(
    sql`WITH inv AS (
          SELECT i.tenant_id, i.id, i.currency, i.issued_on,
                 CASE WHEN i.tenant_id = app.hq_tenant_id() THEN i.fee_tenant_id
                      ELSE i.tenant_id END AS franchise,
                 -- The intake copied onto the line (task 8); the fee item
                 -- only for lines written before the copy.
                 (SELECT min(coalesce(l.intake_id, fi.intake_id)::text)
                    FROM finance.invoice_lines l
                    LEFT JOIN finance.fee_items fi
                      ON fi.tenant_id = l.fee_tenant_id AND fi.id = l.fee_item_id
                   WHERE l.tenant_id = i.tenant_id AND l.invoice_id = i.id
                     AND l.fee_kind = 'tuition') AS intake
            FROM finance.invoices i
           WHERE i.tenant_id = ${tenantId}::uuid AND i.status = 'issued'
        ), collected AS (
          SELECT a.invoice_id, sum(a.amount_minor) AS minor
            FROM finance.payment_allocations a
            JOIN finance.payments p ON p.tenant_id = a.tenant_id AND p.id = a.payment_id
           WHERE a.tenant_id = ${tenantId}::uuid
             AND p.payment_date BETWEEN ${query.periodFrom}::date AND ${query.periodTo}::date
           GROUP BY a.invoice_id
        )
        SELECT inv.franchise::text AS franchise, inv.intake, inv.currency,
               (count(*) FILTER (WHERE inv.issued_on BETWEEN ${query.periodFrom}::date
                                                         AND ${query.periodTo}::date))::integer
                 AS invoice_count,
               coalesce(sum(finance.invoice_total_minor(inv.tenant_id, inv.id))
                          FILTER (WHERE inv.issued_on BETWEEN ${query.periodFrom}::date
                                                          AND ${query.periodTo}::date), 0)::text
                 AS issued_minor,
               coalesce(sum(c.minor), 0)::text AS collected_minor
          FROM inv LEFT JOIN collected c ON c.invoice_id = inv.id
         WHERE inv.issued_on BETWEEN ${query.periodFrom}::date AND ${query.periodTo}::date
            OR c.minor IS NOT NULL
         GROUP BY inv.franchise, inv.intake, inv.currency
         ORDER BY inv.franchise, inv.intake NULLS FIRST, inv.currency
         LIMIT ${cap + 1}`,
  );
  return result.rows;
}

/** The invoices_collected report (see reports.ts). */
export async function invoicesCollected(
  tx: ContextTransaction,
  tenantId: string,
  query: FinanceReportQuery,
  cap: number = MAX_REPORT_ROWS,
): Promise<ComputedReport> {
  const found = await invoicesCollectedRows(tx, tenantId, query, cap);
  return {
    columns: [
      'franchise_tenant_id',
      'intake_id',
      'currency',
      'invoice_count',
      'issued_minor',
      'collected_minor',
    ],
    rows: found.map((row) => [
      row.franchise,
      row.intake ?? '',
      row.currency,
      String(row.invoice_count),
      row.issued_minor,
      row.collected_minor,
    ]),
    subjectCount: 0,
  };
}

/** The refunds report (see reports.ts). */
export async function refunds(
  tx: ContextTransaction,
  tenantId: string,
  query: FinanceReportQuery,
  cap: number = MAX_REPORT_ROWS,
): Promise<ComputedReport> {
  const result = await tx.execute<{
    reason_code: string;
    currency: string;
    refund_count: number;
    refunded_minor: string;
  }>(
    sql`SELECT f.reason_code, f.currency, count(DISTINCT f.id)::integer AS refund_count,
               coalesce(-sum(l.amount_minor), 0)::text AS refunded_minor
          FROM finance.refunds f
          JOIN finance.journal_entries e
            ON e.tenant_id = f.tenant_id AND e.id = f.journal_entry_id
          JOIN finance.journal_lines l ON l.tenant_id = e.tenant_id AND l.entry_id = e.id
          JOIN finance.ledger_accounts a ON a.tenant_id = l.tenant_id AND a.id = l.account_id
         WHERE f.tenant_id = ${tenantId}::uuid AND f.status = 'succeeded'
           AND a.code LIKE 'provider\\_clearing.%'
           AND e.effective_on BETWEEN ${query.periodFrom}::date AND ${query.periodTo}::date
         GROUP BY f.reason_code, f.currency
         ORDER BY f.currency, f.reason_code
         LIMIT ${cap + 1}`,
  );
  return {
    columns: ['reason_code', 'currency', 'refund_count', 'refunded_minor'],
    rows: result.rows.map((row) => [
      row.reason_code,
      row.currency,
      String(row.refund_count),
      row.refunded_minor,
    ]),
    subjectCount: 0,
  };
}
