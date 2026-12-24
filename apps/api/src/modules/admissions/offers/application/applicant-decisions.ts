import type { AppealGrounds, RespondToOfferRequest } from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import { HQ_TENANT_ID, withTransactionContext, type Database } from '../../../../platform/index.js';
import { isReplay } from '../../shared/application/admissions-common.js';
import {
  selfContext,
  systemClock,
  type ApplicantOfferWrite,
  type ApplicantOffersOutcome,
  type OfferClock,
} from './offer-access.js';
import { enrollWhenReady, gateAuthorization } from './offer-gate.js';
import { applicantStep, assertOfferOf, selectId } from './offer-steps.js';

// The applicant's answers to their own offers and decisions (Milestone 1
// task 27; CMS-ADM-04, CMS-ADM-05; Decisions 50).

/**
 * The applicant accepts or declines their own issued offer (CMS-ADM-04).
 * An acceptance runs the gate again and keeps its authorization; a decline
 * is final (Decisions 50). The same key answers the first result again
 * (CMS-ADM-05: a retried acceptance changes nothing).
 */
export async function respondToOffer(
  db: Database,
  write: ApplicantOfferWrite,
  applicationId: string,
  offerId: string,
  body: RespondToOfferRequest,
  now: OfferClock = systemClock,
): Promise<ApplicantOffersOutcome> {
  const accept = body.response === 'accept';
  const context = selfContext(write.caller);
  const replay = await isReplay(
    db,
    context,
    HQ_TENANT_ID,
    write.caller.personId,
    write.idempotency,
  );
  let authorizationId: string | null = null;
  if (accept && !replay) {
    // Only for an offer of this application the applicant can see.
    await withTransactionContext(db, context, (tx) => assertOfferOf(tx, applicationId, offerId));
    authorizationId = await gateAuthorization(
      db,
      context,
      write.caller.personId,
      applicationId,
      'applicant',
    );
  }
  const answered = await applicantStep(
    db,
    write,
    applicationId,
    accept ? 'admissions.offer.accepted' : 'admissions.offer.declined',
    undefined,
    async (tx) => {
      await assertOfferOf(tx, applicationId, offerId);
      return selectId(
        tx,
        sql`SELECT admissions.respond_to_offer(${offerId}::uuid, ${accept},
                 ${authorizationId}::uuid)::text AS id`,
      );
    },
    now,
  );
  // The student record (task 28), also on a replay: a retried acceptance
  // finds the first one (CMS-ADM-05) or completes one a failure missed.
  if (accept) {
    await enrollWhenReady(db, context, write.caller.personId, applicationId);
  }
  return answered;
}

/** The applicant appeals a rejection once, within 30 days (CMS-ADM-04, Decisions 50). */
export async function fileAppeal(
  db: Database,
  write: ApplicantOfferWrite,
  applicationId: string,
  groundsCode: AppealGrounds,
  now: OfferClock = systemClock,
): Promise<ApplicantOffersOutcome> {
  return applicantStep(
    db,
    write,
    applicationId,
    'admissions.appeal.filed',
    groundsCode,
    (tx) =>
      selectId(
        tx,
        sql`SELECT admissions.file_appeal(${applicationId}::uuid, ${groundsCode})::text AS id`,
      ),
    now,
  );
}
