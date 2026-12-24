import type {
  ApplicationStatus,
  OfferApplicantAction,
  OfferStaffAction,
  OfferStatus,
} from '@ivu/contracts';
import { mayDecideWaiver, type WaiverFacts } from './waiver-rules.js';

// The rules of the offers views (Milestone 1 task 27; SRS CMS-ADM-04; Q-16,
// Decisions 17, 50). The database holds the walls: every step is a definer
// of fn_admissions_offers (migration 20261224200200) that checks the
// caller, the status and the reason again. These functions only tell the
// screens what the caller may do next; they never decide a write.

/** How long a rejection may be appealed (the definer's 30 days). */
export const APPEAL_WINDOW_DAYS = 30;

/** An offer as the views read it. */
export interface OfferFacts {
  readonly status: OfferStatus;
  readonly expiresAt: Date;
  readonly issuedBy: string;
  readonly decidedBy: string | null;
  readonly pendingConditions: number;
  readonly failedConditions: number;
}

/** A staff decision as the views read it. */
export interface DecisionFacts {
  readonly toStatus: 'under_review' | 'waitlisted' | 'rejected';
  readonly decidedBy: string;
  readonly createdAt: Date;
}

/** An appeal as the views read it. */
export interface AppealFacts {
  readonly decisionId: string;
  readonly status: 'submitted' | 'first_upheld' | 'upheld' | 'dismissed';
  /** The first of two officers upholding an eligibility appeal, if any. */
  readonly firstUpheldBy: string | null;
}

/** Whether an appeal still waits for a decision. */
function isOpenAppeal(appeal: AppealFacts): boolean {
  return appeal.status === 'submitted' || appeal.status === 'first_upheld';
}

/** Whether one of the offers is issued or accepted. */
export function hasLiveOffer(offers: readonly OfferFacts[]): boolean {
  return offers.some((offer) => offer.status === 'issued' || offer.status === 'accepted');
}

/** Who looks at the staff view. */
export type OfferStaffViewer = 'counsellor' | 'hq_officer';

/**
 * What the counsellor or the HQ officer may do now. The counsellor starts
 * the review, waitlists, rejects and offers while no offer is live, and
 * withdraws an issued offer (or an accepted one with a failed condition)
 * or decides a pending condition of a live one; nobody acts on their own
 * application. The HQ officer decides an open appeal only when they took no
 * earlier decision on the application (`independent`, Decisions 50) and did
 * not give its first approval. The counsellor requests a waiver of a pending
 * condition that has none yet (`waivableConditions`); the HQ officer decides
 * an open waiver they neither requested nor first approved (task 27b).
 */
export function allowedStaffActions(input: {
  readonly viewer: OfferStaffViewer;
  readonly viewerId: string;
  readonly applicantId: string;
  readonly status: ApplicationStatus;
  readonly offerBlocked: boolean;
  readonly offers: readonly OfferFacts[];
  readonly appeals: readonly AppealFacts[];
  readonly independent: boolean;
  readonly waivers: readonly WaiverFacts[];
  /** Pending conditions of live offers without a waiver yet. */
  readonly waivableConditions: number;
}): OfferStaffAction[] {
  if (input.viewerId === input.applicantId) return [];
  if (input.viewer === 'hq_officer') {
    const hqActions: OfferStaffAction[] = [];
    if (
      input.independent &&
      input.appeals.some(
        (appeal) => isOpenAppeal(appeal) && appeal.firstUpheldBy !== input.viewerId,
      )
    ) {
      hqActions.push('decide_appeal');
    }
    if (input.waivers.some((waiver) => mayDecideWaiver(waiver, input.viewerId))) {
      hqActions.push('decide_condition_waiver');
    }
    return hqActions;
  }
  const actions: OfferStaffAction[] = [];
  const live = hasLiveOffer(input.offers);
  const open = ['submitted', 'under_review', 'waitlisted', 'offer_made'].includes(input.status);
  if (open && !live) {
    if (['submitted', 'waitlisted', 'offer_made'].includes(input.status)) {
      actions.push('start_review');
    }
    if (input.status !== 'waitlisted') actions.push('waitlist');
    actions.push('reject');
    if (!input.offerBlocked) actions.push('issue_offer');
  }
  if (
    input.offers.some(
      (offer) =>
        offer.status === 'issued' || (offer.status === 'accepted' && offer.failedConditions > 0),
    )
  ) {
    actions.push('withdraw_offer');
  }
  if (live && input.offers.some((offer) => offer.pendingConditions > 0 && isLive(offer))) {
    actions.push('decide_condition');
  }
  if (live && input.waivableConditions > 0) actions.push('request_condition_waiver');
  return actions;
}

function isLive(offer: OfferFacts): boolean {
  return offer.status === 'issued' || offer.status === 'accepted';
}

/**
 * Until when the latest rejection may be appealed, or null: only while the
 * application is rejected, the latest decision is that rejection, and it
 * has no appeal yet.
 */
export function appealOpenUntil(input: {
  readonly status: ApplicationStatus;
  readonly decisions: readonly (DecisionFacts & { readonly id: string })[];
  readonly appeals: readonly AppealFacts[];
}): Date | null {
  if (input.status !== 'rejected') return null;
  const last = input.decisions.at(-1);
  if (last?.toStatus !== 'rejected') return null;
  if (input.appeals.some((appeal) => appeal.decisionId === last.id)) return null;
  return new Date(last.createdAt.getTime() + APPEAL_WINDOW_DAYS * 24 * 60 * 60 * 1000);
}

/** What the applicant may do now: answer an open offer before it expires, or appeal. */
export function allowedApplicantActions(input: {
  readonly status: ApplicationStatus;
  readonly offers: readonly OfferFacts[];
  readonly appealUntil: Date | null;
  readonly now: Date;
}): OfferApplicantAction[] {
  const actions: OfferApplicantAction[] = [];
  const open = input.offers.find(
    (offer) => offer.status === 'issued' && offer.expiresAt.getTime() > input.now.getTime(),
  );
  if (input.status === 'offer_made' && open !== undefined) {
    actions.push('accept_offer', 'decline_offer');
  }
  if (input.appealUntil !== null && input.appealUntil.getTime() > input.now.getTime()) {
    actions.push('appeal');
  }
  return actions;
}
