import { createHash, randomBytes } from 'node:crypto';
import { ConflictException, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import type { ReportExportFile, ReportExportLink } from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import {
  getCorrelationId,
  withTransactionContext,
  writeAuditEvent,
  type ContextTransaction,
  type Database,
} from '../../../../platform/index.js';
import {
  auditFinanceWrite,
  financeContext,
  financeWrite,
  type FinanceCaller,
  type FinanceWriteRequest,
} from '../../shared/application/finance-access.js';
import { readDataExport } from '../../../identity/index.js';
import { coreMapped, REPORT_LINK_WINDOW_MS } from './report-export-core.js';
import { exportRow } from './report-export-rows.js';

// Step 4 of a report export (Milestone 1 task 66; TEN-05, SEC-08): a
// five-minute, single-use link and the audited download. The steps are
// described in report-exports.ts.

function tokenHash(token: string): Buffer {
  return createHash('sha256').update(token, 'utf8').digest();
}

/**
 * Refuses a link once 24 hours have passed since core released the export
 * (Milestone 2 task 8; decision log 2026-12-27): core's release comes
 * first, and finance's own `released_at`, set when the export is marked
 * ready, may be later (a retried packaging), so the window counts from
 * core. Core is read in a transaction of its own (D9); an export the
 * caller cannot see is not found.
 */
async function requireCoreWindow(
  db: Database,
  request: FinanceWriteRequest,
  exportId: string,
  now: () => Date,
): Promise<void> {
  const found = await withTransactionContext(db, financeContext(request.caller), (tx) =>
    exportRow(tx, request.tenantId, exportId),
  );
  if (found === undefined || found.requested_by !== request.caller.personId) {
    throw new NotFoundException();
  }
  if (found.status !== 'ready') {
    throw new ConflictException({ code: 'finance.report_export_not_ready' });
  }
  const core = await coreMapped(() => readDataExport(db, request.caller, found.data_export_id));
  if (core.releasedAt === null) {
    throw new ConflictException({ code: 'finance.report_export_not_ready' });
  }
  if (Date.parse(core.releasedAt) <= now().getTime() - REPORT_LINK_WINDOW_MS) {
    throw new ConflictException({ code: 'finance.report_export_link_window_over' });
  }
}

/**
 * A five-minute, single-use download link of a ready export, for its
 * requester, within 24 hours of core's release. The token is returned once
 * and stored only as its hash; a replay of the same key answers 409 (ask
 * with a new key).
 */
export async function createReportExportLink(
  db: Database,
  request: FinanceWriteRequest,
  exportId: string,
  now: () => Date = () => new Date(),
): Promise<ReportExportLink> {
  await requireCoreWindow(db, request, exportId, now);
  const token = randomBytes(32).toString('base64url');
  let expiresAt = '';
  const outcome = await financeWrite(
    db,
    request,
    { statusCode: 201, resourceType: 'finance.report_export_link' },
    async (tx) => {
      const found = await exportRow(tx, request.tenantId, exportId);
      if (found === undefined || found.requested_by !== request.caller.personId) {
        throw new NotFoundException();
      }
      if (found.status !== 'ready') {
        throw new ConflictException({ code: 'finance.report_export_not_ready' });
      }
      // Links are made for 24 hours after the release (the guard checks it too).
      if (
        found.released_ms === null ||
        found.released_ms <= now().getTime() - REPORT_LINK_WINDOW_MS
      ) {
        throw new ConflictException({ code: 'finance.report_export_link_window_over' });
      }
      // The guard checks the requester, the ready status and the 24 hours.
      const inserted = await tx.execute<{ id: string; expires_ms: number }>(
        sql`INSERT INTO finance.report_export_links (tenant_id, report_export_id, token_sha256)
            VALUES (${request.tenantId}::uuid, ${exportId}::uuid, ${tokenHash(token)})
            RETURNING id::text AS id, (extract(epoch FROM expires_at) * 1000)::float8 AS expires_ms`,
      );
      expiresAt = new Date(inserted.rows[0]!.expires_ms).toISOString();
      await auditFinanceWrite(tx, request, {
        action: 'finance.report_export.link_created',
        targetType: 'finance.report_export',
        targetId: exportId,
      });
      return { id: inserted.rows[0]!.id, value: undefined };
    },
  );
  if (outcome.replayed) {
    throw new ConflictException({ code: 'finance.report_link_already_issued' });
  }
  return {
    url: `/v1/tenants/${request.tenantId}/finance-report-exports/${exportId}/file?token=${token}`,
    expiresAt,
  };
}

/** The route template of the download, for its audit events. */
export const REPORT_DOWNLOAD_ROUTE = '/v1/tenants/:tenantId/finance-report-exports/:exportId/file';

async function auditDownload(
  tx: ContextTransaction,
  caller: FinanceCaller,
  tenantId: string,
  exportId: string,
  outcome: 'success' | 'denied',
): Promise<void> {
  const correlationId = getCorrelationId();
  await writeAuditEvent(tx, {
    tenantId,
    occurredAt: new Date(),
    category: 'data_access',
    action: 'finance.report_export.downloaded',
    outcome,
    severity: 'info',
    actor: { type: 'person', id: caller.personId },
    target: { type: 'finance.report_export', id: exportId, tenantId },
    route: REPORT_DOWNLOAD_ROUTE,
    ...(outcome === 'denied' ? { reasonCode: 'link_invalid' } : {}),
    ...(correlationId === undefined ? {} : { correlationId }),
  });
}

/**
 * Downloads a ready export with a link made for the caller (single use,
 * before it expires). Any other link answers 404 and is audited as denied;
 * every download is audited.
 */
export async function downloadReportExport(
  db: Database,
  caller: FinanceCaller,
  tenantId: string,
  exportId: string,
  token: string,
): Promise<ReportExportFile> {
  const context = financeContext(caller);
  const found = await withTransactionContext(db, context, async (tx) => {
    const result = await tx.execute<{
      link_id: string;
      report_code: string;
      period_to: string;
      package: Buffer | null;
      package_sha256: Buffer | null;
    }>(
      sql`SELECT l.id::text AS link_id, e.report_code, e.period_to::text, e.package,
                 e.package_sha256
            FROM finance.report_export_links l
            JOIN finance.report_exports e
              ON e.tenant_id = l.tenant_id AND e.id = l.report_export_id
           WHERE l.tenant_id = ${tenantId}::uuid AND l.report_export_id = ${exportId}::uuid
             AND l.token_sha256 = ${tokenHash(token)} AND l.person_id = ${caller.personId}::uuid
             AND l.used_at IS NULL AND l.expires_at > pg_catalog.now()
             AND e.status = 'ready'
           FOR NO KEY UPDATE OF l`,
    );
    const row = result.rows[0];
    if (row === undefined || row.package === null || row.package_sha256 === null) return undefined;
    // The guard checks the person, the expiry and single use again.
    await tx.execute(
      sql`UPDATE finance.report_export_links SET used_at = pg_catalog.now()
           WHERE tenant_id = ${tenantId}::uuid AND id = ${row.link_id}::uuid`,
    );
    await auditDownload(tx, caller, tenantId, exportId, 'success');
    return row;
  });
  if (found === undefined) {
    // Every refused download is audited, a colleague's export included
    // (task 66 domain review): the caller already holds the export
    // permission on the book, and the per-person rate limit of the staff
    // routes bounds how many such rows one person can write.
    await withTransactionContext(db, context, (tx) =>
      auditDownload(tx, caller, tenantId, exportId, 'denied'),
    );
    throw new NotFoundException();
  }
  const bytes = found.package!;
  if (!createHash('sha256').update(bytes).digest().equals(found.package_sha256!)) {
    throw new UnprocessableEntityException({ code: 'finance.report_package_invalid' });
  }
  return {
    fileName: `${found.report_code}-${found.period_to}.csv`,
    contentType: 'text/csv',
    csv: bytes.toString('utf8'),
  };
}
