import { ForbiddenException } from '@nestjs/common';
import type { FinanceReport, FinanceReportQuery, FranchiseHqViewParams } from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import { withTransactionContext, type Database } from '../../../../platform/index.js';
import {
  FINANCE_READ_TIMEOUT_MS,
  financeContext,
  financeProblem,
  type FinanceCaller,
} from '../../shared/application/finance-access.js';
import { MAX_REPORT_ROWS } from '../domain/report-csv.js';
import { capReport, checkPeriod, reportRefusal, type ComputedReport } from './report-common.js';
import { COLLECTED_COLUMNS, ageingReport, installmentsOf } from './report-shapes.js';

// A franchise's view of the HQ book (Milestone 2 task 8b; CMS-FIN-06,
// OPS-01; decision log 2026-12-27, Milestone 1 task 66 open question 1).
// HQ collects pilot tuition into its own book (Q-8), out of the franchise's
// scope; finance.franchise_hq_invoices() (owner fn_finance_franchise_view)
// answers the HQ book's invoices of the franchise's own linked students,
// priced from HQ's default fees or the franchise's local tuition, after
// checking the caller's `finance.report.read` on the franchise again. The
// two invoice reports are built from it in the same shapes as the book's
// own: the receivables ageing (by installment due dates, task 8) and the
// invoices and collections, every row attributed to the franchise (so
// HQ-default tuition counts for the student's franchise). Amounts arrive as
// text and stay bigints of minor units (D5).

/** One HQ-book invoice of the franchise's students, as the definer answers it. */
interface HqInvoice extends Record<string, unknown> {
  person_id: string;
  currency: string;
  issued_on: string;
  intake_id: string | null;
  total_minor: string;
  credited_minor: string;
  paid_minor: string;
  collected_minor: string;
  installments: { due: string; amount: string }[];
}

function ageingOf(found: readonly HqInvoice[], query: FinanceReportQuery): ComputedReport {
  return ageingReport(
    found.map((row) => ({
      person: row.person_id,
      currency: row.currency,
      creditedMinor: BigInt(row.credited_minor),
      paidMinor: BigInt(row.paid_minor),
      installments: installmentsOf(row.installments),
    })),
    query.periodTo,
  );
}

function collectedOf(
  found: readonly HqInvoice[],
  franchiseId: string,
  query: FinanceReportQuery,
): ComputedReport {
  const groups = new Map<string, { count: number; issued: bigint; collected: bigint }>();
  for (const row of found) {
    const inPeriod = row.issued_on >= query.periodFrom && row.issued_on <= query.periodTo;
    const collected = BigInt(row.collected_minor);
    if (!inPeriod && collected === 0n) continue;
    const key = `${row.intake_id ?? ''}|${row.currency}`;
    const group = groups.get(key) ?? { count: 0, issued: 0n, collected: 0n };
    if (inPeriod) {
      group.count += 1;
      group.issued += BigInt(row.total_minor);
    }
    group.collected += collected;
    groups.set(key, group);
  }
  const rows = [...groups]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, group]) => {
      const [intake, currency] = key.split('|') as [string, string];
      return [
        franchiseId,
        intake,
        currency,
        String(group.count),
        group.issued.toString(),
        group.collected.toString(),
      ];
    });
  return {
    columns: COLLECTED_COLUMNS,
    rows,
    subjectCount: 0,
  };
}

/** True when the error is the definer's permission refusal. */
function isPermissionRefusal(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current instanceof Error; depth += 1) {
    if (current.message.startsWith('finance.report_permission:')) return true;
    current = current.cause;
  }
  return false;
}

/**
 * One invoice report of the HQ book limited to the franchise's own linked
 * students (403 `finance.report_permission` when the database refuses the
 * caller; 422 for a longer period or more than 10,000 rows).
 */
export async function readFranchiseHqView(
  db: Database,
  caller: FinanceCaller,
  params: FranchiseHqViewParams,
  query: FinanceReportQuery,
  cap: number = MAX_REPORT_ROWS,
): Promise<FinanceReport> {
  checkPeriod(query);
  let found: HqInvoice[];
  try {
    found = await withTransactionContext(
      db,
      financeContext(caller),
      async (tx) => {
        const result = await tx.execute<HqInvoice>(
          sql`SELECT f.person_id::text, f.currency, f.issued_on::text, f.intake_id::text,
                   f.total_minor::text, f.credited_minor::text, f.paid_minor::text,
                   f.collected_minor::text, f.installments
              FROM finance.franchise_hq_invoices(${params.tenantId}::uuid,
                     ${query.periodFrom}::date, ${query.periodTo}::date, ${cap}::integer) f`,
        );
        return result.rows;
      },
      { statementTimeoutMs: FINANCE_READ_TIMEOUT_MS },
    );
  } catch (error) {
    // The definer's own refusal keeps its code; anything else as every
    // finance read maps it (fixed codes, never the database message).
    if (isPermissionRefusal(error)) {
      throw new ForbiddenException({ code: 'finance.report_permission' });
    }
    throw financeProblem(error);
  }
  // The definer reads `cap * 10 + 1` invoices at most (task 8 cap rule).
  if (found.length > cap * 10) throw reportRefusal('finance.report_too_large');
  const report = capReport(
    params.reportCode === 'receivables_ageing'
      ? ageingOf(found, query)
      : collectedOf(found, params.tenantId, query),
    cap,
  );
  return {
    reportCode: params.reportCode,
    tenantId: params.tenantId,
    periodFrom: query.periodFrom,
    periodTo: query.periodTo,
    columns: [...report.columns],
    rows: report.rows.map((row) => [...row]),
  };
}
