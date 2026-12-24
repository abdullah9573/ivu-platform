import { ConflictException, UnprocessableEntityException } from '@nestjs/common';
import type { FormAnswers } from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import { readOwnVerifiedEmail } from '../../../identity/index.js';
import {
  HQ_TENANT_ID,
  executeIdempotent,
  normalizeEmail,
  withTransactionContext,
  type ContextTransaction,
  type Database,
  type IdempotentOutcome,
  type PersonalDataKeyStore,
  type TransactionContext,
} from '../../../../platform/index.js';
import { auditRoute } from '../../shared/application/admissions-common.js';
import { isUnderMinimumAge, missingForSubmission, utcDate } from '../domain/application-rules.js';
import {
  auditApplication,
  selfContext,
  systemClock,
  type ApplicantCaller,
  type ApplicantWrite,
  type ApplicationClock,
  type ApplicationOutcome,
} from './application-access.js';
import { mapped } from './application-errors.js';
import {
  assertGateAllows,
  assertIntakeOpen,
  currentNotice,
  noticeOutdated,
  publishedEntry,
  type EntryFacts,
} from './application-market.js';
import {
  decryptAnswers,
  documentFacts,
  documentRows,
  documentSnapshot,
  ownRow,
  type ApplicationRow,
  type DocumentRow,
} from './application-rows.js';
import { detectDuplicatePerson, linkApplicant } from './applicant-links.js';
import { respond } from './own-applications.js';

/** Test seams of the submission (never set by the routes). */
export interface SubmissionHooks {
  /**
   * Runs after the checks and before the locked submission, so a test can
   * change the draft in between (the race the locked re-check refuses).
   */
  readonly afterChecks?: () => Promise<void>;
}

/** The lead blind index of the person's verified email. */
type LeadIndex = { readonly hmac: Buffer; readonly keyVersion: number };

/** The draft as read for the checks. */
interface Draft {
  readonly row: ApplicationRow;
  readonly documents: DocumentRow[];
}

/** What the checks saw; the locked submission refuses any change made since. */
interface SubmissionChecks {
  readonly checkedVersion: number;
  readonly checkedDocuments: string;
  readonly leadIndex: LeadIndex | null;
  readonly marketCountry: string | null;
}

/** The lead blind index of the person's verified email (the key is outside the database). */
async function leadEmailIndex(
  db: Database,
  keyStore: PersonalDataKeyStore,
  caller: ApplicantCaller,
): Promise<LeadIndex | null> {
  const email = await readOwnVerifiedEmail(db, keyStore, caller.personId);
  if (email === undefined) return null;
  const index = await keyStore.blindIndex('lead_email', normalizeEmail(email));
  return { hmac: index.hmac, keyVersion: index.keyVersion };
}

/** Every piece is there and the applicant is old enough; returns the answers. */
async function checkAnswers(
  keyStore: PersonalDataKeyStore,
  caller: ApplicantCaller,
  draft: Draft,
  now: ApplicationClock,
): Promise<FormAnswers> {
  const answers = await decryptAnswers(keyStore, caller.personId, draft.row);
  const missing = missingForSubmission({
    answers,
    privacyNoticeAccepted: draft.row.policy_version_id !== null,
    documentKinds: draft.documents.map((document) => document.kind),
  });
  if (missing.length > 0 || answers === null) {
    throw new UnprocessableEntityException({
      code: 'admissions.application_incomplete',
      errors: missing,
    });
  }
  const today = utcDate(now());
  if (answers.birthDate !== null && isUnderMinimumAge(answers.birthDate, today)) {
    throw new UnprocessableEntityException({ code: 'admissions.applicant_under_18' });
  }
  return answers;
}

/**
 * The entry is still published for the draft's intake, the applicant lives
 * in its market (the delivery country of an online sale is the applicant's,
 * REG-01) and accepted its current notice.
 */
async function checkMarket(
  db: Database,
  context: TransactionContext,
  row: ApplicationRow,
  answers: FormAnswers,
): Promise<EntryFacts> {
  const entry = await publishedEntry(db, context, row.catalog_entry_id);
  if (entry === undefined || entry.intakeId !== row.intake_id) {
    throw new ConflictException({ code: 'admissions.catalog_entry_not_open' });
  }
  if (answers.countryOfResidence !== entry.countryCode) {
    throw new UnprocessableEntityException({
      code: 'admissions.residence_outside_market',
      errors: [{ path: 'formAnswers.countryOfResidence', code: 'not_in_market' }],
    });
  }
  const current = await withTransactionContext(db, context, (tx) =>
    currentNotice(tx, entry.countryCode),
  );
  if (current === null || current !== row.policy_version_id) throw noticeOutdated();
  return entry;
}

/** Every attached file is checked, clean and the applicant's own upload. */
async function checkFiles(
  db: Database,
  context: TransactionContext,
  caller: ApplicantCaller,
  documents: readonly DocumentRow[],
): Promise<void> {
  const checkedFiles = new Set(documents.map((document) => document.file_id));
  const facts = await documentFacts(db, context, documents);
  for (const fileId of checkedFiles) {
    const file = facts.get(fileId);
    if (file?.status !== 'available' || file.uploadedBy !== caller.personId) {
      throw new ConflictException({ code: 'admissions.documents_not_checked' });
    }
  }
}

/** Runs every check before the definer; a submitted application skips them. */
async function checkSubmission(
  db: Database,
  keyStore: PersonalDataKeyStore,
  caller: ApplicantCaller,
  applicationId: string,
  now: ApplicationClock,
): Promise<SubmissionChecks> {
  const context = selfContext(caller);
  const draft = await withTransactionContext(db, context, async (tx) => ({
    row: await ownRow(tx, caller, applicationId),
    documents: await documentRows(tx, applicationId),
  }));
  // What was checked: the answers and notice (the row version) and every
  // document with its kind; the locked submission refuses any change made
  // meanwhile (review of task 24: a parallel save must never slip unchecked
  // answers through).
  const checked = {
    checkedVersion: Number(draft.row.row_version),
    checkedDocuments: documentSnapshot(draft.documents),
  };
  // A replay or a submitted application goes straight to the idempotent
  // step, which answers from the stored key or refuses the transition.
  if (draft.row.status !== 'draft') return { ...checked, leadIndex: null, marketCountry: null };
  const answers = await checkAnswers(keyStore, caller, draft, now);
  const entry = await checkMarket(db, context, draft.row, answers);
  await assertIntakeOpen(db, context, entry.intakeId, now());
  await assertGateAllows(db, caller, entry);
  await checkFiles(db, context, caller, draft.documents);
  const leadIndex = await leadEmailIndex(db, keyStore, caller);
  return { ...checked, leadIndex, marketCountry: entry.countryCode };
}

/** The locked draft is still what the checks saw, with the notice still current. */
async function assertUnchanged(
  tx: ContextTransaction,
  locked: ApplicationRow,
  applicationId: string,
  checks: SubmissionChecks,
): Promise<void> {
  if (Number(locked.row_version) !== checks.checkedVersion) {
    throw new ConflictException({ code: 'admissions.version_conflict' });
  }
  if (documentSnapshot(await documentRows(tx, applicationId)) !== checks.checkedDocuments) {
    throw new ConflictException({ code: 'admissions.documents_changed' });
  }
  // The accepted notice is still the current one (a newer one may
  // have taken effect since the check).
  if (
    checks.marketCountry === null ||
    (await currentNotice(tx, checks.marketCountry)) !== locked.policy_version_id
  ) {
    throw noticeOutdated();
  }
}

/** The submission itself: one idempotent transaction around the definer. */
function submitLocked(
  db: Database,
  write: ApplicantWrite,
  applicationId: string,
  checks: SubmissionChecks,
): Promise<IdempotentOutcome<string>> {
  const { caller } = write;
  const { leadIndex } = checks;
  return mapped(() =>
    executeIdempotent(
      db,
      selfContext(caller),
      { ...write.idempotency, tenantId: HQ_TENANT_ID, principalId: caller.personId },
      async (tx) => {
        const locked = await ownRow(tx, caller, applicationId, true);
        // A replay is answered from its key before this runs; a submitted
        // application is refused by the definer.
        if (locked.status === 'draft') await assertUnchanged(tx, locked, applicationId, checks);
        await tx.execute(
          sql`SELECT s.application_number
                FROM admissions.submit_application(
                  ${applicationId}::uuid,
                  ${leadIndex === null ? null : leadIndex.hmac}::bytea,
                  ${leadIndex === null ? null : leadIndex.keyVersion}::integer) s`,
        );
        await auditApplication(tx, {
          tenantId: HQ_TENANT_ID,
          personId: caller.personId,
          action: 'admissions.application.submitted',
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
}

/**
 * Submits a complete draft (CMS-ADM-02). Checked here, before the
 * submission definer: every missing piece (422 `admissions.application_incomplete`
 * with `errors`), the minimum age (422 `admissions.applicant_under_18`),
 * the country of residence in the entry's market (the delivery country of
 * an online sale is the applicant's, REG-01), the entry still published and
 * its intake open, the gate, and every attached file checked and clean.
 * The definer then sets the handling tenant from the entry, the number and
 * the conversion of the person's contacted lead there; the person link
 * follows in a core transaction.
 */
export async function submitApplication(
  db: Database,
  keyStore: PersonalDataKeyStore,
  write: ApplicantWrite,
  applicationId: string,
  now: ApplicationClock = systemClock,
  hooks: SubmissionHooks = {},
): Promise<ApplicationOutcome> {
  const { caller } = write;
  const checks = await checkSubmission(db, keyStore, caller, applicationId, now);
  await hooks.afterChecks?.();
  const outcome = await submitLocked(db, write, applicationId, checks);
  await linkApplicant(db, selfContext(caller), applicationId);
  await detectDuplicatePerson(db, keyStore, caller, applicationId);
  return respond(db, keyStore, caller, outcome);
}
