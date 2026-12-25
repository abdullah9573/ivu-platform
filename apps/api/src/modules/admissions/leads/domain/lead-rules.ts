import type { LeadCommand, LeadStatus } from '@ivu/contracts';

// Lead rules on the API side (Milestone 1 task 23; OPS-02; threat model
// PG-12). The database guard admissions.guard_lead_change_v2() is the wall for
// the status steps; this mirror only decides what a lead answer offers and
// refuses a step before any database work.

/** A counsellor's status step on a lead. */
export type LeadStep = Exclude<LeadCommand, 'check-duplicate'>;

const STEPS: Readonly<Record<LeadStep, { readonly from: readonly LeadStatus[] }>> = {
  // Records the first-contact evidence (method and time from the counsellor).
  contacted: { from: ['new'] },
  qualified: { from: ['contacted'] },
  lost: { from: ['new', 'contacted', 'qualified'] },
};

/** The status after a step, or undefined when the step is not allowed from `from`. */
export function statusAfter(from: LeadStatus, step: LeadStep): LeadStatus | undefined {
  return STEPS[step].from.includes(from) ? step : undefined;
}

/**
 * Statuses from which a duplicate check may run: only after first contact
 * was recorded (PG-12), and never on a lost or converted lead.
 */
export const CHECKABLE_STATUSES: readonly LeadStatus[] = ['contacted', 'qualified'];

/** What the holder of `admissions.lead.manage` may do on a lead in this status. */
export function allowedLeadActions(status: LeadStatus): LeadCommand[] {
  const actions: LeadCommand[] = (Object.keys(STEPS) as LeadStep[]).filter(
    (step) => statusAfter(status, step) !== undefined,
  );
  if (CHECKABLE_STATUSES.includes(status)) actions.push('check-duplicate');
  return actions;
}

/** A phone number with all but its first three and last two characters hidden. */
export function maskPhone(phone: string | null): string | null {
  if (phone === null) return null;
  if (phone.length <= 5) return '•'.repeat(phone.length);
  return `${phone.slice(0, 3)}${'•'.repeat(phone.length - 5)}${phone.slice(-2)}`;
}

/**
 * How soon after a lead's creation a duplicate check raises the
 * create-then-check alert (threat model PG-12): creating a lead from a
 * guessed contact and checking it at once is the enumeration pattern.
 */
export const CREATE_THEN_CHECK_WINDOW_MS = 10 * 60 * 1000;

/** True when a check at `checkedAt` comes within the alert window after `createdAt`. */
export function isCreateThenCheck(createdAt: Date, checkedAt: Date): boolean {
  return checkedAt.getTime() - createdAt.getTime() < CREATE_THEN_CHECK_WINDOW_MS;
}
