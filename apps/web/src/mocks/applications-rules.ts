/**
 * The views and allowed commands of the preview application review (screen plan FE-5b), as the
 * API's eligibility-rules.ts and offer-rules.ts decide them for a franchise counsellor. Never part
 * of a production build.
 */
import type {
  EligibilityAction,
  EligibilityView,
  OfferBlocker,
  OfferStaffAction,
  StaffOffersView,
} from '@ivu/contracts';
import type { Viewer } from '@/lib/api';
import { rule, type StoredReview } from './applications-data';

/** Statuses in which eligibility may still change (eligibility-rules.ts OPEN_FOR_ELIGIBILITY). */
const OPEN_FOR_ELIGIBILITY = ['submitted', 'under_review', 'waitlisted'];
/** Outcomes that let an offer be made. */
const POSITIVE = ['eligible', 'exception_approved', 'appeal_upheld'];

/** Why an offer cannot be made now. */
export function offerBlockers(r: StoredReview): OfferBlocker[] {
  const last = r.decisions.at(-1);
  const blockers: OfferBlocker[] = [];
  if (!last || !POSITIVE.includes(last.outcome)) blockers.push('eligibility_not_positive');
  if (!r.identityConfirmed) blockers.push('identity_not_confirmed');
  return blockers;
}

function eligibilityActions(r: StoredReview, viewer: Viewer): EligibilityAction[] {
  if (!OPEN_FOR_ELIGIBILITY.includes(r.application.status)) return [];
  if (viewer.personId === r.application.personId) return [];
  const last = r.decisions.at(-1);
  if (last === undefined) return ['record_check', 'evaluate'];
  if (last.decidedByKind === 'rule' && last.outcome === 'not_eligible')
    return ['request_exception'];
  return [];
}

/** The eligibility view of one application for a counsellor. */
export function eligibilityView(r: StoredReview, viewer: Viewer): EligibilityView {
  return structuredClone({
    applicationId: r.application.id,
    applicationNumber: r.application.applicationNumber,
    handlingTenantId: r.application.handlingTenantId,
    applicationStatus: r.application.status,
    rule,
    outcome: r.decisions.at(-1)?.outcome ?? 'pending',
    checks: r.checks,
    decisions: r.decisions,
    identityConfirmations: [],
    offerBlockers: offerBlockers(r),
    allowedActions: eligibilityActions(r, viewer),
  });
}

const live = (r: StoredReview) =>
  r.offers.find((o) => o.status === 'issued' || o.status === 'accepted');

function offerActions(r: StoredReview, viewer: Viewer): OfferStaffAction[] {
  if (viewer.personId === r.application.personId) return [];
  const status = r.application.status;
  const actions: OfferStaffAction[] = [];
  const current = live(r);
  if (['submitted', 'under_review', 'waitlisted', 'offer_made'].includes(status) && !current) {
    if (status !== 'under_review') actions.push('start_review');
    if (status !== 'waitlisted') actions.push('waitlist');
    actions.push('reject');
    if (offerBlockers(r).length === 0) actions.push('issue_offer');
  }
  const withdrawable = (o: StoredReview['offers'][number]) =>
    o.status === 'issued' ||
    (o.status === 'accepted' && o.conditions.some((c) => c.status === 'failed'));
  if (r.offers.some(withdrawable)) actions.push('withdraw_offer');
  const pending = current?.conditions.filter((c) => c.status === 'pending') ?? [];
  if (pending.length > 0) actions.push('decide_condition');
  const waivable = pending.filter((c) => !r.waivers.some((w) => w.conditionId === c.id));
  if (waivable.length > 0) actions.push('request_condition_waiver');
  return actions;
}

/** The decisions and offers view of one application for a counsellor. */
export function offersView(r: StoredReview, viewer: Viewer): StaffOffersView {
  return structuredClone({
    applicationId: r.application.id,
    applicationNumber: r.application.applicationNumber,
    handlingTenantId: r.application.handlingTenantId,
    applicationStatus: r.application.status,
    offerBlockers: offerBlockers(r),
    decisions: r.staffDecisions,
    offers: r.offers,
    appeals: [],
    conditionWaivers: r.waivers,
    allowedActions: offerActions(r, viewer),
  });
}

/** The live offer of an application, if any. */
export const liveOffer = live;
