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

/** The franchise dashboard (`GET /v1/franchises/{id}/dashboard`), the contract's own type. */
export type { FranchiseDashboard } from '@ivu/contracts';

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
    /** The currency of the invented royalty figures, apart from any real statement. */
    currency: string;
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
 * holders of `core.membership.manage` only (owner decision 2026-12-21; the task 3 contract carries
 * it since Milestone 2 task 4).
 */
export type StaffMember = Membership;

/** A keyset page of staff members. */
export interface StaffMemberPage {
  items: StaffMember[];
  nextCursor: string | null;
}
