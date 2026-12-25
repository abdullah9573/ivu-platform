import type {
  ConsentMethod,
  ContactMethod,
  CreateLeadRequest,
  DuplicateCheckResult,
  Lead,
  LeadCommand,
  LeadForm,
  LeadPage,
  LeadStatus,
  Membership,
  RecordContactRequest,
} from '@ivu/contracts';

/**
 * Shapes of the franchise portal's admissions and dashboard data. Leads use `@ivu/contracts`
 * (`admissions/leads.ts`). The remaining shapes follow docs/architecture/03-data-model.md section 2.6
 * (`admissions`) and SRS OPS-01..03, CMS-ADM-02..04 until their backend contracts land:
 * TODO(M1-41): switch to contract when task 24 (applications), task 26 (eligibility), task 27
 * (offers) and task 34 (dashboard) land.
 */

export type {
  ConsentMethod,
  ContactMethod,
  CreateLeadRequest,
  DuplicateCheckResult,
  Lead,
  LeadCommand,
  LeadForm,
  LeadPage,
  LeadStatus,
  RecordContactRequest,
};

/** Application status as a franchise sees it (data model 2.6); drafts stay with the applicant. */
export type ApplicationStatus =
  | 'submitted'
  | 'under_review'
  | 'waitlisted'
  | 'offer_made'
  | 'accepted'
  | 'rejected'
  | 'withdrawn';

/** Eligibility outcome (data model 2.6 `eligibility_decisions.outcome`). */
export type EligibilityOutcome =
  'eligible' | 'not_eligible' | 'exception_requested' | 'exception_approved';

/** One row of the application list. */
export interface ApplicationSummary {
  id: string;
  applicationNumber: string;
  applicantName: string;
  programme: string;
  intake: string;
  submittedAt: string;
  status: ApplicationStatus;
  /** The latest eligibility outcome, or `pending` before the rule has run. */
  eligibility: EligibilityOutcome | 'pending';
  documentsVerified: number;
  documentsTotal: number;
}

/** How a counsellor checked a document (CMS-ADM-02 accessible alternative to upload). */
export type VerificationMethod = 'file' | 'video_call' | 'post';

/** One document of an application (data model 2.6 `application_documents`). */
export interface ApplicationDocument {
  id: string;
  kind: 'transcript' | 'id' | 'english_test' | 'other';
  fileName: string;
  /** Issued outside the country of the programme: goes to the equivalence check (CMS-ADM-06). */
  foreign: boolean;
  verification: {
    method: VerificationMethod;
    result: 'matches' | 'does_not_match';
    by: string;
    at: string;
  } | null;
}

/** One append-only eligibility decision (data model 2.6 `eligibility_decisions`). */
export interface EligibilityDecision {
  id: string;
  ruleVersion: string;
  outcome: EligibilityOutcome;
  decidedByKind: 'rule' | 'person';
  /** A job title or "Eligibility rule", never a personal email. */
  decidedBy: string;
  reason: string;
  at: string;
}

/** One condition of a conditional offer (data model 2.6 `offer_conditions`). */
export interface OfferCondition {
  code: string;
  description: string;
  status: 'pending' | 'met' | 'waived' | 'failed';
}

/** An offer (data model 2.6 `offers`). */
export interface ApplicationOffer {
  id: string;
  kind: 'conditional' | 'unconditional';
  status: 'issued' | 'accepted' | 'declined' | 'expired' | 'withdrawn';
  expiresAt: string;
  issuedBy: string;
  conditions: OfferCondition[];
}

/** A command the server may allow on an application. */
export type ApplicationCommand =
  'verify-document' | 'request-exception' | 'make-offer' | 'withdraw-offer' | 'waitlist';

/** The body of each application command. Only what the person chose; the server adds the rest. */
export type ApplicationCommandBody =
  | {
      command: 'verify-document';
      documentId: string;
      method: VerificationMethod;
      result: 'matches' | 'does_not_match';
    }
  | { command: 'request-exception'; reason: string }
  | {
      command: 'make-offer';
      kind: 'conditional' | 'unconditional';
      conditions: string[];
      /**
       * A calendar date, `YYYY-MM-DD`. The server sets the end of that day in the intake's time
       * zone, so the expiry never depends on the counsellor's browser.
       */
      replyBy: string;
    }
  | { command: 'withdraw-offer'; reason: string }
  | { command: 'waitlist'; reason: string };

/** One application with its documents, eligibility history and offer. */
export interface ApplicationDetail extends ApplicationSummary {
  documents: ApplicationDocument[];
  /** Oldest first. Never edited: a new decision is a new row. */
  eligibilityHistory: EligibilityDecision[];
  /** The headquarters equivalence check of a foreign credential (CMS-ADM-06, task 56). */
  equivalence: 'not_needed' | 'pending' | 'approved' | 'refused';
  offer: ApplicationOffer | null;
  allowedActions: ApplicationCommand[];
}

/**
 * The centre dashboard (SRS OPS-01, task 34 `GET /v1/franchises/{id}/dashboard`), laid out as the
 * screen design 07 page 01. Pilot figures only; later-phase ones are in `FranchiseSampleData`.
 */
export interface FranchiseDashboard {
  /** The first day of the month shown (ISO date). */
  period: string;
  currency: string;
  territory: string;
  contractStatus: string;
  contractEndsAt: string;
  activeLearners: number;
  /** Change since last month, may be negative. */
  activeLearnersChange: number;
  newEnrolments: number;
  enrolmentTarget: number | null;
  funnel: {
    newLeads: number;
    enquiries: number;
    applied: number;
    offers: number;
    enrolled: number;
  };
  /** Minor units as a decimal string, never a float (CMS-FIN-03). */
  invoicedMinor: string;
  collectedMinor: string;
}

/** A row of a later-phase checklist. */
export interface SampleCheck {
  title: string;
  note: string;
  done: boolean;
}

/**
 * Invented content of the later-phase parts of the centre portal (royalties, support, quality,
 * rooms, training). Loaded only in mock mode and shown under the sample-data banner (Decisions 23).
 */
export interface FranchiseSampleData {
  dashboard: {
    openTickets: number;
    ticketsLate: number;
    satisfaction: string;
    responses: number;
    statementMonth: string;
    refundsMinor: string;
    eligibleMinor: string;
    royaltyLabel: string;
    royaltyMinor: string;
    shareMinor: string;
    royaltyDueAt: string;
    week: { day: string; date: string; title: string; note: string }[];
  };
  compliance: {
    audit: { title: string; due: string; done: number; total: number; items: SampleCheck[] };
    training: { name: string; role: string; status: string; tone: Tone }[];
    agreement: { label: string; value: string }[];
  };
  centre: {
    summary: string;
    rooms: {
      room: string;
      seats: string;
      equipment: string;
      access: string;
      today: string;
      tone: Tone;
    }[];
    bookings: { time: string; who: string; room: string; purpose: string }[];
    hours: { title: string; text: string }[];
  };
  staffTraining: { course: string; who: string }[];
}

/** Words shown for each status. Status is a word (Design principle 5). */
export const LEAD_STATUS: Record<LeadStatus, string> = {
  new: 'New',
  contacted: 'Contacted',
  qualified: 'Qualified',
  converted: 'Applying',
  lost: 'Not interested',
};

/** Words shown for each contact method. */
export const CONTACT_METHOD: Record<ContactMethod, string> = {
  phone: 'Phone call',
  email: 'Email',
  in_person: 'In person',
  message: 'Message',
};

/** Words shown for each application status. */
export const APPLICATION_STATUS: Record<ApplicationStatus, string> = {
  submitted: 'Submitted',
  under_review: 'In review',
  waitlisted: 'Waitlisted',
  offer_made: 'Offer made',
  accepted: 'Accepted',
  rejected: 'Rejected',
  withdrawn: 'Withdrawn',
};

/** Words shown for each eligibility outcome. */
export const ELIGIBILITY: Record<EligibilityOutcome | 'pending', string> = {
  pending: 'Not checked yet',
  eligible: 'Eligible',
  not_eligible: 'Not eligible',
  exception_requested: 'Exception asked',
  exception_approved: 'Exception approved',
};

/** Words shown for each document kind. */
export const DOCUMENT_KIND: Record<ApplicationDocument['kind'], string> = {
  transcript: 'Transcript',
  id: 'Identity document',
  english_test: 'English test result',
  other: 'Other document',
};

/** Words shown for each verification method. */
export const METHOD: Record<VerificationMethod, string> = {
  file: 'Uploaded file checked',
  video_call: 'Checked in a video call',
  post: 'Original sent by post',
};

/** Words shown for each offer status. */
export const OFFER_STATUS: Record<ApplicationOffer['status'], string> = {
  issued: 'Waiting for the applicant',
  accepted: 'Accepted',
  declined: 'Declined',
  expired: 'Expired',
  withdrawn: 'Withdrawn',
};

/** Words shown for each duplicate check result. */
export const DUPLICATE_CHECK: Record<DuplicateCheckResult, string> = {
  not_checked: 'Not checked',
  none: 'No duplicate found',
  duplicate: 'Possible duplicate',
};

/** The colour of a status word. */
export type Tone = 'neutral' | 'info' | 'success' | 'warning' | 'danger';

/** Tones of the status words above. */
export const TONE: Record<string, Tone> = {
  New: 'info',
  Contacted: 'info',
  Qualified: 'info',
  Applying: 'warning',
  'Not interested': 'neutral',
  'Sent to IVU HQ': 'warning',
  Submitted: 'info',
  'In review': 'info',
  Waitlisted: 'neutral',
  'Offer made': 'success',
  Accepted: 'success',
  Rejected: 'danger',
  Withdrawn: 'neutral',
  'Not checked yet': 'neutral',
  Eligible: 'success',
  'Not eligible': 'danger',
  'Exception asked': 'warning',
  'Exception approved': 'success',
  'Waiting for the applicant': 'info',
  Declined: 'neutral',
  Expired: 'neutral',
  'Not checked': 'neutral',
  'No duplicate found': 'success',
  'Possible duplicate': 'warning',
  'Check limit reached': 'warning',
  Active: 'success',
  Suspended: 'warning',
  Ended: 'neutral',
  Pending: 'info',
  Matches: 'success',
  'Does not match': 'danger',
  'Waiting for headquarters': 'warning',
  'Approved by headquarters': 'success',
  'Refused by headquarters': 'danger',
  'Not needed': 'neutral',
};

/**
 * A staff membership with the person's display name, decrypted on the server for same-tenant
 * holders of `core.membership.manage` only (owner decision 2026-12-21; follow-up to task 3).
 * TODO(M1-3): switch to the task 3 contract once its staff list returns the display name.
 */
export interface StaffMember extends Membership {
  displayName: string | null;
}

/** A keyset page of staff members. */
export interface StaffMemberPage {
  items: StaffMember[];
  nextCursor: string | null;
}
