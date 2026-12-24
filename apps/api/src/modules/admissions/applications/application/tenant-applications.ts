import { NotFoundException } from '@nestjs/common';
import type { ApplicationStatus, StaffApplication, StaffApplicationSummary } from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import {
  getCorrelationId,
  withTransactionContext,
  writeAuditEvent,
  type ContextTransaction,
  type Database,
  type PersonalDataKeyStore,
} from '../../../../platform/index.js';
import { staffContext, type ApplicationStaffCaller } from './application-access.js';
import {
  APPLICATION_COLUMNS,
  applicationRow,
  decryptAnswers,
  documentRows,
  historyRows,
  toDocuments,
  toHistory,
  toStaffSummary,
  type ApplicationRow,
} from './application-rows.js';

// The handling tenant's reads of its applications (Milestone 1 task 24;
// TEN-01, SEC-07).

/** One page of the applications the tenant handles, newest first (`limit + 1` rows read). */
export async function listTenantApplications(
  db: Database,
  caller: ApplicationStaffCaller,
  tenantId: string,
  query: {
    readonly limit: number;
    readonly beforeId?: string;
    readonly status?: ApplicationStatus;
  },
): Promise<StaffApplicationSummary[]> {
  const rows = await withTransactionContext(db, staffContext(caller, tenantId), async (tx) => {
    const result = await tx.execute<ApplicationRow>(
      sql`SELECT ${APPLICATION_COLUMNS} FROM admissions.applications a
           WHERE a.handling_tenant_id = ${tenantId}::uuid
             AND a.status NOT IN ('draft', 'withdrawn')
             ${query.beforeId === undefined ? sql`` : sql`AND a.id < ${query.beforeId}::uuid`}
             ${query.status === undefined ? sql`` : sql`AND a.status = ${query.status}`}
           ORDER BY a.id DESC
           LIMIT ${query.limit + 1}`,
    );
    return result.rows;
  });
  return rows.map(toStaffSummary);
}

/**
 * Staff read the applicant's decrypted answers: every read is a
 * data-access event on the tenant's stream, IDs only (SEC-07; security
 * review of task 24), committed before the answers are returned.
 */
async function auditStaffRead(
  tx: ContextTransaction,
  caller: ApplicationStaffCaller,
  tenantId: string,
  applicationId: string,
): Promise<void> {
  const correlationId = getCorrelationId();
  await writeAuditEvent(tx, {
    tenantId,
    occurredAt: new Date(),
    category: 'data_access',
    action: 'admissions.application.read',
    outcome: 'success',
    severity: 'info',
    actor: { type: 'person', id: caller.personId },
    target: { type: 'admissions.application', id: applicationId, tenantId },
    route: '/v1/tenants/{tenantId}/applications/{applicationId}',
    ...(correlationId === undefined ? {} : { correlationId }),
  });
}

/**
 * One application the tenant handles (404 for any other, a draft or a
 * withdrawn one included). The answers are decrypted for the reader (metered per person)
 * and every read is audited, so `db` is the writer.
 */
export async function readTenantApplication(
  db: Database,
  keyStore: PersonalDataKeyStore,
  caller: ApplicationStaffCaller,
  tenantId: string,
  applicationId: string,
): Promise<StaffApplication> {
  const context = staffContext(caller, tenantId);
  const { row, documents, history } = await withTransactionContext(db, context, async (tx) => {
    const found = await applicationRow(tx, applicationId);
    // A withdrawn application is no longer the franchise's (commit security
    // review of task 24; the database policy hides it too).
    if (
      found === undefined ||
      found.handling_tenant_id !== tenantId ||
      found.status === 'draft' ||
      found.status === 'withdrawn'
    ) {
      throw new NotFoundException();
    }
    await auditStaffRead(tx, caller, tenantId, applicationId);
    return {
      row: found,
      documents: await documentRows(tx, applicationId),
      history: await historyRows(tx, applicationId),
    };
  });
  const summary = toStaffSummary(row);
  return {
    id: summary.id,
    applicationNumber: summary.applicationNumber,
    personId: summary.personId,
    catalogEntryId: row.catalog_entry_id,
    intakeId: summary.intakeId,
    programVersionId: summary.programVersionId,
    handlingTenantId: summary.handlingTenantId,
    leadId: row.lead_id,
    status: summary.status,
    formAnswers: await decryptAnswers(keyStore, caller.personId, row),
    privacyNoticeVersionId: row.policy_version_id,
    // Staff never read the applicant's uploads here: they download each
    // document through the eligibility routes (task 26), whose definer
    // checks again that the file is the applicant's own clean upload of the
    // document's purpose, and audits the link.
    documents: toDocuments(documents, new Map()),
    history: toHistory(history),
    submittedAt: summary.submittedAt,
    updatedAt: summary.updatedAt,
  };
}
