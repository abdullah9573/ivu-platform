import { UnprocessableEntityException } from '@nestjs/common';
import type { FinanceReport, FinanceReportCode, FinanceReportQuery } from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import type { ContextTransaction, Database } from '../../../../platform/index.js';
import { financeRead, type FinanceCaller } from '../../shared/application/finance-access.js';
import { MAX_REPORT_DAYS, MAX_REPORT_ROWS, periodDays } from '../domain/report-csv.js';

// The pilot financial reports of one book (Milestone 1 task 66; CMS-FIN-06,
// OPS-01; database design D5, D6). Read-only, in the caller's own tenant
// scope, so a franchise's staff see only their own book: the figures of
// the students their franchise bills (task 28b). Every amount is computed
// as a bigint of minor units per currency and shown non-negative with its
// side in its own column (so no cell starts with `-`); rows hold IDs, codes
// and amounts, never a name or the bill-to details.
//
// - trial_balance (journal lines by accounting date): per account and
//   currency the opening balance before the period, the period's debits
//   and credits and the closing balance with their sides, per-student
//   accounts rolled up into one control row per kind, and one `total` row
//   per currency (debits equal credits in a balanced ledger).
// - receivables_ageing: each student's issued invoices open at the end of
//   the period (the total less credit notes issued and money allocated from
//   payments dated by then), by days past their due date then (current,
//   1-30, 31-60, 61-90, over 90). Its total equals the students'
//   receivable accounts at that day.
// - invoices_collected: per franchise (the book's, or on the HQ book the
//   franchise whose local tuition was billed), tuition intake and currency:
//   invoices issued in the period and their total, and the money allocated
//   to them from payments dated in the period.
// - refunds: succeeded refunds posted in the period, per reason and
//   currency, from their journal lines (money out of provider clearing).
// - deferred_revenue: the deferred tuition revenue balance per currency at
//   the end of the period, from journal lines.
// - unmatched_reconciliation: open queue items of posted or closed
//   reconciliation runs of statements ending in the period, per provider
//   account, currency and kind, with their net difference and its side.

/** One computed report. */
export interface ComputedReport {
  readonly columns: readonly string[];
  readonly rows: readonly (readonly string[])[];
  /** Distinct students named by the rows (receivables ageing only). */
  readonly subjectCount: number;
}

/** Thrown for a period or size a report refuses (422, fixed code). */
export function reportRefusal(
  code: 'finance.report_period_invalid' | 'finance.report_too_large',
): UnprocessableEntityException {
  return new UnprocessableEntityException({ code });
}

/** Refuses a period longer than a year. */
export function checkPeriod(query: FinanceReportQuery): void {
  const days = periodDays(query.periodFrom, query.periodTo);
  if (!(days >= 1 && days <= MAX_REPORT_DAYS)) throw reportRefusal('finance.report_period_invalid');
}

function abs(value: bigint): bigint {
  return value < 0n ? -value : value;
}

function side(value: bigint, positive: string, negative: string): string {
  return value < 0n ? negative : positive;
}

/** The row of a per-student account: one control row per kind (no person ids). */
const ACCOUNT_KEY = sql`CASE WHEN a.holder_type = 'student'
  THEN pg_catalog.split_part(a.code, ':', 1) ELSE a.code END`;

async function trialBalance(
  tx: ContextTransaction,
  tenantId: string,
  query: FinanceReportQuery,
): Promise<ComputedReport> {
  // Opening (before the period), the period's debits and credits, and the
  // closing balance (through its last day). Per-student accounts
  // (`ar.student:<id>`, `credit.student:<id>`) roll up into one control
  // row per kind, so the report names no student and its size never grows
  // with them (task 66 domain review); totals are unchanged.
  const result = await tx.execute<{
    code: string;
    currency: string;
    opening: string;
    debit: string;
    credit: string;
  }>(
    sql`SELECT ${ACCOUNT_KEY} AS code, a.currency,
               coalesce(sum(l.amount_minor)
                          FILTER (WHERE e.effective_on < ${query.periodFrom}::date), 0)::text
                 AS opening,
               coalesce(sum(l.amount_minor)
                          FILTER (WHERE l.amount_minor > 0
                                    AND e.effective_on >= ${query.periodFrom}::date), 0)::text
                 AS debit,
               coalesce(-sum(l.amount_minor)
                          FILTER (WHERE l.amount_minor < 0
                                    AND e.effective_on >= ${query.periodFrom}::date), 0)::text
                 AS credit
          FROM finance.journal_lines l
          JOIN finance.journal_entries e ON e.tenant_id = l.tenant_id AND e.id = l.entry_id
          JOIN finance.ledger_accounts a ON a.tenant_id = l.tenant_id AND a.id = l.account_id
         WHERE l.tenant_id = ${tenantId}::uuid AND e.effective_on <= ${query.periodTo}::date
         GROUP BY 1, a.currency
         ORDER BY a.currency, 1
         LIMIT ${MAX_REPORT_ROWS + 1}`,
  );
  const rows: string[][] = [];
  const totals = new Map<string, { opening: bigint; debit: bigint; credit: bigint }>();
  const line = (code: string, currency: string, opening: bigint, debit: bigint, credit: bigint) => {
    const closing = opening + debit - credit;
    return [
      code,
      currency,
      abs(opening).toString(),
      side(opening, 'debit', 'credit'),
      debit.toString(),
      credit.toString(),
      abs(closing).toString(),
      side(closing, 'debit', 'credit'),
    ];
  };
  for (const row of result.rows) {
    const opening = BigInt(row.opening);
    const debit = BigInt(row.debit);
    const credit = BigInt(row.credit);
    rows.push(line(row.code, row.currency, opening, debit, credit));
    const total = totals.get(row.currency) ?? { opening: 0n, debit: 0n, credit: 0n };
    totals.set(row.currency, {
      opening: total.opening + opening,
      debit: total.debit + debit,
      credit: total.credit + credit,
    });
  }
  for (const [currency, total] of [...totals].sort(([a], [b]) => a.localeCompare(b))) {
    rows.push(line('total', currency, total.opening, total.debit, total.credit));
  }
  return {
    columns: [
      'account_code',
      'currency',
      'opening_minor',
      'opening_side',
      'debit_minor',
      'credit_minor',
      'closing_minor',
      'closing_side',
    ],
    rows,
    subjectCount: 0,
  };
}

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

async function receivablesAgeing(
  tx: ContextTransaction,
  tenantId: string,
  query: FinanceReportQuery,
): Promise<ComputedReport> {
  const result = await tx.execute<{
    person: string;
    currency: string;
    open_minor: string;
    days_past_due: number;
  }>(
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
  if (result.rows.length > MAX_REPORT_ROWS * 10) throw reportRefusal('finance.report_too_large');
  const byStudent = new Map<string, bigint[]>();
  for (const row of result.rows) {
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

async function invoicesCollected(
  tx: ContextTransaction,
  tenantId: string,
  query: FinanceReportQuery,
): Promise<ComputedReport> {
  const result = await tx.execute<{
    franchise: string;
    intake: string | null;
    currency: string;
    invoice_count: number;
    issued_minor: string;
    collected_minor: string;
  }>(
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
  return {
    columns: [
      'franchise_tenant_id',
      'intake_id',
      'currency',
      'invoice_count',
      'issued_minor',
      'collected_minor',
    ],
    rows: result.rows.map((row) => [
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

async function refunds(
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

async function deferredRevenue(
  tx: ContextTransaction,
  tenantId: string,
  query: FinanceReportQuery,
): Promise<ComputedReport> {
  const result = await tx.execute<{ currency: string; balance: string }>(
    sql`SELECT a.currency, (-coalesce(sum(l.amount_minor), 0))::text AS balance
          FROM finance.ledger_accounts a
          LEFT JOIN finance.journal_lines l ON l.tenant_id = a.tenant_id AND l.account_id = a.id
          LEFT JOIN finance.journal_entries e ON e.tenant_id = l.tenant_id AND e.id = l.entry_id
         WHERE a.tenant_id = ${tenantId}::uuid AND a.code = 'deferred_tuition_revenue'
           AND (e.id IS NULL OR e.effective_on <= ${query.periodTo}::date)
         GROUP BY a.currency
         ORDER BY a.currency`,
  );
  return {
    columns: ['currency', 'balance_minor', 'balance_side'],
    rows: result.rows.map((row) => {
      const balance = BigInt(row.balance);
      return [row.currency, abs(balance).toString(), side(balance, 'credit', 'debit')];
    }),
    subjectCount: 0,
  };
}

async function unmatchedReconciliation(
  tx: ContextTransaction,
  tenantId: string,
  query: FinanceReportQuery,
): Promise<ComputedReport> {
  const result = await tx.execute<{
    provider_account_id: string;
    currency: string;
    kind: string;
    item_count: number;
    difference: string;
  }>(
    sql`SELECT r.provider_account_id::text, r.currency, i.kind,
               count(*)::integer AS item_count, sum(i.difference_minor)::text AS difference
          FROM finance.reconciliation_items i
          JOIN finance.reconciliation_runs r ON r.tenant_id = i.tenant_id AND r.id = i.run_id
          JOIN finance.provider_statements s ON s.tenant_id = r.tenant_id AND s.id = r.statement_id
         WHERE i.tenant_id = ${tenantId}::uuid AND r.status IN ('posted', 'closed')
           AND s.period_end BETWEEN ${query.periodFrom}::date AND ${query.periodTo}::date
           AND finance.reconciliation_item_open(i.tenant_id, i.id)
         GROUP BY r.provider_account_id, r.currency, i.kind
         ORDER BY r.provider_account_id, r.currency, i.kind
         LIMIT ${MAX_REPORT_ROWS + 1}`,
  );
  return {
    columns: [
      'provider_account_id',
      'currency',
      'item_kind',
      'open_item_count',
      'difference_minor',
      'difference_side',
    ],
    rows: result.rows.map((row) => {
      const difference = BigInt(row.difference);
      return [
        row.provider_account_id,
        row.currency,
        row.kind,
        String(row.item_count),
        abs(difference).toString(),
        side(difference, 'provider_holds_more', 'provider_holds_less'),
      ];
    }),
    subjectCount: 0,
  };
}

const REPORTS: Readonly<
  Record<
    FinanceReportCode,
    (tx: ContextTransaction, tenantId: string, query: FinanceReportQuery) => Promise<ComputedReport>
  >
> = {
  trial_balance: trialBalance,
  receivables_ageing: receivablesAgeing,
  invoices_collected: invoicesCollected,
  refunds,
  deferred_revenue: deferredRevenue,
  unmatched_reconciliation: unmatchedReconciliation,
};

/**
 * Computes one report of the book in `tx` (the caller's scope); refuses a
 * period longer than a year and a report of more than 10,000 rows.
 */
export async function computeReport(
  tx: ContextTransaction,
  tenantId: string,
  reportCode: FinanceReportCode,
  query: FinanceReportQuery,
): Promise<ComputedReport> {
  checkPeriod(query);
  const report = await REPORTS[reportCode](tx, tenantId, query);
  if (report.rows.length > MAX_REPORT_ROWS) throw reportRefusal('finance.report_too_large');
  return report;
}

/** Reads one report of the book in the caller's own scope. */
export async function readReport(
  db: Database,
  caller: FinanceCaller,
  tenantId: string,
  reportCode: FinanceReportCode,
  query: FinanceReportQuery,
): Promise<FinanceReport> {
  checkPeriod(query);
  const report = await financeRead(db, caller, (tx) =>
    computeReport(tx, tenantId, reportCode, query),
  );
  return {
    reportCode,
    tenantId,
    periodFrom: query.periodFrom,
    periodTo: query.periodTo,
    columns: [...report.columns],
    rows: report.rows.map((row) => [...row]),
  };
}
