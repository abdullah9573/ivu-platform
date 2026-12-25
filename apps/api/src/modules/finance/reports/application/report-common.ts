import { UnprocessableEntityException } from '@nestjs/common';
import type { FinanceReportQuery } from '@ivu/contracts';
import type { ContextTransaction } from '../../../../platform/index.js';
import { MAX_REPORT_DAYS, MAX_REPORT_ROWS, periodDays } from '../domain/report-csv.js';

// What every pilot financial report shares (Milestone 1 task 66; CMS-FIN-06):
// the computed shape, the refusals, the period check and the amount helpers.
// The reports themselves and their rules are described in reports.ts.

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

/** The magnitude of a signed amount (the side is shown in its own column). */
export function abs(value: bigint): bigint {
  return value < 0n ? -value : value;
}

/** The side of a signed amount: `positive` for zero or more, else `negative`. */
export function side(value: bigint, positive: string, negative: string): string {
  return value < 0n ? negative : positive;
}

/** One report's computation in the caller's scope, reading at most `cap + 1` rows. */
export type ReportComputation = (
  tx: ContextTransaction,
  tenantId: string,
  query: FinanceReportQuery,
  cap: number,
) => Promise<ComputedReport>;

/**
 * Refuses a report of more than `cap` rows (10,000, task 66; every query
 * reads `cap + 1` rows, so a larger result always reaches this check).
 */
export function capReport(report: ComputedReport, cap: number = MAX_REPORT_ROWS): ComputedReport {
  if (report.rows.length > cap) throw reportRefusal('finance.report_too_large');
  return report;
}
