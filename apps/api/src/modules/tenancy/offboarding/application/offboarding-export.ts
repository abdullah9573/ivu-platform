import { createHash } from 'node:crypto';
import { ConflictException, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import type {
  Offboarding,
  OffboardingExportDetails,
  RequestOffboardingExportRequest,
} from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import {
  HQ_TENANT_ID,
  withTransactionContext,
  type Database,
  type TransactionContext,
} from '../../../../platform/index.js';
import { offboardingExportAdmissions } from '../../../admissions/index.js';
import { offboardingExportInvoices } from '../../../finance/index.js';
import { offboardingExportEnrollments } from '../../../sis/index.js';
import { offboardingCsv, type OffboardingCsvRow } from '../domain/offboarding-csv.js';
import {
  UUID,
  auditOffboarding,
  hqContext,
  mapped,
  offboardingWrite,
  storedOrRefused,
  type OffboardingCaller,
  type OffboardingOutcome,
  type OffboardingWrite,
} from './offboarding-access.js';
import { insertEvidence, openRow, withChecklist } from './offboarding-checklist.js';

// The optional export of the franchise's own operational records, through
// core.data_exports (Milestone 1 tasks 52 and 57; TEN-05, TEN-09).

/** Each source reader returns at most this many rows plus one (the definers' LIMIT). */
const MAX_SOURCE_ROWS = 100000;

/** The package rows and its counts. */
interface ExportRows {
  rows: OffboardingCsvRow[];
  records: number;
  subjects: number;
}

/**
 * The franchise's own operational records, read module by module (D9):
 * counts per record type and status, or (`detailed`, only under an approved
 * export with a recorded lawful basis, checked by each definer) one row per
 * record with the student numbers.
 */
async function exportRows(
  db: Database,
  context: TransactionContext,
  tenantId: string,
  detailed: boolean,
): Promise<ExportRows> {
  const admissions = await offboardingExportAdmissions(db, context, tenantId, detailed);
  const enrollments = await offboardingExportEnrollments(db, context, tenantId, detailed);
  const invoices = await offboardingExportInvoices(db, context, tenantId, detailed);
  if (
    admissions.length > 2 * MAX_SOURCE_ROWS ||
    enrollments.length > MAX_SOURCE_ROWS ||
    invoices.length > MAX_SOURCE_ROWS
  ) {
    throw new UnprocessableEntityException({ code: 'core.export_too_large' });
  }
  const rows: OffboardingCsvRow[] = [...admissions, ...enrollments, ...invoices].map((row) => ({
    recordType: row.recordType,
    recordId: row.recordId,
    status: row.status,
    code: row.code,
    date: row.date,
    endDate: row.endDate,
    count: row.count,
  }));
  const records = rows.reduce((sum, row) => sum + row.count, 0);
  // People in the package (the export's size cap and bulk rule, task 57):
  // per record, the distinct applicants, students and people billed plus
  // one per unconverted lead (its person is unknown); for counts, the
  // conservative sum of every person-linked record.
  const subjects = detailed
    ? new Set(
        [...admissions, ...enrollments, ...invoices]
          .map((row) => row.personId)
          .filter((id) => id !== null),
      ).size +
      admissions.filter((row) => row.recordType === 'lead' && row.status !== 'converted').length
    : records;
  return { rows, records, subjects };
}

/**
 * Asks for the export of the franchise's own operational records (task 57
 * path: a second person approves at /v1/data-exports) to the recipient HQ
 * verified; student numbers only under a recorded lawful basis.
 */
export async function requestOffboardingExport(
  db: Database,
  write: OffboardingWrite,
  body: RequestOffboardingExportRequest,
): Promise<OffboardingOutcome<Offboarding>> {
  const context = hqContext(write.caller, write.tenantId);
  const row = await openRow(db, context, write.tenantId);
  if (row.export_id !== null) {
    return withChecklist(
      db,
      write,
      await storedOrRefused(db, write, 201, 'core.offboarding_export_exists'),
    );
  }
  // Sized from the counts now: per-record rows are read only once an
  // approval with a recorded lawful basis exists (at the release).
  const detailed = body.includePersonalData;
  const counted = await mapped(() => exportRows(db, context, write.tenantId, false));
  // Every person-linked record counts as a person until the release
  // counts the distinct people (conservative, so the caps and the bulk
  // rule of task 57 always apply).
  const sized = {
    rows: detailed ? counted.records : counted.rows.length,
    subjects: counted.records,
  };
  const outcome = await offboardingWrite(db, write, 201, async (tx) => {
    const requested = await tx.execute<{ id: string }>(
      sql`SELECT core.request_offboarding_export(
                   ${write.tenantId}::uuid, ${body.purposeCode},
                   ${body.recipientPersonId}::uuid, ${detailed},
                   ${body.lawfulBasis ?? null}, ${body.lawfulBasisRef ?? null},
                   ${sized.subjects}::bigint, ${sized.rows}::bigint)::text AS id`,
    );
    const exportId = requested.rows[0]!.id;
    await tx.execute(
      sql`UPDATE core.tenant_offboardings o
             SET export_id = ${exportId}::uuid, row_version = o.row_version + 1,
                 updated_at = pg_catalog.now()
           WHERE o.tenant_id = ${write.tenantId}::uuid AND o.id = ${row.id}::uuid`,
    );
    await auditOffboarding(tx, write, {
      action: 'core.offboarding.export_requested',
      targetId: row.id,
      reasonCode: body.purposeCode,
    });
    return row.id;
  });
  return withChecklist(db, write, outcome);
}

/** The export's status and whether it holds personal data, or 404. */
async function exportFacts(
  db: Database,
  context: TransactionContext,
  exportId: string,
): Promise<{ status: string; personal: boolean }> {
  const facts = await withTransactionContext(db, context, async (tx) => {
    const result = await tx.execute<{ status: string; personal: boolean }>(
      sql`SELECT f.status_out AS status, f.contains_personal_data_out AS personal
            FROM core.offboarding_export_facts(${exportId}::uuid) f`,
    );
    return result.rows[0];
  });
  if (facts === undefined) throw new NotFoundException();
  return facts;
}

/** The package as CSV with its SHA-256, at most 5 MiB. */
function buildPackage(built: ExportRows): { csv: Buffer; sha: Buffer } {
  const csv = Buffer.from(offboardingCsv(built.rows), 'utf8');
  if (csv.length > 5242880)
    throw new UnprocessableEntityException({ code: 'core.export_too_large' });
  return { csv, sha: createHash('sha256').update(csv).digest() };
}

/**
 * Releases the approved export: builds the package from the franchise's
 * records now, stores it once and releases the core export with the
 * package's own counts (never more than approved), in one transaction.
 */
export async function releaseOffboardingExport(
  db: Database,
  write: OffboardingWrite,
): Promise<OffboardingOutcome<Offboarding>> {
  const context = hqContext(write.caller, write.tenantId);
  const row = await openRow(db, context, write.tenantId);
  if (row.export_id === null) {
    throw new ConflictException({ code: 'core.offboarding_export_missing' });
  }
  const exportId = row.export_id;
  const facts = await exportFacts(db, context, exportId);
  if (facts.status === 'ready') {
    return withChecklist(
      db,
      write,
      await storedOrRefused(db, write, 200, 'core.offboarding_export_released'),
    );
  }
  // Student numbers only for an export whose lawful basis is recorded (the
  // core CHECK refused any other approval).
  if (facts.status !== 'approved') {
    throw new ConflictException({ code: 'core.export_not_approved' });
  }
  const detailed = facts.personal;
  const built = await mapped(() => exportRows(db, context, write.tenantId, detailed));
  const { csv, sha } = buildPackage(built);
  const outcome = await offboardingWrite(db, write, 200, async (tx) => {
    await tx.execute(
      sql`INSERT INTO core.tenant_offboarding_packages (tenant_id, data_export_id, package,
                                                         package_sha256, row_count, subject_count,
                                                         created_by)
          VALUES (${write.tenantId}::uuid, ${exportId}::uuid, ${csv}, ${sha},
                  ${built.rows.length}, ${built.subjects}, ${write.caller.personId}::uuid)`,
    );
    await tx.execute(
      sql`SELECT core.release_data_export(${exportId}::uuid, ${built.subjects}::bigint, 1::bigint,
                                          ${built.rows.length}::bigint)`,
    );
    await insertEvidence(tx, write, row.id, 'export', [
      {
        category: detailed ? 'operational_records_per_record' : 'operational_record_counts',
        disposition: 'exported',
        itemCount: built.rows.length,
      },
    ]);
    await auditOffboarding(tx, write, {
      action: 'core.offboarding.export_released',
      targetId: row.id,
    });
    return row.id;
  });
  return withChecklist(db, write, outcome);
}

/** One row of core.offboarding_export_details(). */
interface ExportDetailsRow extends Record<string, unknown> {
  export_id_out: string;
  tenant_id_out: string;
  status_out: string;
  requested_by_out: string;
  recipient_person_id_out: string | null;
  contains_personal_data_out: boolean;
  lawful_basis_out: 'data_processing_agreement' | 'exit_agreement' | null;
  lawful_basis_ref_out: string | null;
  subject_count_out: string;
  row_count_out: string;
}

/**
 * What the second approver checks before approving an offboarding export
 * at /v1/data-exports: the recipient, the lawful basis and the size (TEN-05
 * four eyes on who receives the data). For a holder of
 * `core.data_export.approve` or the requester; anyone else gets 404.
 */
export async function readOffboardingExportDetails(
  db: Database,
  caller: OffboardingCaller,
  exportId: string,
): Promise<OffboardingExportDetails> {
  if (!UUID.test(exportId) || !caller.tenantIds.includes(HQ_TENANT_ID)) {
    throw new NotFoundException();
  }
  const context: TransactionContext = {
    tenantIds: caller.tenantIds,
    personId: caller.personId,
    scopeAll: false,
  };
  const row = await withTransactionContext(db, context, async (tx) => {
    const result = await tx.execute<ExportDetailsRow>(
      sql`SELECT d.export_id_out::text, d.tenant_id_out::text, d.status_out,
                 d.requested_by_out::text, d.recipient_person_id_out::text,
                 d.contains_personal_data_out, d.lawful_basis_out, d.lawful_basis_ref_out,
                 d.subject_count_out::text, d.row_count_out::text
            FROM core.offboarding_export_details(${exportId}::uuid) d`,
    );
    return result.rows[0];
  });
  if (row === undefined) throw new NotFoundException();
  return {
    exportId: row.export_id_out,
    tenantId: row.tenant_id_out,
    status: row.status_out,
    requestedBy: row.requested_by_out,
    recipientPersonId: row.recipient_person_id_out,
    containsPersonalData: row.contains_personal_data_out,
    lawfulBasis: row.lawful_basis_out,
    lawfulBasisRef: row.lawful_basis_ref_out,
    subjectCount: Number(row.subject_count_out),
    rowCount: Number(row.row_count_out),
  };
}
