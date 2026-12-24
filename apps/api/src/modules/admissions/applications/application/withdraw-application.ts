import { sql } from 'drizzle-orm';
import { unindexOwnIdentity } from '../../../identity/index.js';
import type { Database, PersonalDataKeyStore } from '../../../../platform/index.js';
import { selfContext, type ApplicantWrite, type ApplicationOutcome } from './application-access.js';
import { applicantWrite } from './applicant-write.js';
import { applicationsLogger, linkApplicant } from './applicant-links.js';

/**
 * Withdraws the caller's own application before a decision (the guard has
 * the steps); the handling franchise's access to the person ends with it
 * (core.link_applicant() closes the links of a withdrawn application).
 */
export async function withdrawApplication(
  db: Database,
  keyStore: PersonalDataKeyStore,
  write: ApplicantWrite,
  applicationId: string,
): Promise<ApplicationOutcome> {
  const withdrawn = await applicantWrite(
    db,
    keyStore,
    write,
    applicationId,
    'admissions.application.withdrawn',
    async (tx) => {
      await tx.execute(
        sql`UPDATE admissions.applications SET status = 'withdrawn'
             WHERE id = ${applicationId}::uuid`,
      );
    },
  );
  await linkApplicant(db, selfContext(write.caller), applicationId);
  // With no live application left, the person no longer matches as a
  // duplicate (task 25; data minimisation). The match also checks for a
  // live application itself, so a failure here is only logged.
  await unindexOwnIdentity(db, write.caller.personId).catch(() => {
    applicationsLogger.warn('admissions.identity_unindex_failed');
  });
  return withdrawn;
}
