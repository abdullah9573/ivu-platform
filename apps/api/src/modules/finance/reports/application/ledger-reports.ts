import type { FinanceReportQuery } from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import type { ContextTransaction } from '../../../../platform/index.js';
import { MAX_REPORT_ROWS } from '../domain/report-csv.js';
import { abs, side, type ComputedReport } from './report-common.js';

// The ledger reports of one book (Milestone 1 task 66; CMS-FIN-06): the
// trial balance and the deferred tuition revenue, from journal lines. The
// rules of each report are described in reports.ts.

/** The row of a per-student account: one control row per kind (no person ids). */
const ACCOUNT_KEY = sql`CASE WHEN a.holder_type = 'student'
  THEN pg_catalog.split_part(a.code, ':', 1) ELSE a.code END`;

/** Journal sums of one account row and currency. */
interface TrialSums {
  code: string;
  currency: string;
  opening: string;
  debit: string;
  credit: string;
}

/** The journal sums per account and currency for the trial balance. */
async function trialBalanceRows(
  tx: ContextTransaction,
  tenantId: string,
  query: FinanceReportQuery,
  cap: number = MAX_REPORT_ROWS,
): Promise<TrialSums[]> {
  // Opening (before the period), the period's debits and credits, and the
  // closing balance (through its last day). Per-student accounts
  // (`ar.student:<id>`, `credit.student:<id>`) roll up into one control
  // row per kind, so the report names no student and its size never grows
  // with them (task 66 domain review); totals are unchanged.
  const result = await tx.execute<TrialSums>(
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
         LIMIT ${cap + 1}`,
  );
  return result.rows;
}

/** The trial_balance report (see reports.ts). */
export async function trialBalance(
  tx: ContextTransaction,
  tenantId: string,
  query: FinanceReportQuery,
  cap: number = MAX_REPORT_ROWS,
): Promise<ComputedReport> {
  const found = await trialBalanceRows(tx, tenantId, query, cap);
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
  for (const row of found) {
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

/** The deferred_revenue report (see reports.ts). */
export async function deferredRevenue(
  tx: ContextTransaction,
  tenantId: string,
  query: FinanceReportQuery,
  cap: number = MAX_REPORT_ROWS,
): Promise<ComputedReport> {
  const result = await tx.execute<{ currency: string; balance: string }>(
    sql`SELECT a.currency, (-coalesce(sum(l.amount_minor), 0))::text AS balance
          FROM finance.ledger_accounts a
          LEFT JOIN finance.journal_lines l ON l.tenant_id = a.tenant_id AND l.account_id = a.id
          LEFT JOIN finance.journal_entries e ON e.tenant_id = l.tenant_id AND e.id = l.entry_id
         WHERE a.tenant_id = ${tenantId}::uuid AND a.code = 'deferred_tuition_revenue'
           AND (e.id IS NULL OR e.effective_on <= ${query.periodTo}::date)
         GROUP BY a.currency
         ORDER BY a.currency
         LIMIT ${cap + 1}`,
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
