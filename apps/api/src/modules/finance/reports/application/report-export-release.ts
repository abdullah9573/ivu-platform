import { ConflictException, NotFoundException } from '@nestjs/common';
import type { ReportExport } from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import { withTransactionContext, type Database } from '../../../../platform/index.js';
import { readDataExport, releaseDataExport } from '../../../identity/index.js';
import {
  auditFinanceWrite,
  financeContext,
  financeRead,
  refusalsMapped as refusalsMappedFinance,
  type FinanceWriteRequest,
} from '../../shared/application/finance-access.js';
import { coreMapped, REPORT_LINK_WINDOW_MS } from './report-export-core.js';

// Step 3 of a report export (Milestone 1 task 66; TEN-05): the core export
// is released with the stored package counts, then the export is ready.
// The steps are described in report-exports.ts.

/** Releases a prepared export in core with its stored counts, then marks it ready. */
export async function releaseAndMarkReady(
  db: Database,
  request: FinanceWriteRequest,
  exportId: string,
): Promise<void> {
  const prepared = await preparedExport(db, request, exportId);
  if (prepared === undefined) throw new NotFoundException();
  if (prepared.status !== 'prepared') return;
  await releaseInCore(db, request, prepared);
  await markReady(db, request, exportId, prepared.report_code);
}

/** The stored package counts of an export. */
interface PreparedExport extends Record<string, unknown> {
  status: ReportExport['status'];
  data_export_id: string;
  report_code: string;
  package_row_count: number | null;
  package_subject_count: number | null;
}

/** The export's status and stored package counts, in the caller's scope. */
async function preparedExport(
  db: Database,
  request: FinanceWriteRequest,
  exportId: string,
): Promise<PreparedExport | undefined> {
  return financeRead(db, request.caller, async (tx) => {
    const result = await tx.execute<PreparedExport>(
      sql`SELECT e.status, e.data_export_id::text, e.report_code, e.package_row_count,
                 e.package_subject_count
            FROM finance.report_exports e
           WHERE e.tenant_id = ${request.tenantId}::uuid AND e.id = ${exportId}::uuid`,
    );
    return result.rows[0];
  });
}

/**
 * Releases the core export with the stored counts, in core's own
 * transaction (D9); after a retry, checks the earlier release instead.
 */
async function releaseInCore(
  db: Database,
  request: FinanceWriteRequest,
  prepared: PreparedExport,
): Promise<void> {
  const rows = prepared.package_row_count ?? 0;
  const subjects = prepared.package_subject_count ?? 0;
  const core = await coreMapped(() => readDataExport(db, request.caller, prepared.data_export_id));
  if (core.status === 'ready') {
    // Released before (a retry after a failure below): the stored package,
    // never more than released, and only within a day of the release.
    if (rows > (core.releasedRowCount ?? 0) || subjects > (core.releasedSubjectCount ?? 0)) {
      throw new ConflictException({ code: 'core.export_larger_than_approved' });
    }
    if (
      core.releasedAt === null ||
      Date.parse(core.releasedAt) <= Date.now() - REPORT_LINK_WINDOW_MS
    ) {
      throw new ConflictException({ code: 'core.export_expired' });
    }
  } else {
    await coreMapped(() =>
      withTransactionContext(db, financeContext(request.caller), (tx) =>
        releaseDataExport(tx, {
          exportId: prepared.data_export_id,
          subjectCount: subjects,
          tenantCount: 1,
          rowCount: rows,
        }),
      ),
    );
  }
}

/** Marks the export ready and audits the packaging once (a retry changes nothing). */
async function markReady(
  db: Database,
  request: FinanceWriteRequest,
  exportId: string,
  reportCode: string,
): Promise<void> {
  await refusalsMappedFinance(() =>
    withTransactionContext(db, financeContext(request.caller), async (tx) => {
      const updated = await tx.execute<{ id: string }>(
        sql`UPDATE finance.report_exports e SET status = 'ready'
             WHERE e.tenant_id = ${request.tenantId}::uuid AND e.id = ${exportId}::uuid
               AND e.status = 'prepared'
             RETURNING e.id::text AS id`,
      );
      if (updated.rows.length > 0) {
        await auditFinanceWrite(tx, request, {
          action: 'finance.report_export.packaged',
          targetType: 'finance.report_export',
          targetId: exportId,
          reasonCode: reportCode,
        });
      }
    }),
  );
}
