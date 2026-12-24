import type { ConditionWaiverStatus } from '@ivu/contracts';

// The rules of the condition waiver views (Milestone 1 task 27b; SRS
// CMS-ADM-04; Decisions 55; owner decision 2026-12-24). The database holds
// the walls: admissions.request_condition_waiver() and
// admissions.decide_condition_waiver() (migration 20261230200100) and the
// chain guard check the caller, the separations of duty and the condition
// again. These functions only shape the views and tell the screens what
// the caller may do next; they never decide a write.

/** One stored waiver step, as the views read it. */
export interface WaiverStepFacts {
  readonly step: 'requested' | 'first_approval' | 'approved' | 'refused';
  readonly decidedBy: string;
}

/** One waiver (its steps in chain order) as the action rules read it. */
export interface WaiverFacts {
  readonly status: ConditionWaiverStatus;
  readonly requestedBy: string;
  readonly firstApprovedBy: string | null;
}

/**
 * Where a waiver stands: its last step, or `lapsed` while it is still open
 * but its condition is no longer pending or its offer no longer live (the
 * definer would refuse every decision).
 */
export function waiverStatus(
  steps: readonly WaiverStepFacts[],
  conditionPending: boolean,
  offerLive: boolean,
): ConditionWaiverStatus {
  const last = steps.at(-1);
  if (last === undefined) throw new Error('admissions.waiver_without_request');
  if (last.step === 'approved' || last.step === 'refused') return last.step;
  if (!conditionPending || !offerLive) return 'lapsed';
  return last.step === 'first_approval' ? 'first_approved' : 'requested';
}

/** Whether a waiver still waits for an HQ decision. */
export function isOpenWaiver(waiver: WaiverFacts): boolean {
  return waiver.status === 'requested' || waiver.status === 'first_approved';
}

/**
 * Whether the HQ viewer may take the next step of a waiver: it is open and
 * the viewer neither requested it nor gave its first approval (two
 * different people, owner decision 2026-12-24).
 */
export function mayDecideWaiver(waiver: WaiverFacts, viewerId: string): boolean {
  return (
    isOpenWaiver(waiver) && waiver.requestedBy !== viewerId && waiver.firstApprovedBy !== viewerId
  );
}

/** How a stored condition reads in the views: a waived one is `waived` (it counts as met). */
export function conditionViewStatus(
  status: 'pending' | 'met' | 'failed',
  method: 'document' | 'video_call' | 'post' | 'waiver' | null,
): 'pending' | 'met' | 'failed' | 'waived' {
  return status === 'met' && method === 'waiver' ? 'waived' : status;
}
