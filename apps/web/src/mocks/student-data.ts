/*
 * Invented student self-service data for the preview (Milestone 1 task 44). Every name, number and
 * text is clearly fake. Shapes follow src/lib/contracts/student.ts.
 */
import type {
  AwardDisclosure,
  CourseEnrolmentStatus,
  CourseKind,
  EnrolmentSession,
  PaymentRecord,
  PlanAward,
  Hold,
  InvoiceLine,
  ProgramEnrollment,
  StudentRecord,
} from '@/lib/contracts/student';

/** A course enrollment as the preview server keeps it; the actions are worked out per request. */
export interface StoredEnrolment {
  id: string;
  sessionId: string;
  offeringId: string;
  status: CourseEnrolmentStatus;
  section: string;
  /** The idempotency key of the add that made it. */
  key?: string;
}

/** A course offering as the preview server keeps it. */
export interface StoredOffering {
  id: string;
  sessionId: string;
  courseCode: string;
  courseTitle: string;
  credits: number;
  schedule: string;
  capacity: number;
  taken: number;
  prerequisites: string[];
  kind: CourseKind;
  delivery: string;
  liveClassesPerWeek: number;
  adviserNote: string | null;
}

/** A payment plan as the preview server keeps it: each instalment points at its invoice once issued. */
export interface StoredPlan {
  title: string;
  totalLabel: string;
  currency: string;
  instalments: { invoiceId: string | null; dueOn: string; amountMinor: string }[];
  awards: PlanAward[];
}

/** An issued invoice as the preview server keeps it: what was paid comes from allocations. */
export interface StoredInvoice {
  id: string;
  invoiceNumber: string;
  description: string;
  currency: string;
  issuedOn: string;
  dueOn: string;
  lines: InvoiceLine[];
  /** Sum of payment allocations so far, in minor units. */
  allocatedMinor: string;
  programEnrollmentId: string;
  /** The program name and award text recorded on the invoice when it was issued (Decisions 16). */
  programName: string;
  award: AwardDisclosure;
}

/** A checkout session as the preview server keeps it. */
export interface StoredCheckout {
  sessionId: string;
  invoiceId: string;
  amountMinor: string;
  status: 'open' | 'processing' | 'posted' | 'failed' | 'expired';
  key: string;
  receiptNumber: string | null;
  postedAt: string | null;
  /** The award text version the student confirmed before paying (HEF-03 evidence). */
  disclosureId: string;
}

/** Everything the preview server knows about one student. */
export interface StudentState {
  record: StudentRecord;
  programs: ProgramEnrollment[];
  /** Course codes already passed, for prerequisites. */
  passed: string[];
  enrolments: StoredEnrolment[];
  holds: Hold[];
  invoices: StoredInvoice[];
  checkouts: StoredCheckout[];
  /**
   * Answers already given, by idempotency key, with the request they answered, so a retried write
   * returns the same answer and a different request under the same key is refused.
   */
  replays: Map<string, { request: string; answer: unknown }>;
  programCredits: { earned: number; required: number };
  plan: StoredPlan | null;
  payments: PaymentRecord[];
}

/** Sessions with their key dates (CMS-SIS-03). One is past its drop date, so withdrawing shows. */
export const sessions: Omit<EnrolmentSession, 'addOpen'>[] = [
  {
    id: 'ses-winter',
    name: 'Winter module 2026',
    addUntil: '2026-11-20T23:59:00Z',
    dropUntil: '2026-11-27T23:59:00Z',
    withdrawUntil: '2027-01-08T23:59:00Z',
    creditsMin: 3,
    creditsMax: 9,
  },
  {
    id: 'ses-spring',
    name: 'Spring term 2027',
    addUntil: '2027-01-15T23:59:00Z',
    dropUntil: '2027-01-15T23:59:00Z',
    withdrawUntil: '2027-03-01T23:59:00Z',
    creditsMin: 6,
    creditsMax: 15,
  },
];

const offering = (
  o: Omit<StoredOffering, 'adviserNote' | 'liveClassesPerWeek'> &
    Partial<Pick<StoredOffering, 'adviserNote' | 'liveClassesPerWeek'>>,
): StoredOffering => ({ adviserNote: null, liveClassesPerWeek: 1, ...o });

/** Courses open in the sessions above. */
export const offerings: StoredOffering[] = [
  offering({
    id: 'off-ma110',
    sessionId: 'ses-winter',
    courseCode: 'MA110',
    courseTitle: 'Discrete Mathematics',
    credits: 3,
    schedule: 'Wed 09:00',
    capacity: 40,
    taken: 31,
    prerequisites: [],
    kind: 'required',
    delivery: 'AI professor',
  }),
  offering({
    id: 'off-cs210',
    sessionId: 'ses-spring',
    courseCode: 'CS210',
    courseTitle: 'Databases',
    credits: 3,
    schedule: 'Mon 10:00',
    capacity: 40,
    taken: 22,
    prerequisites: ['CS101'],
    kind: 'required',
    delivery: 'AI professor',
    liveClassesPerWeek: 2,
  }),
  offering({
    id: 'off-cs201',
    sessionId: 'ses-spring',
    courseCode: 'CS201',
    courseTitle: 'Data Structures',
    credits: 3,
    schedule: 'Fri 10:00',
    capacity: 40,
    taken: 35,
    prerequisites: ['CS101'],
    kind: 'required',
    delivery: 'AI professor and labs',
    liveClassesPerWeek: 2,
  }),
  offering({
    id: 'off-ml240',
    sessionId: 'ses-spring',
    courseCode: 'ML240',
    courseTitle: 'Introduction to Machine Learning',
    credits: 3,
    schedule: 'Wed 14:00',
    capacity: 30,
    taken: 12,
    prerequisites: [],
    kind: 'elective',
    delivery: 'AI professor',
    adviserNote: 'Good fit: it builds on the mathematics you have passed.',
  }),
  offering({
    id: 'off-cs301',
    sessionId: 'ses-spring',
    courseCode: 'CS301',
    courseTitle: 'Algorithms',
    credits: 4,
    schedule: 'Tue 14:00',
    capacity: 30,
    taken: 12,
    prerequisites: ['CS201'],
    kind: 'elective',
    delivery: 'AI professor',
  }),
  offering({
    id: 'off-cs220',
    sessionId: 'ses-spring',
    courseCode: 'CS220',
    courseTitle: 'Web Development',
    credits: 3,
    schedule: 'Thu 10:00',
    capacity: 25,
    taken: 25,
    prerequisites: [],
    kind: 'elective',
    delivery: 'group project',
  }),
];

/** Sample award text. Real text comes word for word from the signed program authorization. */
const sampleAward: AwardDisclosure = {
  disclosureId: 'disc-ex-0001-v1',
  awardingBody: 'Imperial Virtual University (example awarding body)',
  qualificationLevel: 'Bachelor degree (example level)',
  recognitionNotes:
    'Example recognition note for the preview: this programme is authorised for online study in ' +
    'the example country under authorization EX-0001. Employers and other universities decide ' +
    'for themselves whether to recognise it.',
};

/** Award text recorded on an invoice issued while an earlier authorization was current. */
const recordedBbaAward: AwardDisclosure = {
  disclosureId: 'disc-ex-0002-v1',
  awardingBody: 'Imperial Virtual University (example awarding body)',
  qualificationLevel: 'Bachelor degree (example level)',
  recognitionNotes:
    'Example recognition note recorded at issue for the preview: this programme was authorised ' +
    'for online study in the example country under authorization EX-0002.',
};

const aStudent = (): StudentState => ({
  record: {
    studentNumber: 'IVU-26-000123',
    displayName: 'Example Student',
    email: 'student@example.com',
    emergencyContact: {
      name: 'Example Contact',
      relationship: 'Parent',
      phone: '+10000000000',
    },
    rowVersion: 1,
  },
  programs: [
    {
      id: 'pe-1',
      programCode: 'BSC-CS',
      programName: 'BSc Computer Science',
      curriculumVersion: '2026 version 1',
      cohort: 'Fall 2026',
      status: 'active',
      startedOn: '2026-09-01',
      completedOn: null,
      enrolledVia: 'IVU Headquarters',
      award: sampleAward,
    },
  ],
  passed: ['CS101'],
  enrolments: [
    {
      id: 'ce-ma110',
      sessionId: 'ses-winter',
      offeringId: 'off-ma110',
      status: 'enrolled',
      section: 'A',
    },
    {
      id: 'ce-cs210',
      sessionId: 'ses-spring',
      offeringId: 'off-cs210',
      status: 'enrolled',
      section: 'B',
    },
  ],
  holds: [
    {
      id: 'hold-1',
      typeLabel: 'Identity document to check',
      placedAt: '2026-12-01T09:00:00Z',
      howToClear:
        'Our admissions team is checking your identity document before your next exam. You do not need to do anything now.',
      href: null,
      source: 'admissions',
      blocks: { registration: false, examEntry: true, award: false, officialTranscript: false },
    },
  ],
  invoices: [
    {
      id: 'inv-102',
      invoiceNumber: 'INV-2026-000102',
      description: 'Tuition, spring term, instalment 2 of 4',
      currency: 'PKR',
      issuedOn: '2026-12-01',
      dueOn: '2026-12-28',
      lines: [{ description: 'Tuition, instalment 2 of 4', amountMinor: '8500000', taxMinor: '0' }],
      allocatedMinor: '0',
      programEnrollmentId: 'pe-1',
      programName: 'BSc Computer Science',
      award: sampleAward,
    },
    {
      id: 'inv-088',
      invoiceNumber: 'INV-2026-000088',
      description: 'Library and lab fee',
      currency: 'PKR',
      issuedOn: '2026-11-10',
      dueOn: '2027-01-10',
      lines: [{ description: 'Library and lab fee', amountMinor: '1000000', taxMinor: '150000' }],
      allocatedMinor: '500000',
      programEnrollmentId: 'pe-1',
      programName: 'BSc Computer Science',
      award: sampleAward,
    },
    {
      id: 'inv-041',
      invoiceNumber: 'INV-2026-000041',
      description: 'Tuition, fall term, instalment 1 of 4',
      currency: 'PKR',
      issuedOn: '2026-08-15',
      dueOn: '2026-09-01',
      lines: [{ description: 'Tuition, instalment 1 of 4', amountMinor: '8500000', taxMinor: '0' }],
      allocatedMinor: '8500000',
      programEnrollmentId: 'pe-1',
      programName: 'BSc Computer Science',
      award: sampleAward,
    },
  ],
  replays: new Map(),
  programCredits: { earned: 64, required: 132 },
  plan: {
    title: 'Spring term 2027 payment plan',
    totalLabel: 'Term total after scholarship',
    currency: 'PKR',
    instalments: [
      { invoiceId: 'inv-041', dueOn: '2026-09-01', amountMinor: '8500000' },
      { invoiceId: 'inv-102', dueOn: '2026-12-28', amountMinor: '8500000' },
      { invoiceId: null, dueOn: '2027-02-15', amountMinor: '8500000' },
      { invoiceId: null, dueOn: '2027-04-15', amountMinor: '8500000' },
    ],
    awards: [
      {
        title: 'Example merit scholarship applied: 25% off tuition',
        note: 'Keep a grade average of 3.30 or higher to keep it next term.',
      },
    ],
  },
  payments: [
    {
      id: 'pay-1',
      receivedOn: '2026-11-20',
      description: 'Library and lab fee, part payment · Mobile wallet',
      amountMinor: '500000',
      currency: 'PKR',
      state: 'paid',
    },
    {
      id: 'pay-2',
      receivedOn: '2026-08-30',
      description: 'Tuition, fall term, instalment 1 of 4 · Card',
      amountMinor: '8500000',
      currency: 'PKR',
      state: 'paid',
    },
    {
      id: 'ref-1',
      receivedOn: '2026-06-02',
      description: 'Exam re-sit fee refund',
      amountMinor: '-500000',
      currency: 'PKR',
      state: 'refunded',
    },
  ],
  checkouts: [
    {
      sessionId: 'cs_failed1',
      invoiceId: 'inv-102',
      amountMinor: '8500000',
      status: 'failed',
      key: 'seed-failed',
      receiptNumber: null,
      postedAt: null,
      disclosureId: 'disc-ex-0001-v1',
    },
  ],
});

/**
 * A second student, with an overdue invoice, a hold that stops new course choices, and a program
 * whose authorization is not current, so payment is paused.
 */
const anotherStudent = (): StudentState => ({
  record: {
    studentNumber: 'IVU-26-000456',
    displayName: 'Sample Learner',
    email: 'learner@example.com',
    emergencyContact: null,
    rowVersion: 1,
  },
  programs: [
    {
      id: 'pe-2',
      programCode: 'BBA',
      programName: 'BBA Business Administration',
      curriculumVersion: '2025 version 2',
      cohort: 'Spring 2026',
      status: 'active',
      startedOn: '2026-02-01',
      completedOn: null,
      enrolledVia: 'IVU Example Franchise',
      award: null,
    },
  ],
  passed: [],
  enrolments: [
    {
      id: 'ce-b1',
      sessionId: 'ses-spring',
      offeringId: 'off-cs220',
      status: 'completed',
      section: 'A',
    },
  ],
  holds: [
    {
      id: 'hold-2',
      typeLabel: 'Overdue fees',
      placedAt: '2026-11-15T09:00:00Z',
      howToClear: 'Pay invoice INV-2026-000200 or agree a payment plan with the finance team.',
      href: '/app/fees/inv-200',
      source: 'finance',
      blocks: { registration: true, examEntry: false, award: false, officialTranscript: false },
    },
  ],
  invoices: [
    {
      id: 'inv-200',
      invoiceNumber: 'INV-2026-000200',
      description: 'Tuition, fall term',
      currency: 'PKR',
      issuedOn: '2026-09-01',
      dueOn: '2026-10-01',
      lines: [{ description: 'Tuition, fall term', amountMinor: '6000000', taxMinor: '0' }],
      allocatedMinor: '0',
      programEnrollmentId: 'pe-2',
      programName: 'BBA Business Administration',
      award: recordedBbaAward,
    },
  ],
  checkouts: [],
  replays: new Map(),
  programCredits: { earned: 30, required: 120 },
  plan: null,
  payments: [],
});

/** A fresh copy of every preview student, keyed by person id. */
export const freshStudents = (): Record<string, StudentState> => ({
  'p-student': aStudent(),
  'p-student-b': anotherStudent(),
});
