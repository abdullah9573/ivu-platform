import { NotFoundException } from '@nestjs/common';
import type { DataExport, DataExportKind, DataExportStatus } from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import {
  withTransactionContext,
  type ContextTransaction,
  type Database,
  type IdempotentOutcome,
} from '../../../../platform/index.js';
import {
  iso,
  isoOrNull,
  refusalsMapped,
  resourceIdOf,
  staffContext,
  staffWrite,
  type StaffCaller,
  type StaffWriteRequest,
} from '../../staff-admin/application/staff-access.js';

// Restricted exports with a second approver (Milestone 1 task 57; SRS
// TEN-05, CMS-FIN-06; threat model TOP-6, Q-6; data model 2.2
// `data_exports`). Every rule lives in the database (migration
// 20261223170000): who may request each kind, the purpose code, the size
// caps and the rate limit per requester (core.request_data_export()); the
// second person, never the requester, holding `core.data_export.approve` on
// HQ through a standard grant (core.decide_data_export()); and the release
// that refuses an export without that approval, after its 24-hour window or
// larger than approved (core.release_data_export()). A bulk export (more
// than 500 people or more than one tenant) alerts every security auditor.
// The modules that build exports (tasks 52 and 66) call requestDataExport()
// and releaseDataExport() in their own transactions; the approver routes
// call decideDataExport().

/** Counts come back as bigint text; every count is capped far below 2^53. */
function count(value: string | number): number {
  return typeof value === 'number' ? value : Number(value);
}

function countOrNull(value: string | number | null): number | null {
  return value === null ? null : count(value);
}

interface ExportRow extends Record<string, unknown> {
  id_out: string;
  tenant_id_out: string;
  kind_out: DataExportKind;
  purpose_code_out: string;
  requested_by_out: string;
  requested_at_ms: number;
  subject_count_out: string | number;
  tenant_count_out: string | number;
  row_count_out: string | number;
  contains_personal_data_out: boolean;
  is_bulk_out: boolean;
  status_out: DataExportStatus;
  expires_at_ms: number;
  decided_by_out: string | null;
  decided_at_ms: number | null;
  released_at_ms: number | null;
  released_subject_count_out: string | number | null;
  released_tenant_count_out: string | number | null;
  released_row_count_out: string | number | null;
}

function toExport(row: ExportRow): DataExport {
  return {
    id: row.id_out,
    tenantId: row.tenant_id_out,
    kind: row.kind_out,
    purposeCode: row.purpose_code_out,
    requestedBy: row.requested_by_out,
    requestedAt: iso(row.requested_at_ms),
    subjectCount: count(row.subject_count_out),
    tenantCount: count(row.tenant_count_out),
    rowCount: count(row.row_count_out),
    containsPersonalData: row.contains_personal_data_out,
    isBulk: row.is_bulk_out,
    status: row.status_out,
    expiresAt: iso(row.expires_at_ms),
    decidedBy: row.decided_by_out,
    decidedAt: isoOrNull(row.decided_at_ms),
    releasedAt: isoOrNull(row.released_at_ms),
    releasedSubjectCount: countOrNull(row.released_subject_count_out),
    releasedTenantCount: countOrNull(row.released_tenant_count_out),
    releasedRowCount: countOrNull(row.released_row_count_out),
  };
}

const MS = (column: string) =>
  sql.raw(`(extract(epoch FROM v.${column}_out) * 1000)::float8 AS ${column}_ms`);

/** Reads exports through the definer view (approvers see all, requesters their own). */
async function readExports(
  tx: ContextTransaction,
  filter: {
    readonly exportId?: string;
    readonly afterId?: string;
    readonly status?: DataExportStatus;
    readonly limit: number;
  },
): Promise<DataExport[]> {
  const result = await tx.execute<ExportRow>(
    sql`SELECT v.id_out::text, v.tenant_id_out::text, v.kind_out, v.purpose_code_out,
               v.requested_by_out::text, ${MS('requested_at')},
               v.subject_count_out, v.tenant_count_out, v.row_count_out,
               v.contains_personal_data_out, v.is_bulk_out, v.status_out, ${MS('expires_at')},
               v.decided_by_out::text, ${MS('decided_at')}, ${MS('released_at')},
               v.released_subject_count_out, v.released_tenant_count_out,
               v.released_row_count_out
          FROM core.data_exports_view(
                 ${filter.exportId ?? null}::uuid, ${filter.afterId ?? null}::uuid,
                 ${filter.status ?? null}::text, ${filter.limit}::integer) v`,
  );
  return result.rows.map(toExport);
}

async function reread(db: Database, caller: StaffCaller, exportId: string) {
  const [found] = await refusalsMapped(() =>
    withTransactionContext(db, staffContext(caller), (tx) =>
      readExports(tx, { exportId, limit: 1 }),
    ),
  );
  if (found === undefined) throw new NotFoundException();
  return found;
}

/** What a module states when it asks for an export. */
export interface RequestDataExportInput {
  /** Whose data: one tenant, or HQ for an export across tenants. */
  readonly tenantId: string;
  readonly kind: DataExportKind;
  /** A code such as `annual_report` (TEN-05: purpose-bound). */
  readonly purposeCode: string;
  readonly subjectCount: number;
  readonly tenantCount: number;
  readonly rowCount: number;
  readonly containsPersonalData: boolean;
}

/**
 * Asks for an export as the signed-in caller of `tx`
 * (core.request_data_export); returns its id. Refused without the kind's
 * permission, above the size caps or the requester's rate limit.
 */
export async function requestDataExport(
  tx: ContextTransaction,
  input: RequestDataExportInput,
): Promise<string> {
  const result = await tx.execute<{ id: string }>(
    sql`SELECT core.request_data_export(
              ${input.tenantId}::uuid, ${input.kind}, ${input.purposeCode},
              ${input.subjectCount}::bigint, ${input.tenantCount}::bigint,
              ${input.rowCount}::bigint, ${input.containsPersonalData})::text AS id`,
  );
  return result.rows[0]!.id;
}

/** What a module actually produced for an approved export. */
export interface ReleaseDataExportInput {
  readonly exportId: string;
  readonly subjectCount: number;
  readonly tenantCount: number;
  readonly rowCount: number;
}

/**
 * Records, as the requester, that the approved export was produced
 * (core.release_data_export): refused without the second approval
 * (`core.export_not_approved`), after the approval's 24 hours or larger
 * than approved. Call it in the transaction that stores the package.
 */
export async function releaseDataExport(
  tx: ContextTransaction,
  input: ReleaseDataExportInput,
): Promise<void> {
  await tx.execute(
    sql`SELECT core.release_data_export(${input.exportId}::uuid, ${input.subjectCount}::bigint,
                                        ${input.tenantCount}::bigint, ${input.rowCount}::bigint)`,
  );
}

/** A decided or replayed export. */
export interface DataExportOutcome {
  readonly outcome: IdempotentOutcome<unknown>;
  readonly dataExport: DataExport;
}

/** Approves or rejects an export as the caller (core.decide_data_export); the database checks who may. */
export async function decideDataExport(
  db: Database,
  request: StaffWriteRequest,
  exportId: string,
  action: 'approve' | 'reject',
): Promise<DataExportOutcome> {
  const outcome = await staffWrite(
    db,
    request,
    { statusCode: 200, resourceType: 'core.data_export' },
    async (tx) => {
      await tx.execute(
        sql`SELECT core.decide_data_export(${exportId}::uuid, ${action === 'approve'})`,
      );
      return { id: exportId, value: undefined };
    },
  );
  return { outcome, dataExport: await reread(db, request.caller, resourceIdOf(outcome)) };
}

/** One export, or 404. */
export function readDataExport(
  db: Database,
  caller: StaffCaller,
  exportId: string,
): Promise<DataExport> {
  return reread(db, caller, exportId);
}

/** Exports in id order (keyset pages, D19), optionally of one status. */
export function listDataExports(
  db: Database,
  caller: StaffCaller,
  query: { readonly limit: number; readonly afterId?: string; readonly status?: DataExportStatus },
): Promise<DataExport[]> {
  return refusalsMapped(() =>
    withTransactionContext(db, staffContext(caller), (tx) =>
      readExports(tx, {
        limit: query.limit + 1,
        ...(query.afterId === undefined ? {} : { afterId: query.afterId }),
        ...(query.status === undefined ? {} : { status: query.status }),
      }),
    ),
  );
}
