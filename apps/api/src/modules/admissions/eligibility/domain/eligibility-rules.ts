import type { ApplicationStatus, EligibilityAction, EligibilityOutcome } from '@ivu/contracts';

// The eligibility rules of the read view (Milestone 1 task 26; SRS
// CMS-ADM-03, OPS-03, Q-16). The database holds the walls: the rule's
// outcome is computed by admissions.evaluate_eligibility(), the decision
// chain by its guard trigger and the offer blockers by
// admissions.offer_blockers(). These functions only tell the screens what
// the caller may do next; they never decide a write.

/** Application statuses that take eligibility steps (the definers' list). */
export const OPEN_FOR_ELIGIBILITY: readonly ApplicationStatus[] = [
  'submitted',
  'under_review',
  'waitlisted',
];

/** One decision as the view reads it. */
export interface DecisionFacts {
  readonly outcome: EligibilityOutcome;
  readonly decidedByKind: 'rule' | 'person';
  readonly decidedBy: string;
}

/** Who is looking: the handling tenant's counsellor or the HQ admissions officer. */
export type EligibilityViewer = 'counsellor' | 'hq_officer';

/**
 * What the viewer may do now (the screens show only these; the database
 * refuses the rest anyway). The counsellor records findings and runs the
 * rule until it has decided, then may request an exception after the rule's
 * not_eligible; HQ officers decide an open request (two different ones
 * approve; never the requester, never the first approver twice)
 * and confirms identities while the application is open.
 */
export function allowedEligibilityActions(input: {
  readonly viewer: EligibilityViewer;
  readonly viewerId: string;
  readonly applicantId: string;
  readonly status: ApplicationStatus;
  readonly hasRule: boolean;
  readonly decisions: readonly DecisionFacts[];
}): EligibilityAction[] {
  if (!OPEN_FOR_ELIGIBILITY.includes(input.status)) return [];
  // Conflict of interest: nobody acts on their own application.
  if (input.viewerId === input.applicantId) return [];
  const last = input.decisions.at(-1);
  const actions: EligibilityAction[] = [];
  if (input.viewer === 'counsellor') {
    if (last === undefined && input.hasRule) actions.push('record_check', 'evaluate');
    if (last?.decidedByKind === 'rule' && last.outcome === 'not_eligible') {
      actions.push('request_exception');
    }
    return actions;
  }
  // Two different officers approve (owner decision 2026-12-24): never the
  // requester, and the first approver never takes the second step.
  const requester = input.decisions.find((d) => d.outcome === 'exception_requested')?.decidedBy;
  if (
    (last?.outcome === 'exception_requested' || last?.outcome === 'exception_first_approval') &&
    last.decidedBy !== input.viewerId &&
    requester !== input.viewerId
  ) {
    actions.push('decide_exception');
  }
  actions.push('confirm_identity');
  return actions;
}

/** The view's outcome: the latest decision's, or `pending` before the rule. */
export function currentOutcome(
  decisions: readonly DecisionFacts[],
): EligibilityOutcome | 'pending' {
  return decisions.at(-1)?.outcome ?? 'pending';
}
