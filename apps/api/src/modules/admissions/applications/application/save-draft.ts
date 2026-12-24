import { UnprocessableEntityException } from '@nestjs/common';
import type { SaveApplicationDraftRequest } from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import {
  personKeyId,
  type Database,
  type PersonalDataKeyStore,
} from '../../../../platform/index.js';
import { birthDateInFuture, utcDate } from '../domain/application-rules.js';
import {
  systemClock,
  type ApplicantWrite,
  type ApplicationClock,
  type ApplicationOutcome,
} from './application-access.js';
import { applicantWrite, assertDraftVersion, personKey } from './applicant-write.js';

/**
 * Saves the draft answers (the whole set replaces the old one), encrypted
 * under the person's own key (D14), naming the row version read.
 */
export async function saveDraft(
  db: Database,
  keyStore: PersonalDataKeyStore,
  write: ApplicantWrite,
  applicationId: string,
  body: SaveApplicationDraftRequest,
  now: ApplicationClock = systemClock,
): Promise<ApplicationOutcome> {
  const birthDate = body.formAnswers.birthDate;
  if (birthDate !== null && birthDateInFuture(birthDate, utcDate(now()))) {
    throw new UnprocessableEntityException({
      code: 'admissions.answers_invalid',
      errors: [{ path: 'formAnswers.birthDate', code: 'too_big' }],
    });
  }
  const dekId = await personKey(db, write.caller);
  const sealed = (
    await keyStore.encrypt(
      personKeyId(dekId),
      Buffer.from(JSON.stringify(body.formAnswers), 'utf8'),
    )
  ).bytes;
  return applicantWrite(
    db,
    keyStore,
    write,
    applicationId,
    'admissions.application.draft_saved',
    async (tx, row) => {
      assertDraftVersion(row, body.rowVersion);
      await tx.execute(
        sql`UPDATE admissions.applications
               SET form_answers_enc = ${Buffer.from(sealed)}, answers_dek_id = ${dekId}::uuid
             WHERE id = ${applicationId}::uuid`,
      );
    },
  );
}
