import type {
  DecideApplicationRequest,
  DecideOfferConditionRequest,
  IssueOfferRequest,
  WithdrawOfferRequest,
} from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import type { Database } from '../../../../platform/index.js';
import { tenantContext, type StaffOffersOutcome, type TenantOfferWrite } from './offer-access.js';
import { offerNeedsDeposit } from './deposit-conditions.js';
import { enrollWhenReady, staffGateUnlessReplay } from './offer-gate.js';
import { assertConditionOf, assertOfferOf, counsellorStep, selectId } from './offer-steps.js';

// The counsellor's writes on an application their tenant handles
// (Milestone 1 task 27; CMS-ADM-04).

/**
 * The counsellor starts the review, waitlists or rejects (CMS-ADM-04): the
 * database checks the status step and that the reason fits the record.
 * Only staff waitlist (Decisions 17).
 */
export async function decideApplication(
  db: Database,
  write: TenantOfferWrite,
  applicationId: string,
  body: DecideApplicationRequest,
): Promise<StaffOffersOutcome> {
  const reasonCode = body.toStatus === 'under_review' ? null : body.reasonCode;
  return counsellorStep(
    db,
    write,
    applicationId,
    `admissions.application.${body.toStatus}`,
    reasonCode ?? undefined,
    (tx) =>
      selectId(
        tx,
        sql`SELECT admissions.decide_application(${applicationId}::uuid, ${body.toStatus},
                 ${reasonCode}::text)::text AS id`,
      ),
  );
}

/**
 * The counsellor issues an offer: the gate first (its authorization is kept
 * with the offer), then admissions.issue_offer_v2() refuses it while
 * admissions.offer_blockers() is not empty (Decisions 51). When the intake
 * asks for a deposit, the offer also carries the `deposit` condition
 * (Milestone 2 task 5; finance asked in its own transaction, D9).
 */
export async function issueOffer(
  db: Database,
  write: TenantOfferWrite,
  applicationId: string,
  body: IssueOfferRequest,
): Promise<StaffOffersOutcome> {
  const context = tenantContext(write.caller, write.tenantId);
  // A replay is answered from its key below, without a second gate check.
  const authorizationId = await staffGateUnlessReplay(
    db,
    context,
    { keyTenantId: write.tenantId, personId: write.caller.personId },
    write.idempotency,
    applicationId,
    true,
  );
  const deposit = await offerNeedsDeposit(db, context, applicationId);
  return counsellorStep(
    db,
    write,
    applicationId,
    'admissions.offer.issued',
    body.conditions.length > 0 || deposit ? 'conditional' : 'unconditional',
    (tx) =>
      selectId(
        tx,
        sql`SELECT admissions.issue_offer_v2(${applicationId}::uuid,
                 ${`{${body.conditions.join(',')}}`}::text[], ${body.responseDays}::integer,
                 ${authorizationId}::uuid, ${deposit})::text AS id`,
      ),
    context,
  );
}

/** The counsellor withdraws an issued offer with a reason code (owner decision 2026-12-21). */
export async function withdrawOffer(
  db: Database,
  write: TenantOfferWrite,
  applicationId: string,
  offerId: string,
  body: WithdrawOfferRequest,
): Promise<StaffOffersOutcome> {
  return counsellorStep(
    db,
    write,
    applicationId,
    'admissions.offer.withdrawn',
    body.reasonCode,
    async (tx) => {
      await assertOfferOf(tx, applicationId, offerId);
      return selectId(
        tx,
        sql`SELECT admissions.withdraw_offer(${offerId}::uuid, ${body.reasonCode})::text AS id`,
      );
    },
  );
}

/** The counsellor finds one condition met or failed, with its method. */
export async function decideOfferCondition(
  db: Database,
  write: TenantOfferWrite,
  applicationId: string,
  offerId: string,
  conditionId: string,
  body: DecideOfferConditionRequest,
): Promise<StaffOffersOutcome> {
  const decided = await counsellorStep(
    db,
    write,
    applicationId,
    'admissions.offer_condition.decided',
    `${body.status}:${body.method}`,
    async (tx) => {
      await assertConditionOf(tx, applicationId, offerId, conditionId);
      return selectId(
        tx,
        sql`SELECT admissions.decide_offer_condition(${conditionId}::uuid, ${body.status},
                 ${body.method}, ${body.documentId}::uuid)::text AS id`,
      );
    },
  );
  // The last condition met of an accepted offer makes the student (task 28).
  if (body.status === 'met') {
    await enrollWhenReady(
      db,
      tenantContext(write.caller, write.tenantId),
      write.caller.personId,
      applicationId,
    );
  }
  return decided;
}
