/*
 * Stand-in shapes for the student self-service API (Milestone 1 task 44). The backend owns the real
 * Zod schemas in `packages/contracts`; until they land, these types follow
 * docs/architecture/03-data-model.md sections 2.7 (sis), 2.11 (finance) and 2.13 (compliance), and
 * the mock server answers with them. Every path is under `/students/me`: the API takes the student
 * from the verified token, so the browser never sends a student id (CMS-SIS-01).
 *
 * Money is a decimal string of whole minor units with its currency, never a float (CMS-FIN-03).
 * Every total, balance and status here is computed by the server; the screens only show them.
 */

/** A student's emergency contact (CMS-SIS-01). */
export interface EmergencyContact {
  name: string;
  relationship: string;
  /** With the country code, as typed. */
  phone: string;
}

/**
 * The signed-in student's own record (`sis.students` plus identity).
 * The view of the API's answers (`@ivu/contracts`), combined in `lib/api-student.ts`.
 */
export interface StudentRecord {
  /** The server-made student number, such as `IVU-26-000123`. */
  studentNumber: string;
  displayName: string;
  /**
   * The sign-in email, where the answer carries it (the real profile reads do not). Read-only
   * here: a student never changes it on this page (IDN-12).
   */
  email?: string;
  emergencyContact: EmergencyContact | null;
  /** Optimistic lock: a stale save answers 409. */
  rowVersion: number;
}

/** What the student sends to change their emergency contact. */
export interface EmergencyContactInput extends EmergencyContact {
  rowVersion: number;
}

/** The status of a program enrollment (03 section 2.7). */
export type ProgramEnrollmentStatus =
  'active' | 'completed' | 'withdrawn' | 'transferred_out' | 'dismissed';

/**
 * What the signed program authorization says about the award, word for word
 * (`compliance.program_authorizations`; HEF-03, REG-02, Milestone 1 Decisions 16). The web app
 * never writes or rewords this text.
 */
export interface AwardDisclosure {
  /**
   * The id of this exact text version. The checkout request carries it, so the evidence of what the
   * student confirmed before paying is kept (owner decision 2026-12-21, HEF-03).
   */
  disclosureId: string;
  awardingBody: string;
  /** Absent where the API's answer does not carry it (the checkout disclosure). */
  qualificationLevel?: string;
  recognitionNotes: string;
  /**
   * Where the text comes from (the checkout disclosure): `invoice`, recorded on the invoice at
   * issue, or `enrollment`, the current authorization of the student's programme because no text
   * was recorded on the invoice. Absent elsewhere.
   */
  source?: 'invoice' | 'enrollment';
}

/**
 * One program the student studies (`sis.program_enrollments`). A student may study several (DM-1).
 * The view of the API's answer (`@ivu/contracts`), mapped in `lib/student-adapters.ts`.
 */
export interface ProgramEnrollment {
  id: string;
  programCode: string;
  programName: string;
  /** The curriculum version, kept for the life of the enrollment (CMS-SIS-02). */
  curriculumVersion: string;
  cohort: string;
  status: ProgramEnrollmentStatus;
  startedOn: string;
  completedOn: string | null;
  /** The name of the franchise or centre the student enrolled through, when the API gives it. */
  enrolledVia?: string;
  /**
   * Null when no current authorization covers the program here; absent when the answer does not
   * carry the award at all (the own record does not).
   */
  award?: AwardDisclosure | null;
}

/** Key dates of one academic session (`sis.session_dates`; CMS-SIS-03). */
export interface EnrolmentSession {
  id: string;
  name: string;
  /** Last moment to add a course. */
  addUntil: string;
  /** Last moment to drop without a record. */
  dropUntil: string;
  /** Last moment to withdraw; the record shows W. */
  withdrawUntil: string;
  /** True while the server accepts new course choices for this session. */
  addOpen: boolean;
  /** The academic rule for a full load in this session, in credits. */
  creditsMin: number;
  creditsMax: number;
}

/** Whether a course is required by the programme or one of a group of electives. */
export type CourseKind = 'required' | 'elective';

/** How a course is taught, shared by an offering and an enrollment in it. */
export interface CourseDelivery {
  offeringId: string;
  kind: CourseKind;
  schedule: string;
  /** For example "AI professor and labs". */
  delivery: string;
  liveClassesPerWeek: number;
}

/** A command the student may run on a course enrollment. The server decides which apply. */
export type CourseEnrolmentAction = 'drop' | 'withdraw';

/** Status of a course enrollment (03 section 2.7). */
export type CourseEnrolmentStatus = 'enrolled' | 'dropped' | 'withdrawn' | 'completed';

/** One course the student takes (`sis.course_enrollments`). */
export interface CourseEnrolment extends CourseDelivery {
  id: string;
  sessionId: string;
  courseCode: string;
  courseTitle: string;
  credits: number;
  section: string;
  status: CourseEnrolmentStatus;
  allowedActions: CourseEnrolmentAction[];
}

/** One course the student could add (`sis.course_offerings`). */
export interface CourseOffering extends Omit<CourseDelivery, 'offeringId'> {
  id: string;
  sessionId: string;
  courseCode: string;
  courseTitle: string;
  credits: number;
  schedule: string;
  seatsLeft: number;
  /** Course codes that must be passed first (curriculum rules). */
  prerequisites: string[];
  /** `add` when the server would accept it now. */
  allowedActions: 'add'[];
  /** Why the course cannot be added now, in plain words, when `add` is missing. */
  notOpenReason: string | null;
  /**
   * A suggestion written by the AI adviser, shown with the AI label, or null. The AI adviser is
   * later-phase: the web app shows it only with sample data until it is built.
   */
  adviserNote: string | null;
}

/**
 * The add, drop and withdraw screen in one answer.
 * TODO(M1-44): switch to contract when task 29 lands.
 */
export interface EnrolmentView {
  sessions: EnrolmentSession[];
  /**
   * Credits the student has earned on their programme, and the credits it needs, rounded down to
   * whole credits by the server (the record keeps `credits_earned_x100`).
   */
  programCredits: { earned: number; required: number };
  enrolled: CourseEnrolment[];
  offerings: CourseOffering[];
}

/**
 * What a hold stops (`sis.hold_types`). No financial or administrative hold ever stops access to
 * earned records, an unofficial transcript or the release of results (FINF-07, FMS-08, REG-06;
 * owner decision 2026-12-21), so there is no flag for those.
 */
export interface HoldBlocks {
  registration: boolean;
  examEntry: boolean;
  /**
   * Conferring the award. Like the official transcript, only a manual registrar hold with a
   * recorded reason and audit may set it, never an automatic one (owner decision 2026-12-21).
   */
  award: boolean;
  /**
   * Issuing an official transcript. Only a manual registrar hold with a recorded reason and audit
   * may set it, never an automatic one (owner decision 2026-12-21).
   */
  officialTranscript: boolean;
}

/** Who placed a hold: a module automatically, or the registrar by hand with a recorded reason. */
export type HoldSource = 'finance' | 'admissions' | 'registrar';

/**
 * An active hold on the student's account (`sis.holds`).
 * The view of the API's answer (`@ivu/contracts`), mapped in `lib/student-adapters.ts`.
 */
export interface Hold {
  id: string;
  typeLabel: string;
  placedAt: string;
  source: HoldSource;
  /** What to do to clear it, in plain words; for a registrar hold, the recorded reason too. */
  howToClear: string;
  /** A page of the web app that helps clear it, such as an invoice. */
  href: string | null;
  blocks: HoldBlocks;
}

/** An invoice's payment state, computed by the server from allocations and credit notes. */
export type InvoiceState = 'unpaid' | 'part-paid' | 'paid' | 'overdue' | 'credited';

/** One line of an issued invoice, with its price and tax snapshot (FINF-01). */
export interface InvoiceLine {
  description: string;
  amountMinor: string;
  /** The line's tax, where the answer carries it (the student fee reads do not). */
  taxMinor?: string;
}

/**
 * One of the student's issued invoices. Drafts never reach the student.
 * The view of the API's answer (`@ivu/contracts`), mapped in `lib/student-adapters.ts`.
 */
export interface StudentInvoice {
  id: string;
  invoiceNumber: string;
  description: string;
  currency: string;
  issuedOn: string;
  dueOn: string;
  lines: InvoiceLine[];
  totalMinor: string;
  /** Credit notes against the invoice, where the answer carries them. */
  creditedMinor?: string;
  paidMinor: string;
  balanceMinor: string;
  state: InvoiceState;
  /** True when the server would open a checkout for it now. */
  payable: boolean;
  /** When something is left to pay but `payable` is false: why, and what to do, in plain words. */
  notPayableReason: string | null;
}

/**
 * What the student must see before paying: the amount and the award disclosure recorded on the
 * invoice when it was issued (HEF-03 "publish awarding body and recognition limitations before
 * payment"; Decisions 16). Paying an issued invoice never depends on a current authorization: that
 * gate is for new enrolments and new invoices (owner decision 2026-12-21).
 * The view of the API's answer (`@ivu/contracts`), mapped in `lib/student-adapters.ts`.
 */
export interface CheckoutDisclosure {
  invoiceId: string;
  amountMinor: string;
  currency: string;
  /** The programme's name, where the answer carries it. */
  programName?: string;
  /**
   * Null when neither text recorded on the invoice nor a current authorization of the student's
   * programme exists: there is nothing to confirm, so the student cannot pay here.
   */
  award: AwardDisclosure | null;
}

/**
 * A new hosted checkout session. The URL is the provider's page; card details never reach IVU
 * (CMS-FIN-02).
 * TODO(M1-44): switch to contract when task 31 lands.
 */
export interface CheckoutStart {
  sessionId: string;
  checkoutUrl: string;
}

/**
 * Where a checkout stands. `posted` means the signed webhook arrived and the ledger has the payment;
 * the return from the provider's page alone is only `processing`.
 */
export type CheckoutStatus = 'open' | 'processing' | 'posted' | 'failed' | 'expired';

/**
 * A checkout session as the student sees it after returning to the portal.
 * TODO(M1-44): switch to contract when task 31 lands.
 */
export interface CheckoutSession {
  sessionId: string;
  status: CheckoutStatus;
  invoiceId: string;
  invoiceNumber: string;
  amountMinor: string;
  currency: string;
  /** Set once posted. */
  receiptNumber: string | null;
  postedAt: string | null;
  /** What is still owed on the invoice once posted. */
  balanceMinor: string | null;
}

/** Where one instalment of a payment plan stands, worked out by the server. */
export type InstalmentState = 'paid' | 'due' | 'overdue' | 'later';

/** One instalment of a payment plan. */
export interface Instalment {
  dueOn: string;
  amountMinor: string;
  state: InstalmentState;
}

/** A scholarship, waiver or discount on the plan (`finance.student_awards`). */
export interface PlanAward {
  title: string;
  /** Its conditions, in plain words. */
  note: string;
}

/**
 * The student's current payment plan (`finance.installment_plans`; CMS-FIN-01).
 * The view of the API's answer (`@ivu/contracts`), mapped in `lib/student-adapters.ts`.
 */
export interface PaymentPlan {
  title: string;
  currency: string;
  instalments: Instalment[];
  /** For example "Term total after scholarship". */
  totalLabel: string;
  totalMinor: string;
  awards: PlanAward[];
}

/** Where a payment or refund stands. */
export type PaymentState = 'paid' | 'pending' | 'refunded';

/**
 * One payment or refund in the student's history (`finance.payments`, `finance.refunds`). A
 * refund has a negative amount.
 * The view of the API's answer (`@ivu/contracts`), mapped in `lib/student-adapters.ts`.
 */
export interface PaymentRecord {
  id: string;
  receivedOn: string;
  description: string;
  amountMinor: string;
  currency: string;
  state: PaymentState;
}
