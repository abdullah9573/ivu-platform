import { createHash, randomBytes } from 'node:crypto';
import {
  ConflictException,
  HttpException,
  HttpStatus,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type {
  ReportExport,
  ReportExportFile,
  ReportExportLink,
  RequestReportExportRequest,
} from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import {
  getCorrelationId,
  withTransactionContext,
  writeAuditEvent,
  type ContextTransaction,
  type Database,
  type IdempotentOutcome,
} from '../../../../platform/index.js';
import { readDataExport, releaseDataExport, requestDataExport } from '../../../identity/index.js';
import {
  auditFinanceWrite,
  financeContext,
  financeRead,
  financeWrite,
  refusalsMapped as refusalsMappedFinance,
  resourceIdOf,
  type FinanceCaller,
  type FinanceWriteRequest,
} from '../../shared/application/finance-access.js';
import { toCsv } from '../domain/report-csv.js';
import { checkPeriod, computeReport } from './reports.js';

// Exports of the pilot financial reports (Milestone 1 task 66; CMS-FIN-06,
// TEN-05; threat model TOP-6, Q-6; task 57 bulk-export limits). Every
// export goes through core.data_exports, whose rules live in the database:
//
// 1. Request (`finance.report.export`, the HQ finance officer): the report is
//    computed in the caller's scope to state its size (rows, students), the
//    core export is requested (purpose `pilot_report_<code>_<from>_<to>`, kind
//    `finance_report`; size caps, rate limit, bulk alert, audited) in a core
//    transaction of its own (D9), then the finance row records it.
// 2. Approve: a second person (privacy officer or security auditor, never
//    the requester) decides it at /v1/data-exports (task 57).
// 3. Package (the requester): the formula-safe CSV is computed once and
//    stored with its SHA-256 and counts (`prepared`), the core export is
//    released with those counts (refused without the approval, after it or
//    larger than approved), and the export becomes `ready`. Only periods
//    that have ended are exported.
// 4. Download (the requester): a five-minute, single-use link, made within
//    24 hours of the release; the download re-checks the person and is
//    audited, a refused one too.
//
// The CSV holds IDs, codes and non-negative minor units with their side and
// currency, never a name or the bill-to details (SEC-08).

/**
 * How the export's purpose is named in core.data_exports: the report and
 * its period, so the second approver sees exactly what is exported (task
 * 66 commit review), for example `pilot_report_trial_balance_20990101_20991231`.
 */
function purposeCode(reportCode: string, from: string, to: string): string {
  return `pilot_report_${reportCode}_${from.replaceAll('-', '')}_${to.replaceAll('-', '')}`;
}

/** How long after the release links may be made (the guard holds the same rule). */
const REPORT_LINK_WINDOW_MS = 24 * 60 * 60 * 1000;

/** Core refusals of an export request or release, with their status (fixed codes). */
const CORE_REFUSALS: Readonly<Record<string, number>> = {
  'core.permission_denied': HttpStatus.FORBIDDEN,
  'core.export_not_found': HttpStatus.NOT_FOUND,
  'core.export_not_approved': HttpStatus.CONFLICT,
  'core.export_expired': HttpStatus.CONFLICT,
  'core.export_larger_than_approved': HttpStatus.CONFLICT,
  'core.export_too_large': HttpStatus.UNPROCESSABLE_ENTITY,
  'core.export_size_invalid': HttpStatus.UNPROCESSABLE_ENTITY,
  'core.export_rate_limited': HttpStatus.CONFLICT,
  'core.export_bulk_open': HttpStatus.CONFLICT,
  'core.export_no_auditor': HttpStatus.CONFLICT,
};

/** A core export refusal as a fixed problem; anything else unchanged. */
function coreProblem(error: unknown): unknown {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current instanceof Error; depth += 1) {
    const code = /^(core\.[a-z_]+):/.exec(current.message)?.[1];
    const status = code === undefined ? undefined : CORE_REFUSALS[code];
    if (code !== undefined && status !== undefined) {
      if (status === HttpStatus.NOT_FOUND) return new NotFoundException();
      return new HttpException({ code }, status);
    }
    current = current.cause;
  }
  return error;
}

async function coreMapped<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw coreProblem(error);
  }
}

interface ExportRow extends Record<string, unknown> {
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

const EXPORT_COLUMNS = sql`e.id::text, e.tenant_id::text, e.data_export_id::text,
  e.report_code, e.period_from::text, e.period_to::text, e.row_count, e.subject_count,
  e.status, e.requested_by::text,
  (extract(epoch FROM e.released_at) * 1000)::float8 AS released_ms`;

function toExport(row: ExportRow): ReportExport {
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

async function exportRow(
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

/**
 * True when the caller already stored this exact request under its key (a
 * replay). The same key with another request is refused before anything
 * reaches core, so no orphan core export is requested (task 66 security
 * review).
 */
async function storedRequest(db: Database, request: FinanceWriteRequest): Promise<boolean> {
  const result = await withTransactionContext(db, financeContext(request.caller), (tx) =>
    tx.execute<{ same: boolean }>(
      sql`SELECT (k.route = ${request.idempotency.route}
                  AND k.request_hash = ${request.idempotency.requestHash}) AS same
            FROM finance.idempotency_keys k
           WHERE k.tenant_id = ${request.tenantId}::uuid
             AND k.principal_id = ${request.caller.personId}::uuid
             AND k.key = ${request.idempotency.key}`,
    ),
  );
  const row = result.rows[0];
  if (row === undefined) return false;
  if (!row.same) throw new UnprocessableEntityException({ code: 'idempotency.request_mismatch' });
  return true;
}

/**
 * Requests an export of one report of the book: the report's size is
 * stated to core.data_exports, which a second person must approve. A retry
 * of the same request replays it without a second core request.
 */
export async function requestReportExport(
  db: Database,
  request: FinanceWriteRequest,
  body: RequestReportExportRequest,
): Promise<ReportExportOutcome> {
  checkPeriod(body);
  // Only ended days are exported: a figure of today or later could still
  // change after the approval (task 66 commit review).
  if (body.periodTo >= new Date().toISOString().slice(0, 10)) {
    throw new UnprocessableEntityException({ code: 'finance.report_period_not_ended' });
  }
  let dataExportId: string | undefined;
  let size: { readonly rows: number; readonly subjects: number } | undefined;
  if (!(await storedRequest(db, request))) {
    const report = await financeRead(db, request.caller, (tx) =>
      computeReport(tx, request.tenantId, body.reportCode, body),
    );
    size = { rows: report.rows.length, subjects: report.subjectCount };
    // The core export in a core transaction of its own (D9); it audits
    // the request on HQ's stream itself.
    dataExportId = await coreMapped(() =>
      withTransactionContext(db, financeContext(request.caller), (tx) =>
        requestDataExport(tx, {
          tenantId: request.tenantId,
          kind: 'finance_report',
          purposeCode: purposeCode(body.reportCode, body.periodFrom, body.periodTo),
          subjectCount: report.subjectCount,
          tenantCount: 1,
          rowCount: report.rows.length,
          // Only the receivables name students (by id).
          containsPersonalData: body.reportCode === 'receivables_ageing',
        }),
      ),
    );
  }
  const outcome = await financeWrite(
    db,
    request,
    { statusCode: 201, resourceType: 'finance.report_export' },
    async (tx) => {
      // Only a first run gets here (a replay returns the stored answer).
      if (dataExportId === undefined || size === undefined) {
        throw new ConflictException({ code: 'finance.report_export_retry' });
      }
      const inserted = await tx.execute<{ id: string }>(
        sql`INSERT INTO finance.report_exports (tenant_id, data_export_id, report_code,
                                                period_from, period_to, row_count, subject_count)
            VALUES (${request.tenantId}::uuid, ${dataExportId}::uuid, ${body.reportCode},
                    ${body.periodFrom}::date, ${body.periodTo}::date, ${size.rows},
                    ${size.subjects})
            RETURNING id::text AS id`,
      );
      const id = inserted.rows[0]!.id;
      await auditFinanceWrite(tx, request, {
        action: 'finance.report_export.requested',
        targetType: 'finance.report_export',
        targetId: id,
        reasonCode: body.reportCode,
      });
      return { id, value: undefined };
    },
  );
  return {
    outcome,
    reportExport: await readReportExport(
      db,
      request.caller,
      request.tenantId,
      resourceIdOf(outcome),
    ),
  };
}

/**
 * Packages an approved export (the requester), so that what is downloaded is
 * exactly what was released (task 66 commit review):
 *
 * 1. under the request's Idempotency-Key, the report is computed once and
 *    the CSV, its SHA-256 and its counts are stored (`prepared`, not
 *    downloadable); a retry finds them and never computes again;
 * 2. the core export is released with the stored counts (refused without
 *    the second approval, after it, or larger than approved); if core has
 *    released it already, the stored counts must not exceed the released
 *    ones;
 * 3. the export becomes `ready`, the package unchanged.
 */
export async function packageReportExport(
  db: Database,
  request: FinanceWriteRequest,
  exportId: string,
): Promise<ReportExportOutcome> {
  const current = await readReportExport(db, request.caller, request.tenantId, exportId);
  if (current.status === 'requested') {
    // Nothing is put together before the second approval (TEN-05, task 66
    // domain review): the core export must be approved (or released) first.
    const core = await coreMapped(() => readDataExport(db, request.caller, current.dataExportId));
    if (core.status !== 'approved' && core.status !== 'ready') {
      throw new ConflictException({ code: 'core.export_not_approved' });
    }
  }
  const outcome = await financeWrite(
    db,
    request,
    { statusCode: 200, resourceType: 'finance.report_export' },
    async (tx) => {
      if (current.status === 'requested') {
        const query = { periodFrom: current.periodFrom, periodTo: current.periodTo };
        const report = await computeReport(tx, request.tenantId, current.reportCode, query);
        const csv = Buffer.from(toCsv(report.columns, report.rows), 'utf8');
        await tx.execute(
          sql`UPDATE finance.report_exports e
                 SET status = 'prepared', package = ${csv},
                     package_sha256 = ${createHash('sha256').update(csv).digest()},
                     package_row_count = ${report.rows.length},
                     package_subject_count = ${report.subjectCount}
               WHERE e.tenant_id = ${request.tenantId}::uuid AND e.id = ${exportId}::uuid
                 AND e.status = 'requested'`,
        );
      }
      return { id: exportId, value: undefined };
    },
  );
  await releaseAndMarkReady(db, request, exportId);
  return {
    outcome,
    reportExport: await readReportExport(db, request.caller, request.tenantId, exportId),
  };
}

/** Releases a prepared export in core with its stored counts, then marks it ready. */
async function releaseAndMarkReady(
  db: Database,
  request: FinanceWriteRequest,
  exportId: string,
): Promise<void> {
  const context = financeContext(request.caller);
  const prepared = await financeRead(db, request.caller, async (tx) => {
    const result = await tx.execute<{
      status: ReportExport['status'];
      data_export_id: string;
      report_code: string;
      package_row_count: number | null;
      package_subject_count: number | null;
    }>(
      sql`SELECT e.status, e.data_export_id::text, e.report_code, e.package_row_count,
                 e.package_subject_count
            FROM finance.report_exports e
           WHERE e.tenant_id = ${request.tenantId}::uuid AND e.id = ${exportId}::uuid`,
    );
    return result.rows[0];
  });
  if (prepared === undefined) throw new NotFoundException();
  if (prepared.status !== 'prepared') return;
  const rows = prepared.package_row_count ?? 0;
  const subjects = prepared.package_subject_count ?? 0;
  // The core export in its own transaction (D9).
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
      withTransactionContext(db, context, (tx) =>
        releaseDataExport(tx, {
          exportId: prepared.data_export_id,
          subjectCount: subjects,
          tenantCount: 1,
          rowCount: rows,
        }),
      ),
    );
  }
  await refusalsMappedFinance(() =>
    withTransactionContext(db, context, async (tx) => {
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
          reasonCode: prepared.report_code,
        });
      }
    }),
  );
}

function tokenHash(token: string): Buffer {
  return createHash('sha256').update(token, 'utf8').digest();
}

/**
 * A five-minute, single-use download link of a ready export, for its
 * requester, within 24 hours of the release. The token is returned once
 * and stored only as its hash; a replay of the same key answers 409 (ask
 * with a new key).
 */
export async function createReportExportLink(
  db: Database,
  request: FinanceWriteRequest,
  exportId: string,
): Promise<ReportExportLink> {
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
      if (found.released_ms === null || found.released_ms <= Date.now() - REPORT_LINK_WINDOW_MS) {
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
