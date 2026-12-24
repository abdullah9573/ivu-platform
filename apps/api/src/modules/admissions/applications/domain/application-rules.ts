import type {
  AdmissionsDocumentKind,
  ApplicationAction,
  ApplicationStatus,
  FilePurpose,
  FormAnswers,
} from '@ivu/contracts';

// The application rules that need no database (Milestone 1 task 24; SRS
// CMS-ADM-02, REG-01, REG-02; owner decision 2026-12-19 Q-18; milestone
// Decisions 51). The database guard holds the status steps; the rules here
// are the ones it cannot check, because the answers are encrypted under the
// person's key and the files belong to core.

/** The pilot's minimum applicant age (owner decision 2026-12-19, Q-18; no guardian flow). */
export const MINIMUM_APPLICANT_AGE = 18;

/** One missing piece of an application, as the problem's `errors` name it. */
export interface MissingField {
  readonly path: string;
  readonly code: 'missing';
}

/** What a submission needs, as read by the API. */
export interface SubmissionFacts {
  /** Null when the draft has no answers yet. */
  readonly answers: FormAnswers | null;
  readonly privacyNoticeAccepted: boolean;
  readonly documentKinds: readonly AdmissionsDocumentKind[];
}

/**
 * Every missing piece of a draft (CMS-ADM-02: "track missing items"): the
 * three answers, the privacy notice, and academic evidence (a transcript or
 * certificate) unless the applicant asked for the accessible alternative (a
 * video call or post, task 26). Identity is never a required upload: an
 * admissions officer confirms it by document check, video call or in person
 * (milestone Decisions 51).
 */
export function missingForSubmission(facts: SubmissionFacts): MissingField[] {
  const missing: MissingField[] = [];
  const answers = facts.answers;
  if (answers?.countryOfResidence == null) {
    missing.push({ path: 'formAnswers.countryOfResidence', code: 'missing' });
  }
  if (answers?.birthDate == null) missing.push({ path: 'formAnswers.birthDate', code: 'missing' });
  if (answers?.highestQualification == null) {
    missing.push({ path: 'formAnswers.highestQualification', code: 'missing' });
  }
  if (!facts.privacyNoticeAccepted) missing.push({ path: 'privacyNotice', code: 'missing' });
  if (answers?.alternativeVerification == null && !facts.documentKinds.includes('transcript')) {
    missing.push({ path: 'documents.transcript', code: 'missing' });
  }
  return missing;
}

/**
 * Whether a person born on `birthDate` (`YYYY-MM-DD`) is younger than the
 * minimum age on `today` (`YYYY-MM-DD`, UTC). A birthday on 29 February
 * counts as reached on 1 March in a common year.
 */
export function isUnderMinimumAge(birthDate: string, today: string): boolean {
  const [by, bm, bd] = birthDate.split('-').map(Number) as [number, number, number];
  const [ty, tm, td] = today.split('-').map(Number) as [number, number, number];
  let age = ty - by;
  if (tm < bm || (tm === bm && td < bd)) age -= 1;
  return age < MINIMUM_APPLICANT_AGE;
}

/** The civil date of an instant in UTC, `YYYY-MM-DD`. */
export function utcDate(now: Date): string {
  return now.toISOString().slice(0, 10);
}

/** A birth date in the future is never a valid answer. */
export function birthDateInFuture(birthDate: string, today: string): boolean {
  return birthDate > today;
}

/**
 * The upload purpose a document kind must have (milestone Decisions 51):
 * an identity document only its sensitive purpose, everything else the
 * academic evidence purpose; never the other way round.
 */
export function purposeForKind(
  kind: AdmissionsDocumentKind,
): Extract<FilePurpose, 'admissions.evidence' | 'admissions.identity_document'> {
  return kind === 'id' ? 'admissions.identity_document' : 'admissions.evidence';
}

/**
 * Statuses from which the applicant may still withdraw (the database guard
 * has the same list, and since Milestone 1 task 27 also `offer_made` once
 * no offer is live: a live offer is declined instead).
 */
const WITHDRAWABLE: readonly ApplicationStatus[] = [
  'draft',
  'submitted',
  'under_review',
  'waitlisted',
];

/** What the applicant may do now; the screens show only these (milestone rule). */
export function allowedApplicantActions(
  status: ApplicationStatus,
  privacyNoticeAccepted: boolean,
  liveOffer = false,
): ApplicationAction[] {
  const actions: ApplicationAction[] = [];
  if (status === 'draft') {
    actions.push('edit', 'accept_privacy_notice');
    if (privacyNoticeAccepted) actions.push('submit');
  }
  if (WITHDRAWABLE.includes(status) || (status === 'offer_made' && !liveOffer)) {
    actions.push('withdraw');
  }
  return actions;
}

/**
 * The applicant-facing refusal of the enrollment gate: three coarse codes,
 * never the gate's own code, which reveals a franchise's state (task 15
 * review N3); the gate's code is in the audit event.
 */
export function applicantGateCode(gateCode: string): string {
  if (gateCode.startsWith('compliance.country_')) return 'admissions.country_not_open';
  if (gateCode.startsWith('compliance.')) return 'admissions.program_not_open';
  return 'admissions.franchise_not_open';
}
