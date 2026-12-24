import { ConflictException, NotFoundException } from '@nestjs/common';
import { readOwnDataKeyId } from '../../../identity/index.js';
import {
  HQ_TENANT_ID,
  executeIdempotent,
  type ContextTransaction,
  type Database,
  type PersonalDataKeyStore,
} from '../../../../platform/index.js';
import { auditRoute } from '../../shared/application/admissions-common.js';
import {
  auditApplication,
  selfContext,
  type ApplicantCaller,
  type ApplicantWrite,
  type ApplicationOutcome,
} from './application-access.js';
import { mapped } from './application-errors.js';
import { ownRow, type ApplicationRow } from './application-rows.js';
import { respond } from './own-applications.js';

// The shared step of the applicant's writes on their own application
// (Milestone 1 task 24): one idempotent transaction with the module's own
// key, the locked row and one audit event.

/** The person's own data key, read through the identity module (D9). */
export async function personKey(db: Database, caller: ApplicantCaller): Promise<string> {
  const dekId = await readOwnDataKeyId(db, caller.personId);
  if (dekId === undefined) throw new NotFoundException();
  return dekId;
}

/** One applicant write on their own application, with its key and audit event. */
export async function applicantWrite(
  db: Database,
  keyStore: PersonalDataKeyStore,
  write: ApplicantWrite,
  applicationId: string,
  action: string,
  work: (tx: ContextTransaction, row: ApplicationRow) => Promise<void>,
): Promise<ApplicationOutcome> {
  const { caller } = write;
  const outcome = await mapped(() =>
    executeIdempotent(
      db,
      selfContext(caller),
      { ...write.idempotency, tenantId: HQ_TENANT_ID, principalId: caller.personId },
      async (tx) => {
        const row = await ownRow(tx, caller, applicationId, true);
        await work(tx, row);
        await auditApplication(tx, {
          tenantId: HQ_TENANT_ID,
          personId: caller.personId,
          action,
          applicationId,
          route: auditRoute(write.idempotency),
        });
        return {
          result: {
            statusCode: 200,
            resourceType: 'admissions.application',
            resourceId: applicationId,
          },
          value: applicationId,
        };
      },
      { keySchema: 'admissions' },
    ),
  );
  return respond(db, keyStore, caller, outcome);
}

/** The application is still a draft and the caller read its current version. */
export function assertDraftVersion(row: ApplicationRow, rowVersion: number): void {
  assertDraft(row);
  if (Number(row.row_version) !== rowVersion) {
    throw new ConflictException({ code: 'admissions.version_conflict' });
  }
}

/** The application is still a draft (documents change only then). */
export function assertDraft(row: ApplicationRow): void {
  if (row.status !== 'draft') {
    throw new ConflictException({ code: 'admissions.application_not_editable' });
  }
}
