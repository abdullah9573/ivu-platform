import type { AgreementService, FranchiseType } from '@ivu/contracts';

// The franchise agreement rules that need no database (Milestone 1 task 20;
// FMS-02, FMS-03, FMS-06; milestone Q-19). The triggers of migration
// 20261222150100 hold the same rules for every writer; these functions give
// the caller a precise answer before the write.

/** Two different HQ people approve a version before it is signed (milestone Q-19). */
export const REQUIRED_APPROVALS = 2;

/** The franchise types open in Phase 1; master franchises open in Phase 3 (SRS §27). */
export const PHASE_ONE_TYPES: readonly FranchiseType[] = ['online', 'support_centre', 'hybrid'];

/** The terms of a version the rules look at. */
export interface AgreementTerms {
  readonly franchiseType: FranchiseType;
  readonly effectiveFrom: string;
  readonly expiresOn: string;
  readonly renewalNoticeDays: number;
  readonly services: readonly AgreementService[];
}

const DAY_MS = 86_400_000;

function utcDay(date: string): number {
  return Date.parse(`${date}T00:00:00Z`);
}

/**
 * Why these terms cannot be a version, or null: a Phase 1 type, a term that
 * ends after it starts, renewal notices that start inside the term, and no
 * centre for an online-only franchise (FMS-02).
 */
export function termsProblem(terms: AgreementTerms): string | null {
  if (!PHASE_ONE_TYPES.includes(terms.franchiseType)) return 'franchise.model_not_open';
  const from = utcDay(terms.effectiveFrom);
  const to = utcDay(terms.expiresOn);
  if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) {
    return 'franchise.agreement_term_invalid';
  }
  if (to - terms.renewalNoticeDays * DAY_MS <= from) return 'franchise.agreement_term_invalid';
  if (terms.franchiseType === 'online' && terms.services.includes('centre_operations')) {
    return 'franchise.service_not_permitted';
  }
  return null;
}

/**
 * Why the caller may not approve, or null: the signed document is recorded
 * first, the preparer, the evidence recorder and anyone else who changed
 * the version's content never approve (four eyes,
 * owner rule "follow industry standards and the SRS"), and each person
 * approves once (two approvals are two people).
 */
export function approvalBlocker(input: {
  readonly hasEvidence: boolean;
  readonly preparedBy: string;
  readonly evidenceRecordedBy: string | null;
  /** Everyone who changed the version's content (terms, parts, evidence). */
  readonly contributors: readonly string[];
  readonly approvers: readonly string[];
  readonly caller: string;
}): string | null {
  if (!input.hasEvidence) return 'franchise.agreement_evidence_missing';
  if (
    input.caller === input.preparedBy ||
    input.caller === input.evidenceRecordedBy ||
    input.contributors.includes(input.caller)
  ) {
    return 'franchise.approver_is_preparer';
  }
  if (input.approvers.includes(input.caller)) return 'franchise.agreement_already_approved';
  return null;
}

/** The whole term as a right's period: from the first UTC day to the day after expiry. */
export function defaultRightPeriod(
  effectiveFrom: string,
  expiresOn: string,
): { readonly validFrom: string; readonly validTo: string } {
  return {
    validFrom: new Date(utcDay(effectiveFrom)).toISOString(),
    validTo: new Date(utcDay(expiresOn) + DAY_MS).toISOString(),
  };
}
