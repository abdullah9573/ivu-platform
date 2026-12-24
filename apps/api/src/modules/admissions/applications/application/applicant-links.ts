import { Logger } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { indexOwnIdentity } from '../../../identity/index.js';
import {
  withTransactionContext,
  type Database,
  type PersonalDataKeyStore,
  type TransactionContext,
} from '../../../../platform/index.js';
import { flagDuplicatePersons } from '../../duplicate-persons/application/duplicate-persons.js';
import { selfContext, type ApplicantCaller } from './application-access.js';
import { decryptAnswers, ownRow } from './application-rows.js';

// What follows an applicant's submission, withdrawal or HQ reassignment in
// transactions of other modules (D9): the person links in core and the
// duplicate-person check (Milestone 1 tasks 24 and 25).

/** The logger of the follow-ups: codes only, never personal data. */
export const applicationsLogger = new Logger('Admissions');

/**
 * Brings the applicant's person links in line with the application's
 * handling tenant (core.link_applicant(), a core-only transaction, D9).
 * Safe to repeat; a replayed submission runs it again, so a link missed by
 * a failure is repaired.
 */
export async function linkApplicant(
  db: Database,
  context: TransactionContext,
  applicationId: string,
): Promise<void> {
  await withTransactionContext(db, context, (tx) =>
    tx.execute(sql`SELECT core.link_applicant(${applicationId}::uuid)`),
  );
}

/**
 * Duplicate-person detection after a submission (Milestone 1 task 25; D14,
 * D23): the applicant's identity HMAC (their name and the birth date they
 * gave) goes to core in a core transaction, then admissions flags any
 * matching person to HQ in an admissions transaction (D9). Neither step
 * answers anything to the applicant, and the handling franchise never
 * sees a flag: the submission's answer is the same with or without a
 * match. Safe to repeat; a replayed submission runs it again, so a flag
 * missed by a failure is raised then.
 */
async function detectDuplicatePersonNow(
  db: Database,
  keyStore: PersonalDataKeyStore,
  caller: ApplicantCaller,
  applicationId: string,
): Promise<void> {
  const row = await withTransactionContext(db, selfContext(caller), (tx) =>
    ownRow(tx, caller, applicationId),
  );
  if (row.status === 'draft' || row.status === 'withdrawn') return;
  const answers = await decryptAnswers(keyStore, caller.personId, row);
  if (answers?.birthDate == null) return;
  const indexed = await indexOwnIdentity(
    db,
    keyStore,
    caller.personId,
    applicationId,
    answers.birthDate,
  );
  if (indexed) await flagDuplicatePersons(db, caller.personId, applicationId);
}

/**
 * Runs detection without ever changing the submission's answer: a failure
 * (a key-store outage, a lock conflict) is logged with a code only and
 * never reaches the applicant, so no error tells them a match exists
 * (security and domain review of task 25). The worker's sweep
 * (`admissions-duplicate-persons`) raises a missed flag; a replay of the
 * submission sets a missed identity HMAC.
 */
export async function detectDuplicatePerson(
  db: Database,
  keyStore: PersonalDataKeyStore,
  caller: ApplicantCaller,
  applicationId: string,
): Promise<void> {
  try {
    await detectDuplicatePersonNow(db, keyStore, caller, applicationId);
  } catch {
    applicationsLogger.warn('admissions.duplicate_detection_failed');
  }
}
