/**
 * The preview backend of the decision and offer commands (screen plan FE-5b, CEN-04; task 27),
 * with the same rules as offer-rules.ts for a franchise counsellor. Never part of a production
 * build.
 */
import type { Api } from '@/lib/api';
import { offersView } from './applications-rules';
import {
  conflict,
  invalid,
  liveOffer,
  needOffers,
  now,
  once,
  reviewOf,
} from './applications-server';

type OfferCalls = Pick<
  Api,
  | 'decideApplication'
  | 'issueOffer'
  | 'withdrawOffer'
  | 'decideOfferCondition'
  | 'requestConditionWaiver'
>;

const ACTION = {
  under_review: 'start_review',
  waitlisted: 'waitlist',
  rejected: 'reject',
} as const;

/** The decision and offer commands of the review. */
export const offersMockApi: OfferCalls = {
  decideApplication: (viewer, id, body, key) =>
    once(viewer, key, () => {
      const r = reviewOf(viewer, id);
      needOffers(r, viewer, ACTION[body.toStatus]);
      if ((body.toStatus === 'under_review') !== (body.reasonCode === null))
        throw invalid('Choose a reason for this decision.');
      r.staffDecisions.push({
        id: crypto.randomUUID(),
        fromStatus: r.application.status,
        toStatus: body.toStatus,
        reasonCode: body.reasonCode ?? 'review_started',
        createdAt: now(),
        decidedBy: viewer.personId,
        actingTenantId: viewer.tenantId ?? '',
      });
      r.application.status = body.toStatus;
      return offersView(r, viewer);
    }),
  issueOffer: (viewer, id, body, key) =>
    once(viewer, key, () => {
      const r = reviewOf(viewer, id);
      needOffers(r, viewer, 'issue_offer');
      if (body.responseDays < 7 || body.responseDays > 60)
        throw invalid('Give the applicant 7 to 60 days to answer.');
      const issuedAt = now();
      r.offers.push({
        id: crypto.randomUUID(),
        kind: body.conditions.length ? 'conditional' : 'unconditional',
        status: 'issued',
        issuedAt,
        expiresAt: new Date(Date.now() + body.responseDays * 86_400_000).toISOString(),
        decidedAt: null,
        withdrawalReasonCode: null,
        conditions: body.conditions.map((code) => ({
          id: crypto.randomUUID(),
          code,
          status: 'pending' as const,
          method: null,
          documentId: null,
          decidedAt: null,
          decidedBy: null,
        })),
        issuedBy: viewer.personId,
        decidedBy: null,
        programAuthorizationId: crypto.randomUUID(),
        acceptedAuthorizationId: null,
      });
      r.application.status = 'offer_made';
      return offersView(r, viewer);
    }),
  withdrawOffer: (viewer, id, offerId, body, key) =>
    once(viewer, key, () => {
      const r = reviewOf(viewer, id);
      needOffers(r, viewer, 'withdraw_offer');
      const offer = r.offers.find((o) => o.id === offerId);
      const failed = offer?.conditions.some((c) => c.status === 'failed');
      if (!offer || !(offer.status === 'issued' || (offer.status === 'accepted' && failed)))
        throw conflict();
      Object.assign(offer, {
        status: 'withdrawn',
        withdrawalReasonCode: body.reasonCode,
        decidedAt: now(),
        decidedBy: viewer.personId,
      });
      r.application.status = 'under_review';
      return offersView(r, viewer);
    }),
  decideOfferCondition: (viewer, id, target, body, key) =>
    once(viewer, key, () => {
      const r = reviewOf(viewer, id);
      needOffers(r, viewer, 'decide_condition');
      const condition = liveOffer(r)?.conditions.find((c) => c.id === target.conditionId);
      if (!condition || liveOffer(r)?.id !== target.offerId || condition.status !== 'pending')
        throw conflict();
      const docOk = r.application.documents.some((d) => d.id === body.documentId);
      if (
        (body.method === 'document') !== (body.documentId !== null) ||
        (body.documentId && !docOk)
      )
        throw invalid('A document decision names one of the application’s documents.');
      Object.assign(condition, {
        status: body.status,
        method: body.method,
        documentId: body.documentId ?? null,
        decidedAt: now(),
        decidedBy: viewer.personId,
      });
      return offersView(r, viewer);
    }),
  requestConditionWaiver: (viewer, id, target, body, key) =>
    once(viewer, key, () => {
      const r = reviewOf(viewer, id);
      needOffers(r, viewer, 'request_condition_waiver');
      const offer = liveOffer(r);
      const condition = offer?.conditions.find((c) => c.id === target.conditionId);
      if (!offer || offer.id !== target.offerId || condition?.status !== 'pending')
        throw conflict();
      if (r.waivers.some((w) => w.conditionId === condition.id)) throw conflict();
      r.waivers.push({
        id: crypto.randomUUID(),
        offerId: offer.id,
        conditionId: condition.id,
        conditionCode: condition.code,
        status: 'requested',
        requestReasonCode: body.reasonCode,
        requestedBy: viewer.personId,
        requestedAt: now(),
        firstApprovedBy: null,
        firstApprovalReasonCode: null,
        decidedBy: null,
        decidedAt: null,
        outcomeReasonCode: null,
        programAuthorizationId: null,
      });
      return offersView(r, viewer);
    }),
};
