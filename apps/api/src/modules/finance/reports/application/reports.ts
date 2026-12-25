import type { FinanceReport, FinanceReportCode, FinanceReportQuery } from '@ivu/contracts';
import type { ContextTransaction, Database } from '../../../../platform/index.js';
import { financeRead, type FinanceCaller } from '../../shared/application/finance-access.js';
import { MAX_REPORT_ROWS } from '../domain/report-csv.js';
import { receivablesAgeing, invoicesCollected, refunds } from './invoice-reports.js';
import { deferredRevenue, trialBalance } from './ledger-reports.js';
import { unmatchedReconciliation } from './reconciliation-reports.js';
import {
  capReport,
  checkPeriod,
  type ComputedReport,
  type ReportComputation,
} from './report-common.js';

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
//   payments dated by then), spread over their installments with the
//   earliest settled first and each part aged by its own due date then
//   (current, 1-30, 31-60, 61-90, over 90; Milestone 2 task 8). Its total
//   equals the students' receivable accounts at that day.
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

const REPORTS: Readonly<Record<FinanceReportCode, ReportComputation>> = {
  trial_balance: trialBalance,
  receivables_ageing: receivablesAgeing,
  invoices_collected: invoicesCollected,
  refunds,
  deferred_revenue: deferredRevenue,
  unmatched_reconciliation: unmatchedReconciliation,
};

/**
 * Computes one report of the book in `tx` (the caller's scope); refuses a
 * period longer than a year and a report of more than `cap` rows (10,000;
 * tests pass a smaller cap to prove each query reads past it, task 8).
 */
export async function computeReport(
  tx: ContextTransaction,
  tenantId: string,
  reportCode: FinanceReportCode,
  query: FinanceReportQuery,
  cap: number = MAX_REPORT_ROWS,
): Promise<ComputedReport> {
  checkPeriod(query);
  return capReport(await REPORTS[reportCode](tx, tenantId, query, cap), cap);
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
