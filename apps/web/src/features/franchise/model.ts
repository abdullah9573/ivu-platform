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
