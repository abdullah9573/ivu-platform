import { NotFoundException } from '@nestjs/common';
import type {
  AdmissionsDocument,
  AdmissionsDocumentKind,
  ApplicationEvent,
  ApplicationStatus,
  ApplicationSummary,
  FormAnswers,
  StaffApplicationSummary,
} from '@ivu/contracts';
import { FormAnswersSchema } from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import { readFileFacts, type FileFacts } from '../../../files/index.js';
import {
  HQ_TENANT_ID,
  KeyStoreError,
  storedCiphertext,
  type ContextTransaction,
  type Database,
  type PersonalDataKeyStore,
  type TransactionContext,
} from '../../../../platform/index.js';
import { iso, isoOrNull } from '../../shared/application/admissions-common.js';
import type { ApplicantCaller } from './application-access.js';

// The application rows the use cases read, and their API views (Milestone 1
// task 24; data model 2.6, 2.19.4).

/** One `admissions.applications` row as the API reads it. */
export interface ApplicationRow extends Record<string, unknown> {
  id: string;
  person_id: string;
  catalog_entry_id: string;
  intake_id: string;
  program_version_id: string;
  handling_tenant_id: string | null;
  lead_id: string | null;
  application_number: string | null;
  policy_version_id: string | null;
  policy_accepted_at: string | Date | null;
  answers_dek_id: string | null;
  form_answers_enc: Buffer | null;
  status: ApplicationStatus;
  submitted_at: string | Date | null;
  row_version: number;
  created_at: string | Date;
  updated_at: string | Date;
}

/** The select list of an ApplicationRow (table alias `a`). */
export const APPLICATION_COLUMNS = sql`a.id::text, a.person_id::text, a.catalog_entry_id::text,
  a.intake_id::text, a.program_version_id::text, a.handling_tenant_id::text, a.lead_id::text,
  a.application_number, a.policy_version_id::text, a.policy_accepted_at, a.answers_dek_id::text,
  a.form_answers_enc, a.status, a.submitted_at, a.row_version, a.created_at, a.updated_at`;

/** One application as the caller's RLS shows it, optionally locked for the write. */
export async function applicationRow(
  tx: ContextTransaction,
  applicationId: string,
  lock = false,
): Promise<ApplicationRow | undefined> {
  const result = await tx.execute<ApplicationRow>(
    lock
      ? sql`SELECT ${APPLICATION_COLUMNS} FROM admissions.applications a
             WHERE a.id = ${applicationId}::uuid FOR NO KEY UPDATE`
      : sql`SELECT ${APPLICATION_COLUMNS} FROM admissions.applications a
             WHERE a.id = ${applicationId}::uuid`,
  );
  return result.rows[0];
}

/** The caller's own application, or 404 (RLS shows only their own; the check repeats it). */
export async function ownRow(
  tx: ContextTransaction,
  caller: ApplicantCaller,
  applicationId: string,
  lock = false,
): Promise<ApplicationRow> {
  const row = await applicationRow(tx, applicationId, lock);
  if (row === undefined || row.person_id !== caller.personId) throw new NotFoundException();
  return row;
}

/** One attached document. */
export interface DocumentRow extends Record<string, unknown> {
  id: string;
  kind: AdmissionsDocumentKind;
  file_id: string;
  created_at: string | Date;
}

/** The documents attached to an application, oldest first. */
export async function documentRows(
  tx: ContextTransaction,
  applicationId: string,
): Promise<DocumentRow[]> {
  const result = await tx.execute<DocumentRow>(
    sql`SELECT d.id::text, d.kind, d.file_id::text, d.created_at
          FROM admissions.application_documents d
         WHERE d.application_id = ${applicationId}::uuid
         ORDER BY d.created_at, d.id`,
  );
  return result.rows;
}

/** The attached documents as one comparable value: id, kind and file of each. */
export function documentSnapshot(rows: readonly DocumentRow[]): string {
  return rows
    .map((row) => `${row.id}:${row.kind}:${row.file_id}`)
    .sort()
    .join(',');
}

/** One status or handler change of an application. */
export interface HistoryRow extends Record<string, unknown> {
  entity_type: string;
  to_status: ApplicationStatus;
  effective_at: string | Date;
}

/** The application's status and handler timeline, oldest first. */
export async function historyRows(
  tx: ContextTransaction,
  applicationId: string,
): Promise<HistoryRow[]> {
  const result = await tx.execute<HistoryRow>(
    sql`SELECT h.entity_type, h.to_status, h.effective_at
          FROM admissions.status_history h
         WHERE h.tenant_id = ${HQ_TENANT_ID}::uuid
           AND h.entity_type IN ('admissions.application', 'admissions.application_handler')
           AND h.entity_id = ${applicationId}::uuid
         ORDER BY h.effective_at, h.id`,
  );
  return result.rows;
}

/** The timeline as the API shows it. */
export function toHistory(rows: readonly HistoryRow[]): ApplicationEvent[] {
  return rows.map((row) => ({
    kind: row.entity_type === 'admissions.application_handler' ? 'reassigned' : 'status',
    status: row.to_status,
    at: iso(row.effective_at),
  }));
}

/** The documents as the API shows them, with each file's status when known. */
export function toDocuments(
  rows: readonly DocumentRow[],
  facts: ReadonlyMap<string, FileFacts>,
): AdmissionsDocument[] {
  return rows.map((row) => ({
    id: row.id,
    kind: row.kind,
    fileId: row.file_id,
    fileStatus: facts.get(row.file_id)?.status ?? 'unknown',
    attachedAt: iso(row.created_at),
  }));
}

/** The applicant's summary of one application. */
export function toSummary(row: ApplicationRow): ApplicationSummary {
  return {
    id: row.id,
    applicationNumber: row.application_number,
    catalogEntryId: row.catalog_entry_id,
    intakeId: row.intake_id,
    programVersionId: row.program_version_id,
    status: row.status,
    submittedAt: isoOrNull(row.submitted_at),
    updatedAt: iso(row.updated_at),
  };
}

/** The handling tenant's summary of one submitted application. */
export function toStaffSummary(row: ApplicationRow): StaffApplicationSummary {
  if (row.application_number === null || row.handling_tenant_id === null) {
    throw new Error('admissions.staff_row_invalid');
  }
  return {
    id: row.id,
    applicationNumber: row.application_number,
    personId: row.person_id,
    intakeId: row.intake_id,
    programVersionId: row.program_version_id,
    handlingTenantId: row.handling_tenant_id,
    status: row.status,
    submittedAt: iso(row.submitted_at),
    updatedAt: iso(row.updated_at),
  };
}

/**
 * The draft answers, decrypted for `reader`; null when there are none or
 * the person's key is gone (erasure crypto-shredded them, D14). A key
 * store that is not configured still fails (503).
 */
export async function decryptAnswers(
  keyStore: PersonalDataKeyStore,
  reader: string,
  row: ApplicationRow,
): Promise<FormAnswers | null> {
  if (row.form_answers_enc === null || row.answers_dek_id === null) return null;
  let plain: Buffer;
  try {
    plain = await keyStore.decrypt(
      { kind: 'person', id: reader },
      storedCiphertext(row.answers_dek_id, row.form_answers_enc),
    );
  } catch (error) {
    if (error instanceof KeyStoreError && error.message !== 'keystore.not_configured') return null;
    throw error;
  }
  const parsed = FormAnswersSchema.safeParse(JSON.parse(plain.toString('utf8')));
  return parsed.success ? parsed.data : null;
}

/** Reads the facts of the application's files in a files transaction (D9). */
export function documentFacts(
  db: Database,
  context: TransactionContext,
  documents: readonly DocumentRow[],
): Promise<ReadonlyMap<string, FileFacts>> {
  // Every applicant upload lives on the HQ tenant (self files, task 19).
  return readFileFacts(
    db,
    context,
    HQ_TENANT_ID,
    documents.map((document) => document.file_id),
  );
}
