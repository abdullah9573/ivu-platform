import type { LifecycleBlocker, OnboardingTaskCode } from '@ivu/contracts';

// The pure rules of franchise onboarding (Milestone 1 task 21; FMS-07,
// HEF-12; milestone Decisions 30, 37 and 44). The database holds the same
// rules (migrations 20261223100200 and 20261223100300); these let the API
// answer early with a fixed code and the job decide when to open a
// re-check. Money is bigint minor units (02 D5), never a JavaScript number.

/** The checklist items in display order (franchise.onboarding_task_codes()). */
export const ONBOARDING_TASK_CODES: readonly OnboardingTaskCode[] = [
  'authorized_domains',
  'staff_identities',
  'staff_training',
  'payment_configuration',
  'compliance_checklist',
  'refund_rules',
  'complaints_appeals',
  'hef_01_degree_authority',
  'hef_02_academic_credits',
  'hef_03_transnational_publication',
  'hef_04_academic_governance',
  'hef_15_regulatory_reporting',
];

/** Items that may be not applicable: HQ collects (Q-8); no reporting duty (Decisions 30, Q-14). */
export const NOT_APPLICABLE_ALLOWED: ReadonlySet<OnboardingTaskCode> = new Set([
  'payment_configuration',
  'hef_15_regulatory_reporting',
]);

/** Items whose entries carry evidence (compliance items and HEF validations). */
export const EVIDENCE_REQUIRED: ReadonlySet<OnboardingTaskCode> = new Set([
  'compliance_checklist',
  'refund_rules',
  'complaints_appeals',
  'hef_01_degree_authority',
  'hef_02_academic_credits',
  'hef_03_transnational_publication',
  'hef_04_academic_governance',
  'hef_15_regulatory_reporting',
]);

/** A checklist entry as asked for. */
export interface TaskEntry {
  readonly code: OnboardingTaskCode;
  readonly status: 'done' | 'not_applicable' | 'reopened';
  readonly evidenceFileId?: string | undefined;
  readonly reasonCode?: string | undefined;
}

/** Why a checklist entry is malformed, or null (the table checks say the same). */
export function taskEntryProblem(entry: TaskEntry): string | null {
  if (entry.status === 'not_applicable' && !NOT_APPLICABLE_ALLOWED.has(entry.code)) {
    return 'franchise.onboarding_not_applicable_refused';
  }
  if (entry.status !== 'done' && entry.reasonCode === undefined) {
    return 'franchise.onboarding_reason_missing';
  }
  if (
    entry.status !== 'reopened' &&
    EVIDENCE_REQUIRED.has(entry.code) &&
    entry.evidenceFileId === undefined
  ) {
    return 'franchise.onboarding_evidence_missing';
  }
  return null;
}

/** The outcome of a confirmed funding check (Decisions 37). */
export type FundingOutcome = 'sufficient' | 'shortfall';

/**
 * The amount HQ must hold: max(cost to finish the current term for every
 * enrolled student, six months of the franchise's delivery cost).
 */
export function requiredFunding(termCostMinor: bigint, deliveryCostSixMonthsMinor: bigint): bigint {
  return termCostMinor > deliveryCostSixMonthsMinor ? termCostMinor : deliveryCostSixMonthsMinor;
}

/** Sufficient when the instrument covers the requirement, shortfall otherwise. */
export function fundingOutcome(
  amountMinor: bigint,
  termCostMinor: bigint,
  deliveryCostSixMonthsMinor: bigint,
): FundingOutcome {
  return amountMinor >= requiredFunding(termCostMinor, deliveryCostSixMonthsMinor)
    ? 'sufficient'
    : 'shortfall';
}

/**
 * Whether enrolment has risen more than 20% since the last sufficient
 * check (Decisions 44), in integers: now × 5 > then × 6. From zero, any
 * enrolment is a rise.
 */
export function enrolmentRoseBeyondLimit(enrolledAtCheck: number, enrolledNow: number): boolean {
  return enrolledNow * 5 > enrolledAtCheck * 6;
}

/** A franchise whose teach-out is funded now, with its last sufficient check. */
export interface RecheckCandidate {
  readonly tenantId: string;
  readonly checkId: string;
  /** When the evidence of that check was submitted: term starts are compared with it. */
  readonly submittedAt: Date;
  readonly enrolledCount: number;
}

/** A term (an academic session of type term or semester) and its first day, UTC. */
export interface TermStart {
  readonly sessionId: string;
  readonly startsOn: string;
}

/** One re-check the job opens. */
export interface RecheckToOpen {
  readonly tenantId: string;
  readonly trigger: 'term_start' | 'enrolment_rise';
  readonly triggerRef: string;
  readonly enrolledCount: number | null;
}

/**
 * The re-checks due for one funded franchise (Decisions 44): one for every
 * term that started after the day its last sufficient check was submitted and by
 * today, and one when enrolment rose more than 20% above that check's
 * count (`enrolledNow` is null while no enrolment count exists). The
 * database opens each at most once (one per trigger and reference).
 */
export function rechecksDue(
  candidate: RecheckCandidate,
  terms: readonly TermStart[],
  today: string,
  enrolledNow: number | null,
): RecheckToOpen[] {
  const submittedOn = candidate.submittedAt.toISOString().slice(0, 10);
  const due: RecheckToOpen[] = terms
    .filter((term) => term.startsOn > submittedOn && term.startsOn <= today)
    .map((term) => ({
      tenantId: candidate.tenantId,
      trigger: 'term_start' as const,
      triggerRef: term.sessionId,
      enrolledCount: enrolledNow,
    }));
  if (enrolledNow !== null && enrolmentRoseBeyondLimit(candidate.enrolledCount, enrolledNow)) {
    due.push({
      tenantId: candidate.tenantId,
      trigger: 'enrolment_rise',
      triggerRef: candidate.checkId,
      enrolledCount: enrolledNow,
    });
  }
  return due;
}

/** The name of the TXT record that proves control of a domain. */
export function verificationRecordName(domain: string): string {
  return `_ivu-verification.${domain}`;
}

/** The value of that TXT record. */
export function verificationRecordValue(token: string): string {
  return `ivu-verification=${token}`;
}

/**
 * Whether the TXT answer proves control: one record, joined from its
 * strings (RFC 7208 style), equals the expected value exactly.
 */
export function txtProvesControl(records: readonly (readonly string[])[], token: string): boolean {
  const expected = verificationRecordValue(token);
  return records.some((chunks) => chunks.join('') === expected);
}

/** Every blocker code the API may answer (contract LifecycleBlockerSchema). */
export const LIFECYCLE_BLOCKERS: readonly LifecycleBlocker[] = [
  'franchise.activation_agreement_unsigned',
  'franchise.activation_due_diligence_incomplete',
  'franchise.activation_checklist_incomplete',
  'franchise.activation_domain_unverified',
  'franchise.activation_teach_out_unapproved',
  'franchise.activation_teach_out_unfunded',
  'franchise.activation_requester_is_checker',
  'franchise.activation_approver_is_preparer',
  'compliance.country_not_approved',
  'compliance.country_review_incomplete',
  'compliance.country_signoffs_incomplete',
];

/** True for a code the contract knows. */
export function isLifecycleBlocker(code: string): code is LifecycleBlocker {
  return (LIFECYCLE_BLOCKERS as readonly string[]).includes(code);
}
