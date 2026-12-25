import { createHash } from 'node:crypto';
import { ConflictException, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import type { RequestReportExportRequest } from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import { withTransactionContext, type Database } from '../../../../platform/index.js';
import { readDataExport, requestDataExport } from '../../../identity/index.js';
import { readTenantProfile } from '../../../tenancy/index.js';
import {
  auditFinanceWrite,
  financeContext,
  financeRead,
  financeWrite,
  resourceIdOf,
  type FinanceWriteRequest,
} from '../../shared/application/finance-access.js';
import { UnknownTimeZoneError, civilDateIn } from '../domain/ageing.js';
import { toCsv } from '../domain/report-csv.js';
import { checkPeriod } from './report-common.js';
import { computeReport } from './reports.js';
import { coreMapped, purposeCode } from './report-export-core.js';
import { readReportExport, type ReportExportOutcome } from './report-export-rows.js';
import { releaseAndMarkReady } from './report-export-release.js';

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

/** The report's size and the core export requested for it (a first run only). */
interface CoreRequest {
  readonly dataExportId: string;
  readonly size: { readonly rows: number; readonly subjects: number };
}

/**
 * Computes the report in the caller's scope to state its size, then
 * requests the core export.
 */
async function requestCoreExport(
  db: Database,
  request: FinanceWriteRequest,
  body: RequestReportExportRequest,
): Promise<CoreRequest> {
  const report = await financeRead(db, request.caller, (tx) =>
    computeReport(tx, request.tenantId, body.reportCode, body),
  );
  // The core export in a core transaction of its own (D9); it audits
  // the request on HQ's stream itself.
  const dataExportId = await coreMapped(() =>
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
  return { dataExportId, size: { rows: report.rows.length, subjects: report.subjectCount } };
}

/**
 * Today's civil date in the book's time zone at `now`; 404 for a book out
 * of scope, 409 for a zone the runtime does not know (fail closed).
 */
async function bookToday(db: Database, request: FinanceWriteRequest, now: Date): Promise<string> {
  const profile = await withTransactionContext(db, financeContext(request.caller), (tx) =>
    readTenantProfile(tx, request.tenantId),
  );
  if (profile === null) throw new NotFoundException();
  try {
    return civilDateIn(now, profile.timezone);
  } catch (error) {
    if (error instanceof UnknownTimeZoneError) {
      throw new ConflictException({ code: 'finance.book_timezone_invalid' });
    }
    throw error;
  }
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
  now: () => Date = () => new Date(),
): Promise<ReportExportOutcome> {
  checkPeriod(body);
  // Only ended days are exported: a figure of today or later could still
  // change after the approval (task 66 commit review). "Today" is the book's
  // own civil date (D7; Milestone 2 task 8), read from core in a
  // transaction of its own (D9).
  if (body.periodTo >= (await bookToday(db, request, now()))) {
    throw new UnprocessableEntityException({ code: 'finance.report_period_not_ended' });
  }
  const requested = (await storedRequest(db, request))
    ? undefined
    : await requestCoreExport(db, request, body);
  const dataExportId = requested?.dataExportId;
  const size = requested?.size;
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
