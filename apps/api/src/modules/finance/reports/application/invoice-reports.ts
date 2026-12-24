import type { FinanceReportQuery } from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import type { ContextTransaction } from '../../../../platform/index.js';
import { MAX_REPORT_ROWS } from '../domain/report-csv.js';
import { reportRefusal, type ComputedReport } from './report-common.js';

// The invoice and refund reports of one book (Milestone 1 task 66;
// CMS-FIN-06): receivables ageing, invoices and collections, and refunds.
// The rules of each report are described in reports.ts.

const AGEING_BUCKETS = [
  'current',
  'days_1_30',
  'days_31_60',
  'days_61_90',
  'days_over_90',
] as const;

function ageingBucket(daysPastDue: number): number {
  if (daysPastDue <= 0) return 0;
  if (daysPastDue <= 30) return 1;
  if (daysPastDue <= 60) return 2;
  if (daysPastDue <= 90) return 3;
  return 4;
}

/** One invoice open at the end of the period. */
interface OpenInvoice {
  person: string;
  currency: string;
  open_minor: string;
  days_past_due: number;
}

/** Each student's invoices open at the period's end, with their days past due. */
async function receivablesAgeingRows(
  tx: ContextTransaction,
  tenantId: string,
  query: FinanceReportQuery,
): Promise<OpenInvoice[]> {
  const result = await tx.execute<OpenInvoice>(
    sql`SELECT o.person, o.currency, o.open_minor::text, o.days_past_due
          FROM (SELECT i.bill_to_person_id::text AS person, i.currency,
                       -- Open at the period's end (task 66 domain review): the
                       -- total less credit notes issued and money allocated
                       -- from payments dated by then, as the receivable stood.
                       finance.invoice_total_minor(i.tenant_id, i.id)
                       - (SELECT coalesce(sum(cl.amount_minor), 0)
                            FROM finance.credit_note_lines cl
                            JOIN finance.credit_notes c
                              ON c.tenant_id = cl.tenant_id AND c.id = cl.credit_note_id
                           WHERE cl.tenant_id = i.tenant_id AND cl.invoice_id = i.id
                             AND c.status = 'issued' AND c.issued_on <= ${query.periodTo}::date)
                       - (SELECT coalesce(sum(ct.tax_minor), 0)
                            FROM finance.credit_note_line_taxes ct
                            JOIN finance.credit_notes c
                              ON c.tenant_id = ct.tenant_id AND c.id = ct.credit_note_id
                           WHERE ct.tenant_id = i.tenant_id AND c.invoice_id = i.id
                             AND c.status = 'issued' AND c.issued_on <= ${query.periodTo}::date)
                       - (SELECT coalesce(sum(al.amount_minor), 0)
                            FROM finance.payment_allocations al
                            JOIN finance.payments p
                              ON p.tenant_id = al.tenant_id AND p.id = al.payment_id
                           WHERE al.tenant_id = i.tenant_id AND al.invoice_id = i.id
                             AND p.payment_date <= ${query.periodTo}::date) AS open_minor,
                       (${query.periodTo}::date - i.due_on) AS days_past_due
                  FROM finance.invoices i
                 WHERE i.tenant_id = ${tenantId}::uuid AND i.status = 'issued'
                   AND i.issued_on <= ${query.periodTo}::date) o
         WHERE o.open_minor > 0
         ORDER BY o.person, o.currency
         LIMIT ${MAX_REPORT_ROWS * 10 + 1}`,
  );
  return result.rows;
}

/** The receivables_ageing report (see reports.ts). */
export async function receivablesAgeing(
  tx: ContextTransaction,
  tenantId: string,
  query: FinanceReportQuery,
): Promise<ComputedReport> {
  const found = await receivablesAgeingRows(tx, tenantId, query);
  if (found.length > MAX_REPORT_ROWS * 10) throw reportRefusal('finance.report_too_large');
  const byStudent = new Map<string, bigint[]>();
  for (const row of found) {
    const key = `${row.person}|${row.currency}`;
    const buckets = byStudent.get(key) ?? AGEING_BUCKETS.map(() => 0n);
    buckets[ageingBucket(Number(row.days_past_due))]! += BigInt(row.open_minor);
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
): Promise<CollectedRow[]> {
  const result = await tx.execute<CollectedRow>(
    sql`WITH inv AS (
          SELECT i.tenant_id, i.id, i.currency, i.issued_on,
                 CASE WHEN i.tenant_id = app.hq_tenant_id() THEN i.fee_tenant_id
                      ELSE i.tenant_id END AS franchise,
                 (SELECT min(fi.intake_id::text)
                    FROM finance.invoice_lines l
                    JOIN finance.fee_items fi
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
         LIMIT ${MAX_REPORT_ROWS + 1}`,
  );
  return result.rows;
}

/** The invoices_collected report (see reports.ts). */
export async function invoicesCollected(
  tx: ContextTransaction,
  tenantId: string,
  query: FinanceReportQuery,
): Promise<ComputedReport> {
  const found = await invoicesCollectedRows(tx, tenantId, query);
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
         LIMIT ${MAX_REPORT_ROWS + 1}`,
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
