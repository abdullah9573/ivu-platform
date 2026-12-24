import type { Application, ApplicationStatus, ApplicationSummary } from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import {
  withTransactionContext,
  type Database,
  type IdempotentOutcome,
  type PersonalDataKeyStore,
} from '../../../../platform/index.js';
import { iso, isoOrNull } from '../../shared/application/admissions-common.js';
import { allowedApplicantActions } from '../domain/application-rules.js';
import {
  selfContext,
  type ApplicantCaller,
  type ApplicationOutcome,
} from './application-access.js';
import {
  APPLICATION_COLUMNS,
  decryptAnswers,
  documentFacts,
  documentRows,
  historyRows,
  ownRow,
  toDocuments,
  toHistory,
  toSummary,
  type ApplicationRow,
} from './application-rows.js';

// The applicant's reads of their own applications (Milestone 1 task 24;
// self policies, data model 4.3).

/** Reads the caller's own application in full. */
export async function readOwnApplication(
  db: Database,
  keyStore: PersonalDataKeyStore,
  caller: ApplicantCaller,
  applicationId: string,
): Promise<Application> {
  const context = selfContext(caller);
  const { row, documents, history, liveOffer } = await withTransactionContext(
    db,
    context,
    async (tx) => {
      const own = await ownRow(tx, caller, applicationId);
      // A live (issued or accepted) offer is answered, never withdrawn (task 27).
      const live = await tx.execute<{ live: boolean }>(
        sql`SELECT EXISTS (SELECT 1 FROM admissions.offers o
                          WHERE o.application_id = ${applicationId}::uuid
                            AND o.status IN ('issued', 'accepted')) AS live`,
      );
      return {
        row: own,
        documents: await documentRows(tx, applicationId),
        history: await historyRows(tx, applicationId),
        liveOffer: live.rows[0]?.live === true,
      };
    },
  );
  const facts = await documentFacts(db, context, documents);
  const accepted = row.policy_version_id !== null;
  return {
    id: row.id,
    applicationNumber: row.application_number,
    catalogEntryId: row.catalog_entry_id,
    intakeId: row.intake_id,
    programVersionId: row.program_version_id,
    status: row.status,
    formAnswers: await decryptAnswers(keyStore, caller.personId, row),
    privacyNoticeVersionId: row.policy_version_id,
    privacyNoticeAcceptedAt: isoOrNull(row.policy_accepted_at),
    documents: toDocuments(documents, facts),
    history: toHistory(history),
    allowedActions: allowedApplicantActions(row.status, accepted, liveOffer),
    rowVersion: Number(row.row_version),
    submittedAt: isoOrNull(row.submitted_at),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

/** One page of the caller's own applications, newest first (`limit + 1` rows read). */
export async function listOwnApplications(
  db: Database,
  caller: ApplicantCaller,
  query: {
    readonly limit: number;
    readonly beforeId?: string;
    readonly status?: ApplicationStatus;
  },
): Promise<ApplicationSummary[]> {
  const rows = await withTransactionContext(db, selfContext(caller), async (tx) => {
    const result = await tx.execute<ApplicationRow>(
      sql`SELECT ${APPLICATION_COLUMNS} FROM admissions.applications a
           WHERE a.person_id = ${caller.personId}::uuid
             ${query.beforeId === undefined ? sql`` : sql`AND a.id < ${query.beforeId}::uuid`}
             ${query.status === undefined ? sql`` : sql`AND a.status = ${query.status}`}
           ORDER BY a.id DESC
           LIMIT ${query.limit + 1}`,
    );
    return result.rows;
  });
  return rows.map(toSummary);
}

/** A write's outcome with the application as it now stands. */
export async function respond(
  db: Database,
  keyStore: PersonalDataKeyStore,
  caller: ApplicantCaller,
  outcome: IdempotentOutcome<string>,
): Promise<ApplicationOutcome> {
  const applicationId = outcome.result.resourceId;
  if (applicationId === null) throw new Error('admissions.result_invalid');
  return {
    outcome,
    application: await readOwnApplication(db, keyStore, caller, applicationId),
  };
}
