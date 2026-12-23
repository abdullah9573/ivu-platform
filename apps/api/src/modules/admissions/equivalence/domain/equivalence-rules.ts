import type {
  ApplicationStatus,
  CreditTransferAction,
  CreditTransferKind,
  CreditTransferOutcome,
  CreditTransferStatus,
} from '@ivu/contracts';

// The equivalence rules of the read views (Milestone 1 task 56; SRS
// CMS-ADM-06, HEF-02). The database holds the walls: the decision chain is
// its guard trigger (two different approvers, never the requester), the
// reasons and mappings are checked by admissions.decide_credit_transfer().
// These functions only tell the screens what the caller may do next; they
// never decide a write.

/** One decision as the views read it. */
export interface CreditTransferDecisionFacts {
  readonly outcome: CreditTransferOutcome;
  readonly decidedBy: string;
}

/** A request's state: its latest decision's outcome, or `submitted` before any. */
export function creditTransferStatus(
  decisions: readonly CreditTransferDecisionFacts[],
): CreditTransferStatus {
  return decisions.at(-1)?.outcome ?? 'submitted';
}

/**
 * The application statuses in which a request of this kind is decided (the
 * decision definer's list): a foreign credential feeds an eligibility step,
 * so only an open application; transfer credit until the offer is accepted.
 */
export function decidableStatuses(kind: CreditTransferKind): readonly ApplicationStatus[] {
  return kind === 'foreign_credential'
    ? ['submitted', 'under_review', 'waitlisted']
    : ['submitted', 'under_review', 'waitlisted', 'offer_made', 'accepted'];
}

/**
 * What the HQ approver may do: decide an undecided request, never as the
 * requester or the applicant, and never complete their own first approval.
 */
export function allowedCreditTransferActions(input: {
  readonly viewerId: string;
  readonly applicantId: string;
  readonly requestedBy: string;
  readonly kind: CreditTransferKind;
  readonly applicationStatus: ApplicationStatus;
  readonly decisions: readonly CreditTransferDecisionFacts[];
}): CreditTransferAction[] {
  if (input.viewerId === input.applicantId || input.viewerId === input.requestedBy) return [];
  if (!decidableStatuses(input.kind).includes(input.applicationStatus)) return [];
  const last = input.decisions.at(-1);
  if (last === undefined) return ['decide'];
  if (last.outcome === 'first_approval' && last.decidedBy !== input.viewerId) return ['decide'];
  return [];
}
