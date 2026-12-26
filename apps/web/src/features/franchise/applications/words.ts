import type {
  AdmissionsDocument,
  ApplicationStatus,
  ConditionWaiverStatus,
  ConditionWaiverRequestReason,
  EligibilityCheckMethod,
  EligibilityFinding,
  EligibilityOutcome,
  ExceptionRequestReason,
  OfferBlocker,
  OfferConditionCode,
  OfferWithdrawalReason,
  RejectionReason,
  WaitlistReason,
} from '@ivu/contracts';
import { CounsellorConditionCodeSchema } from '@ivu/contracts';

// Words for the codes of the admissions contracts (screen plan FE-5b, CEN-04). Status is a word
// (Design principle 5); the tones live in ../model.ts (TONE). Codes stay codes on the wire.

/** Application statuses. */
export const APPLICATION_STATUS: Record<ApplicationStatus, string> = {
  draft: 'Draft',
  submitted: 'Submitted',
  under_review: 'In review',
  waitlisted: 'Waitlisted',
  offer_made: 'Offer made',
  accepted: 'Accepted',
  declined: 'Declined',
  rejected: 'Rejected',
  withdrawn: 'Withdrawn',
};

/** Eligibility outcomes, and `pending` before the rule has decided. */
export const OUTCOME: Record<EligibilityOutcome | 'pending', string> = {
  pending: 'Not checked yet',
  eligible: 'Eligible',
  not_eligible: 'Not eligible',
  exception_requested: 'Exception asked',
  exception_first_approval: 'Exception asked',
  exception_approved: 'Exception approved',
  appeal_upheld: 'Exception approved',
};

/** Findings of one check of the rule. */
export const FINDING: Record<EligibilityFinding, string> = {
  met: 'Met',
  not_met: 'Not met',
  borderline: 'Borderline',
  foreign_credential: 'Issued abroad (equivalence needed)',
};

/** How a check or a condition was verified (CMS-ADM-02: alternatives to an upload). */
export const METHOD: Record<EligibilityCheckMethod, string> = {
  document: 'From a document',
  video_call: 'By video call',
  post: 'By post',
};

/** Why an offer cannot be made yet. */
export const BLOCKER: Record<OfferBlocker, string> = {
  eligibility_not_positive: 'The rule has not found the applicant eligible.',
  identity_not_confirmed: 'Headquarters has not confirmed the applicant’s identity.',
};

/** Reasons for asking headquarters for an exception. */
export const EXCEPTION_REASON: Record<ExceptionRequestReason, string> = {
  borderline_result: 'The result is just below the requirement',
  equivalent_experience: 'Equivalent work experience',
  alternative_evidence: 'Other evidence shows the requirement is met',
  other_circumstances: 'Other circumstances',
};

/** Reasons for the waiting list. */
export const WAITLIST_REASON: Record<WaitlistReason, string> = {
  cohort_full: 'The intake is full',
  awaiting_capacity: 'Waiting for more places',
  late_application: 'The application came late',
};

/** Reasons for a rejection (task 27; `offer_not_taken_up` is set by the server). */
export const REJECTION_REASON: Partial<Record<RejectionReason, string>> = {
  not_eligible: 'Not eligible',
  identity_not_confirmed: 'Identity not confirmed',
  cohort_full: 'The intake is full',
  incomplete_evidence: 'Evidence is incomplete',
};

/** Offer conditions. */
export const CONDITION: Record<OfferConditionCode, string> = {
  final_transcript: 'Final transcript',
  english_test_result: 'English test result',
  qualification_completion: 'Proof the qualification is complete',
  original_documents: 'Original documents',
  // Added by the server when the intake asks for a deposit (Milestone 2 task 5); never chosen here.
  deposit: 'Deposit paid',
};

/** A condition a counsellor may set (the contract's counsellor codes). */
export type CounsellorConditionCode = (typeof CounsellorConditionCodeSchema.options)[number];

/** The conditions a counsellor may set on an offer: every one but the server's deposit. */
export const COUNSELLOR_CONDITIONS: readonly CounsellorConditionCode[] =
  CounsellorConditionCodeSchema.options;

/** Reasons for withdrawing an offer. */
export const WITHDRAWAL_REASON: Record<OfferWithdrawalReason, string> = {
  issued_in_error: 'It was issued by mistake',
  conditions_cannot_be_met: 'The conditions cannot be met',
  programme_cancelled: 'The programme was cancelled',
  applicant_request: 'The applicant asked',
};

/** Reasons for asking headquarters to waive a condition. */
export const WAIVER_REASON: Record<ConditionWaiverRequestReason, string> = {
  equivalent_evidence_held: 'We already hold equivalent evidence',
  condition_not_applicable: 'The condition does not apply to this applicant',
  issued_in_error: 'The condition was set by mistake',
  exceptional_circumstances: 'Exceptional circumstances',
};

/** Document kinds. */
export const DOCUMENT_KIND: Record<AdmissionsDocument['kind'], string> = {
  transcript: 'Transcript',
  id: 'Identity document',
  english_test: 'English test',
  other: 'Other document',
};

/** Where a document's file stands after the malware scan. */
export const FILE_STATUS: Record<AdmissionsDocument['fileStatus'], string> = {
  awaiting_upload: 'Not uploaded',
  uploaded: 'Being checked',
  available: 'Ready',
  rejected: 'Refused by the file check',
  unknown: 'Unknown',
};

/** Waiver request statuses (two HQ officers decide). */
export const WAIVER_STATUS: Record<ConditionWaiverStatus, string> = {
  requested: 'Waiver asked',
  first_approved: 'Waiver: first approval given',
  approved: 'Waived',
  refused: 'Waiver refused',
  lapsed: 'Waiver lapsed',
};

/** Options of a select from a word map. */
export const optionsOf = <K extends string>(words: Partial<Record<K, string>>) =>
  (Object.entries(words) as [K, string][]).map(([value, label]) => ({ value, label }));
