import type {
  ApplicationDocumentKind,
  ApplicationOwnerInput,
  DueDiligenceCheckType,
  FranchiseApplicationStatus,
  FranchiseModel,
} from '@ivu/contracts';

// The franchise application rules (Milestone 1 task 19; FMS-05, FMS-08;
// SRS §27 phase order; decision log 2026-12-22). The database holds the same
// rules in its triggers (migration 20261222110200) for every writer; these
// pure functions let the API answer with a precise problem before it writes,
// and the unit tests pin both to one table.

/** Every application status (FMS-08: `draft` is the prospect, `submitted` the applicant). */
export const APPLICATION_STATUSES: readonly FranchiseApplicationStatus[] = [
  'draft',
  'submitted',
  'due_diligence',
  'approved',
  'rejected',
  'withdrawn',
];

/** Who takes a step: the applicant, or an HQ reviewer or decider (never the applicant). */
export type ApplicationActor = 'applicant' | 'hq';

/** One allowed status step and who takes it. */
export interface ApplicationTransition {
  readonly from: FranchiseApplicationStatus;
  readonly to: FranchiseApplicationStatus;
  readonly actor: ApplicationActor;
}

/**
 * The allowed steps, the same table as franchise.check_application_change().
 * Anything else is refused (FMS-08 "invalid transitions are rejected").
 */
export const APPLICATION_TRANSITIONS: readonly ApplicationTransition[] = [
  { from: 'draft', to: 'submitted', actor: 'applicant' },
  { from: 'draft', to: 'withdrawn', actor: 'applicant' },
  { from: 'submitted', to: 'withdrawn', actor: 'applicant' },
  { from: 'due_diligence', to: 'withdrawn', actor: 'applicant' },
  { from: 'submitted', to: 'due_diligence', actor: 'hq' },
  { from: 'due_diligence', to: 'approved', actor: 'hq' },
  { from: 'submitted', to: 'rejected', actor: 'hq' },
  { from: 'due_diligence', to: 'rejected', actor: 'hq' },
];

/** The allowed step from `from` to `to`, or undefined when it is not allowed. */
export function applicationTransition(
  from: FranchiseApplicationStatus,
  to: FranchiseApplicationStatus,
): ApplicationTransition | undefined {
  return APPLICATION_TRANSITIONS.find((step) => step.from === from && step.to === to);
}

/** Statuses after which nothing changes (the created tenant id aside). */
export const FINAL_APPLICATION_STATUSES: readonly FranchiseApplicationStatus[] = [
  'approved',
  'rejected',
  'withdrawn',
];

/**
 * Franchise models open in Phase 1: direct franchises only; the country
 * master partner (`master`) waits for Phase 3 (SRS §27 phase order,
 * milestone Decisions 19). The form may show it, locked.
 */
export const PHASE_ONE_MODELS: readonly FranchiseModel[] = ['online', 'support_centre', 'hybrid'];

/** The tenant type a model asks for. */
export function proposedTypeOf(model: FranchiseModel): 'franchise' | 'master_franchise' {
  return model === 'master' ? 'master_franchise' : 'franchise';
}

/**
 * The documents a submitted application must carry, one of each (FMS-05:
 * legal entity, business plan, references, funding evidence, jurisdictional
 * documents). Beneficial ownership is the owner list; an ownership document
 * is optional evidence.
 */
export const REQUIRED_DOCUMENT_KINDS: readonly ApplicationDocumentKind[] = [
  'legal_entity',
  'business_plan',
  'reference',
  'funding',
  'jurisdictional',
];

/** The four HQ checks (FMS-05); approval needs all four `passed`. */
export const DUE_DILIGENCE_CHECK_TYPES: readonly DueDiligenceCheckType[] = [
  'risk',
  'finance',
  'legal',
  'academic',
];

/** At most this many owners and documents per application (the database holds the same caps). */
export const MAX_OWNERS = 20;
/** At most this many documents per application. */
export const MAX_DOCUMENTS = 30;

/** Why an owner list is refused, or null when it is acceptable. */
export function ownerListProblem(
  owners: readonly Pick<ApplicationOwnerInput, 'ownershipBasisPoints' | 'isApplicant'>[],
):
  | 'franchise.owners_exceed_total'
  | 'franchise.owners_two_applicants'
  | 'franchise.owners_too_many'
  | null {
  if (owners.length > MAX_OWNERS) return 'franchise.owners_too_many';
  if (owners.filter((owner) => owner.isApplicant).length > 1) {
    return 'franchise.owners_two_applicants';
  }
  const total = owners.reduce((sum, owner) => sum + owner.ownershipBasisPoints, 0);
  return total > 10_000 ? 'franchise.owners_exceed_total' : null;
}

/** What an application needs before it can be submitted. */
export interface SubmissionInput {
  readonly registrationNumber: string | null;
  readonly city: string | null;
  readonly owners: readonly Pick<ApplicationOwnerInput, 'ownershipBasisPoints' | 'isApplicant'>[];
  readonly documentKinds: readonly ApplicationDocumentKind[];
}

/** The missing items of a draft, as stable codes; empty when it is complete. */
export function missingForSubmission(input: SubmissionInput): string[] {
  const missing: string[] = [];
  if (input.registrationNumber === null) missing.push('registration_number');
  if (input.city === null) missing.push('city');
  if (input.owners.length === 0) missing.push('owners');
  else if (ownerListProblem(input.owners) !== null) missing.push('owners_valid');
  for (const kind of REQUIRED_DOCUMENT_KINDS) {
    if (!input.documentKinds.includes(kind)) missing.push(`document_${kind}`);
  }
  return missing;
}

/** One check as the approval rule needs it. */
export interface CheckState {
  readonly checkType: DueDiligenceCheckType;
  readonly status: 'pending' | 'passed' | 'failed';
  /** Who opened due diligence (the same person on every check). */
  readonly openedBy: string;
  readonly reviewerPersonId: string | null;
}

/** The two checks one person may not both record (owner decision 2026-12-22). */
export const SEPARATE_REVIEWER_CHECKS: readonly DueDiligenceCheckType[] = ['legal', 'finance'];

/**
 * Why `reviewerId` may not record `checkType`, or null when they may: the
 * legal and the finance check are recorded by different people, so due
 * diligence always has at least two reviewers (owner decision 2026-12-22;
 * SRS: legal, finance and academic teams review the application).
 */
export function recordBlocker(
  checks: readonly CheckState[],
  checkType: DueDiligenceCheckType,
  reviewerId: string,
): 'franchise.check_same_reviewer' | null {
  if (!SEPARATE_REVIEWER_CHECKS.includes(checkType)) return null;
  return checks.some(
    (check) =>
      SEPARATE_REVIEWER_CHECKS.includes(check.checkType) &&
      check.checkType !== checkType &&
      check.reviewerPersonId === reviewerId,
  )
    ? 'franchise.check_same_reviewer'
    : null;
}

/**
 * Why `deciderId` may not approve (or, with `forRejection`, reject) given the
 * checks, or null when they may. Separation of duties (owner decision
 * 2026-12-22): the decider neither opened due diligence nor recorded a check
 * (approver != reviewer). Approval also needs all four checks passed (FMS-05
 * "incomplete or rejected checks prevent activation") by at least two
 * reviewers.
 */
export function decisionBlocker(
  checks: readonly CheckState[],
  deciderId: string,
  forRejection = false,
):
  | 'franchise.decider_is_reviewer'
  | 'franchise.decider_opened_review'
  | 'franchise.checks_not_passed'
  | 'franchise.checks_one_reviewer'
  | 'franchise.check_same_reviewer'
  | null {
  if (checks.some((check) => check.reviewerPersonId === deciderId)) {
    return 'franchise.decider_is_reviewer';
  }
  if (checks.some((check) => check.openedBy === deciderId)) {
    return 'franchise.decider_opened_review';
  }
  if (forRejection) return null;
  const passed = new Set(
    checks.filter((check) => check.status === 'passed').map((check) => check.checkType),
  );
  if (!DUE_DILIGENCE_CHECK_TYPES.every((type) => passed.has(type))) {
    return 'franchise.checks_not_passed';
  }
  const reviewers = new Set(checks.map((check) => check.reviewerPersonId));
  if (reviewers.size < 2) return 'franchise.checks_one_reviewer';
  const reviewerOf = (type: DueDiligenceCheckType) =>
    checks.find((check) => check.checkType === type)?.reviewerPersonId;
  return reviewerOf('legal') === reviewerOf('finance') ? 'franchise.check_same_reviewer' : null;
}
