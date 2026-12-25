import type { FinanceReportQuery } from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import type { ContextTransaction } from '../../../../platform/index.js';
import { MAX_REPORT_ROWS } from '../domain/report-csv.js';
import { abs, side, type ComputedReport } from './report-common.js';

// The reconciliation report of one book (Milestone 1 task 66; CMS-FIN-06):
// open items of posted or closed runs. Its rules are described in reports.ts.

/** The unmatched_reconciliation report (see reports.ts). */
export async function unmatchedReconciliation(
  tx: ContextTransaction,
  tenantId: string,
  query: FinanceReportQuery,
  cap: number = MAX_REPORT_ROWS,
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
         LIMIT ${cap + 1}`,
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
