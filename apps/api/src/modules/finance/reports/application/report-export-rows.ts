import { NotFoundException } from '@nestjs/common';
import type { ReportExport } from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import {
  type ContextTransaction,
  type Database,
  type IdempotentOutcome,
} from '../../../../platform/index.js';
import { financeRead, type FinanceCaller } from '../../shared/application/finance-access.js';

// The rows of report exports (Milestone 1 task 66): how an export is read
// and shown; only its requester sees it. The steps are in report-exports.ts.

/** One export row as the finance table holds it. */
export interface ExportRow extends Record<string, unknown> {
  id: string;
  tenant_id: string;
  data_export_id: string;
  report_code: ReportExport['reportCode'];
  period_from: string;
  period_to: string;
  row_count: number;
  subject_count: number;
  status: ReportExport['status'];
  requested_by: string;
  released_ms: number | null;
}

/** The columns of an export row, as ExportRow names them. */
export const EXPORT_COLUMNS = sql`e.id::text, e.tenant_id::text, e.data_export_id::text,
  e.report_code, e.period_from::text, e.period_to::text, e.row_count, e.subject_count,
  e.status, e.requested_by::text,
  (extract(epoch FROM e.released_at) * 1000)::float8 AS released_ms`;

/** The export as the API shows it. */
export function toExport(row: ExportRow): ReportExport {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    dataExportId: row.data_export_id,
    reportCode: row.report_code,
    periodFrom: row.period_from,
    periodTo: row.period_to,
    rowCount: row.row_count,
    subjectCount: row.subject_count,
    status: row.status,
    requestedBy: row.requested_by,
    releasedAt: row.released_ms === null ? null : new Date(row.released_ms).toISOString(),
  };
}

/** One export row of the book, or undefined. */
export async function exportRow(
  tx: ContextTransaction,
  tenantId: string,
  exportId: string,
): Promise<ExportRow | undefined> {
  const result = await tx.execute<ExportRow>(
    sql`SELECT ${EXPORT_COLUMNS} FROM finance.report_exports e
         WHERE e.tenant_id = ${tenantId}::uuid AND e.id = ${exportId}::uuid`,
  );
  return result.rows[0];
}

/**
 * Reads one export of the book; only its requester sees it (another
 * person's export is not found, as in core.data_exports).
 */
export async function readReportExport(
  db: Database,
  caller: FinanceCaller,
  tenantId: string,
  exportId: string,
): Promise<ReportExport> {
  const row = await financeRead(db, caller, (tx) => exportRow(tx, tenantId, exportId));
  if (row === undefined || row.requested_by !== caller.personId) throw new NotFoundException();
  return toExport(row);
}

/** A requested, packaged or replayed export. */
export interface ReportExportOutcome {
  readonly outcome: IdempotentOutcome<unknown>;
  readonly reportExport: ReportExport;
}
