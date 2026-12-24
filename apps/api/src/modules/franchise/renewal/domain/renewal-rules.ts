import type { RenewalMilestone } from '@ivu/contracts';

// The renewal rules that the API answers without a round trip (Milestone 1
// task 50; SRS FMS-10). The database is the wall: the reminder job's
// franchise.renewal_milestone_due() and the renewal triggers of migration
// 20261228900200 hold the same rules; the integration test compares the
// milestone function with renewalMilestoneDue() on the unit test's cases.

const DAY_MS = 86_400_000;

/** Days before expiry at which a reminder follows the renewal notice date. */
export const REMINDER_DAYS_BEFORE_EXPIRY = [90, 30, 7] as const;

/** A civil date (YYYY-MM-DD) as UTC midnight in milliseconds. */
function dayOf(date: string): number {
  return Date.parse(`${date}T00:00:00Z`);
}

/** A civil date `days` after `date` (negative for before). */
export function addDays(date: string, days: number): string {
  return new Date(dayOf(date) + days * DAY_MS).toISOString().slice(0, 10);
}

/** One reminder milestone and the day it falls due. */
export interface DueMilestone {
  readonly milestone: RenewalMilestone;
  readonly dueOn: string;
}

/**
 * The latest reminder milestone due on `today` for a version, or null:
 * `lapsed` from the day after expiry; before that the latest of the renewal
 * notice date and the 90, 30 and 7 days before expiry that fall after the
 * notice date and on or before today. The job sends only this one, so a job
 * that was down never sends a burst of older reminders.
 */
export function renewalMilestoneDue(
  expiresOn: string,
  noticeOn: string,
  today: string,
): DueMilestone | null {
  if (dayOf(today) > dayOf(expiresOn)) {
    return { milestone: 'lapsed', dueOn: addDays(expiresOn, 1) };
  }
  const candidates: DueMilestone[] = [{ milestone: 'notice', dueOn: noticeOn }];
  for (const days of REMINDER_DAYS_BEFORE_EXPIRY) {
    const dueOn = addDays(expiresOn, -days);
    if (dayOf(dueOn) > dayOf(noticeOn)) {
      candidates.push({ milestone: `days_${days}` as RenewalMilestone, dueOn });
    }
  }
  const due = candidates.filter((candidate) => dayOf(candidate.dueOn) <= dayOf(today));
  if (due.length === 0) return null;
  return due.reduce((latest, candidate) =>
    dayOf(candidate.dueOn) > dayOf(latest.dueOn) ? candidate : latest,
  );
}

/** Whether a remediation item is past its due date and not closed. */
export function remediationOverdue(dueOn: string, status: string, today: string): boolean {
  return status !== 'closed' && dayOf(dueOn) < dayOf(today);
}

/** The new term a `renew` decision asks for. */
export interface RenewalTerm {
  readonly effectiveFrom: string;
  readonly expiresOn: string;
  readonly renewalNoticeDays: number;
}

/**
 * Why a renewal term does not continue the expiring version, or null: it
 * starts after the expiring version started and no later than the day after
 * it expires (no gap in cover), ends after it, and its notice date lies
 * inside the new term (task 20's rule).
 */
export function renewalTermProblem(
  current: { readonly effectiveFrom: string; readonly expiresOn: string },
  term: RenewalTerm,
): 'franchise.renewal_version_invalid' | null {
  const from = dayOf(term.effectiveFrom);
  const to = dayOf(term.expiresOn);
  if (
    Number.isNaN(from) ||
    Number.isNaN(to) ||
    from <= dayOf(current.effectiveFrom) ||
    from > dayOf(addDays(current.expiresOn, 1)) ||
    to <= dayOf(current.expiresOn) ||
    to - term.renewalNoticeDays * DAY_MS <= from
  ) {
    return 'franchise.renewal_version_invalid';
  }
  return null;
}
