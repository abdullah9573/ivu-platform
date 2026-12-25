import type {
  ConditionWaiverDecisionReason,
  ConditionWaiverRequestReason,
  StaffConditionWaiver,
} from '@ivu/contracts';
import { iso } from '../../shared/application/admissions-common.js';
import { waiverStatus } from '../domain/waiver-rules.js';
import type { CaseRows, OfferRow, WaiverStepRow } from './offer-rows.js';

// The facts the offer rules (domain/offer-rules.ts, domain/waiver-rules.ts)
// take, derived from one application's case rows (tasks 27 and 27b).

/**
 * Whether an offer can still take a waiver: accepted, or issued and inside
 * its response window (admissions.assert_waivable(); an expired offer the
 * worker has not swept yet is not live).
 */
function isLiveOffer(offer: OfferRow | undefined, now: Date): boolean {
  if (offer?.status === 'accepted') return true;
  return (
    offer?.status === 'issued' &&
    new Date(offer.expires_at as string | Date).getTime() > now.getTime()
  );
}

/** The waiver steps grouped by condition, in chain order. */
function stepsByCondition(rows: CaseRows): Map<string, WaiverStepRow[]> {
  const byCondition = new Map<string, WaiverStepRow[]>();
  for (const step of rows.waiverSteps) {
    const steps = byCondition.get(step.condition_id) ?? [];
    steps.push(step);
    byCondition.set(step.condition_id, steps);
  }
  return byCondition;
}

/** The waivers of one application, one per condition with a request, in request order. */
export function conditionWaivers(rows: CaseRows, now: Date): StaffConditionWaiver[] {
  const waivers: StaffConditionWaiver[] = [];
  for (const [conditionId, steps] of stepsByCondition(rows)) {
    const request = steps.find((step) => step.step === 'requested');
    const condition = rows.conditions.find((row) => row.id === conditionId);
    if (request === undefined || condition === undefined) continue;
    const offer = rows.offers.find((row) => row.id === condition.offer_id);
    const first = steps.find((step) => step.step === 'first_approval');
    const final = steps.find((step) => step.step === 'approved' || step.step === 'refused');
    waivers.push({
      id: request.id,
      offerId: condition.offer_id,
      conditionId,
      conditionCode: condition.code,
      status: waiverStatus(
        steps.map((step) => ({ step: step.step, decidedBy: step.decided_by })),
        condition.status === 'pending',
        isLiveOffer(offer, now),
      ),
      requestReasonCode: request.reason_code as ConditionWaiverRequestReason,
      requestedBy: request.decided_by,
      requestedAt: iso(request.created_at),
      firstApprovedBy: first?.decided_by ?? null,
      firstApprovalReasonCode: (first?.reason_code ?? null) as ConditionWaiverDecisionReason | null,
      decidedBy: final?.decided_by ?? null,
      decidedAt: final === undefined ? null : iso(final.created_at),
      outcomeReasonCode: (final?.reason_code ?? null) as ConditionWaiverDecisionReason | null,
      programAuthorizationId: final?.program_authorization_id ?? null,
    });
  }
  return waivers.sort(
    (a, b) => a.requestedAt.localeCompare(b.requestedAt) || a.id.localeCompare(b.id),
  );
}

/** Pending conditions of live offers that have no waiver yet (one waiver per condition). */
export function waivableConditions(rows: CaseRows, now: Date): number {
  const waived = new Set(rows.waiverSteps.map((step) => step.condition_id));
  return rows.conditions.filter(
    (condition) =>
      condition.status === 'pending' &&
      !waived.has(condition.id) &&
      isLiveOffer(
        rows.offers.find((offer) => offer.id === condition.offer_id),
        now,
      ),
  ).length;
}

/** Each offer's facts for the action rules. */
export function offerFacts(rows: CaseRows) {
  return rows.offers.map((offer) => ({
    status: offer.status,
    expiresAt: new Date(offer.expires_at as string | Date),
    issuedBy: offer.issued_by,
    decidedBy: offer.decided_by,
    // The counsellor decides every pending condition but a deposit, which
    // only its payment or an HQ waiver meets (Milestone 2 task 5).
    pendingConditions: rows.conditions.filter(
      (condition) =>
        condition.offer_id === offer.id &&
        condition.status === 'pending' &&
        condition.code !== 'deposit',
    ).length,
    failedConditions: rows.conditions.filter(
      (condition) => condition.offer_id === offer.id && condition.status === 'failed',
    ).length,
  }));
}

/** Each decision's facts for the appeal window. */
export function decisionFacts(rows: CaseRows) {
  return rows.decisions.map((decision) => ({
    id: decision.id,
    toStatus: decision.to_status,
    decidedBy: decision.decided_by,
    createdAt: new Date(decision.created_at as string | Date),
  }));
}

/** Each appeal's facts for the action rules and the appeal window. */
export function appealFacts(rows: CaseRows) {
  return rows.appeals.map((appeal) => ({
    decisionId: appeal.decision_id,
    status: appeal.status,
    firstUpheldBy: appeal.first_upheld_by,
  }));
}
