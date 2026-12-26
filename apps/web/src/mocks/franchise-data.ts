/**
 * Preview data of the franchise portal: leads, applications, staff memberships and the dashboard,
 * for two invented franchises so the tenant wall can be tested. Every name, email and id is fake.
 * Never part of a production build.
 */
import type { Membership as StaffMembership } from '@ivu/contracts';
import type {
  ApplicationDetail,
  FranchiseDashboard,
  FranchiseSampleData,
  StaffMember,
  Lead,
} from '@/features/franchise/model';

/** The franchise of the preview account and of most tests. */
export const TENANT_A = 't-franchise';
/** A second franchise. Its records must never reach the first one. */
export const TENANT_B = 't-franchise-b';

/** A stored lead: what the API returns, plus fields only the server sees. */
export interface StoredLead extends Omit<Lead, 'allowedActions'> {
  tenantId: string;
  /** Stands for a blind-index match with another tenant's lead. Never returned. */
  matchesElsewhere: boolean;
  /** Duplicate checks run today, for the limit of 3 per lead per day (data model 2.6). */
  checksToday: number;
  key?: string;
}

/** A stored application: what the API returns, plus the handling tenant. */
export interface StoredApplication extends Omit<ApplicationDetail, 'allowedActions'> {
  tenantId: string;
}

const CE_A_BSC = '00000000-0000-4000-8000-000000000ce1';
const CE_A_MBA = '00000000-0000-4000-8000-000000000ce2';
const CE_B_MBA = '00000000-0000-4000-8000-000000000ce9';
const COUNSELLOR_ID = '00000000-0000-4000-8000-0000000000c1';

const lead = (
  id: string,
  tenantId: string,
  displayName: string,
  over: Partial<StoredLead> = {},
): StoredLead => ({
  id,
  tenantId,
  displayName,
  catalogEntryId: CE_A_BSC,
  campaignSource: 'website',
  assignedMembershipId: COUNSELLOR_ID,
  status: 'new',
  consent: 'given',
  duplicateCheck: 'not_checked',
  disputeId: null,
  phoneMasked: '+10 00 ••• 0001',
  firstContactAt: null,
  firstContactMethod: null,
  createdAt: '2026-12-16T09:00:00Z',
  updatedAt: '2026-12-16T09:00:00Z',
  matchesElsewhere: false,
  checksToday: 0,
  ...over,
});

/** Invented leads. */
export const leads: StoredLead[] = [
  lead('ld1', TENANT_A, 'Example Lead A', { assignedMembershipId: null }),
  lead('ld2', TENANT_A, 'Example Lead B', {
    catalogEntryId: CE_A_MBA,
    campaignSource: 'open_day',
    status: 'contacted',
    duplicateCheck: 'none',
    firstContactAt: '2026-12-15T13:30:00Z',
    firstContactMethod: 'phone',
    updatedAt: '2026-12-15T13:30:00Z',
  }),
  lead('ld3', TENANT_A, 'Example Lead C', {
    campaignSource: 'referral',
    status: 'qualified',
    firstContactAt: '2026-12-13T10:00:00Z',
    firstContactMethod: 'email',
    matchesElsewhere: true,
    updatedAt: '2026-12-14T10:00:00Z',
  }),
  lead('ld4', TENANT_A, 'Example Lead D', {
    catalogEntryId: CE_A_MBA,
    status: 'converted',
    duplicateCheck: 'none',
    firstContactAt: '2026-12-11T09:00:00Z',
    firstContactMethod: 'phone',
    updatedAt: '2026-12-12T08:15:00Z',
  }),
  lead('ld5', TENANT_A, 'Example Lead E', {
    campaignSource: 'social_media',
    status: 'qualified',
    duplicateCheck: 'duplicate',
    disputeId: 'dsp-0',
    firstContactAt: '2026-12-09T11:45:00Z',
    firstContactMethod: 'in_person',
    updatedAt: '2026-12-10T11:45:00Z',
  }),
  lead('ld9', TENANT_B, 'Example Lead Other', {
    catalogEntryId: CE_B_MBA,
    campaignSource: 'website',
  }),
];

/** Emails that stand for a lead another franchise already holds (blind-index match). */
export const EMAILS_HELD_ELSEWHERE = ['lead.elsewhere@example.com'];

const rule = (
  id: string,
  outcome: 'eligible' | 'not_eligible',
  reason: string,
  at = '2026-12-10T09:00:00Z',
) => ({
  id,
  ruleVersion: 'Entry rules v3',
  outcome,
  decidedByKind: 'rule' as const,
  decidedBy: 'Eligibility rule',
  reason,
  at,
});

const checked = (method: 'file' | 'video_call' | 'post' = 'file') => ({
  method,
  result: 'matches' as const,
  by: 'Counsellor',
  at: '2026-12-11T10:00:00Z',
});

const base = {
  intake: 'January 2027',
  equivalence: 'not_needed' as const,
  offer: null,
  documentsVerified: 0,
  documentsTotal: 0,
};

/** Invented applications. Counts of documents are filled in by the server. */
export const applications: StoredApplication[] = [
  {
    ...base,
    id: 'app-1001',
    tenantId: TENANT_A,
    applicationNumber: 'APP-1001',
    applicantName: 'Example Applicant A',
    programme: 'BSc Computer Science',
    submittedAt: '2026-12-09T08:00:00Z',
    status: 'under_review',
    eligibility: 'eligible',
    documents: [
      {
        id: 'd1',
        kind: 'transcript',
        fileName: 'transcript-example.pdf',
        foreign: false,
        verification: checked(),
      },
      { id: 'd2', kind: 'id', fileName: 'id-example.pdf', foreign: false, verification: null },
    ],
    eligibilityHistory: [rule('e1', 'eligible', 'Meets the entry requirements of the programme.')],
  },
  {
    ...base,
    id: 'app-1002',
    tenantId: TENANT_A,
    applicationNumber: 'APP-1002',
    applicantName: 'Example Applicant B',
    programme: 'MBA',
    submittedAt: '2026-12-08T12:00:00Z',
    status: 'under_review',
    eligibility: 'eligible',
    documents: [
      {
        id: 'd3',
        kind: 'transcript',
        fileName: 'degree-example.pdf',
        foreign: false,
        verification: checked(),
      },
      {
        id: 'd4',
        kind: 'id',
        fileName: 'passport-example.pdf',
        foreign: false,
        verification: checked('video_call'),
      },
    ],
    eligibilityHistory: [rule('e2', 'eligible', 'Meets the entry requirements of the programme.')],
  },
  {
    ...base,
    id: 'app-1003',
    tenantId: TENANT_A,
    applicationNumber: 'APP-1003',
    applicantName: 'Example Applicant C',
    programme: 'BSc Computer Science',
    submittedAt: '2026-12-07T15:30:00Z',
    status: 'under_review',
    eligibility: 'not_eligible',
    documents: [
      {
        id: 'd5',
        kind: 'transcript',
        fileName: 'school-results-example.pdf',
        foreign: false,
        verification: checked(),
      },
    ],
    eligibilityHistory: [
      rule('e3', 'not_eligible', 'The mathematics grade is below the entry requirement.'),
    ],
  },
  {
    ...base,
    id: 'app-1004',
    tenantId: TENANT_A,
    applicationNumber: 'APP-1004',
    applicantName: 'Example Applicant D',
    programme: 'MBA',
    submittedAt: '2026-12-02T09:15:00Z',
    status: 'offer_made',
    eligibility: 'eligible',
    documents: [
      {
        id: 'd6',
        kind: 'transcript',
        fileName: 'degree-example.pdf',
        foreign: false,
        verification: checked(),
      },
      {
        id: 'd7',
        kind: 'id',
        fileName: 'id-example.pdf',
        foreign: false,
        verification: checked('post'),
      },
    ],
    eligibilityHistory: [rule('e4', 'eligible', 'Meets the entry requirements of the programme.')],
    offer: {
      id: 'of-1',
      kind: 'conditional',
      status: 'issued',
      expiresAt: '2027-01-10T23:59:00Z',
      issuedBy: 'Counsellor',
      conditions: [
        { code: 'english_test', description: 'Send an English test result', status: 'pending' },
      ],
    },
  },
  {
    ...base,
    id: 'app-1005',
    tenantId: TENANT_A,
    applicationNumber: 'APP-1005',
    applicantName: 'Example Applicant E',
    programme: 'BSc Computer Science',
    submittedAt: '2026-12-05T10:45:00Z',
    status: 'under_review',
    eligibility: 'eligible',
    equivalence: 'pending',
    documents: [
      {
        id: 'd8',
        kind: 'transcript',
        fileName: 'foreign-diploma-example.pdf',
        foreign: true,
        verification: checked(),
      },
    ],
    eligibilityHistory: [rule('e5', 'eligible', 'Meets the entry requirements of the programme.')],
  },
  {
    ...base,
    id: 'app-2001',
    tenantId: TENANT_B,
    applicationNumber: 'APP-2001',
    applicantName: 'Example Applicant Other',
    programme: 'MBA',
    submittedAt: '2026-12-06T10:00:00Z',
    status: 'under_review',
    eligibility: 'eligible',
    documents: [],
    eligibilityHistory: [rule('e9', 'eligible', 'Meets the entry requirements of the programme.')],
  },
];

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

/** A membership with the fields of the task 3 contract. No names or emails: they stay encrypted. */
const member = (
  n: number,
  tenantId: string,
  personId: string,
  over: Partial<StaffMembership>,
  displayName: string | null = 'Example Owner',
): StaffMember => ({
  displayName,
  id: uuid(n),
  tenantId,
  personId,
  kind: 'staff',
  title: null,
  origin: 'invitation',
  status: 'active',
  validFrom: '2026-11-01T00:00:00Z',
  validTo: null,
  endedReason: null,
  ...over,
});

/** Invented staff memberships. */
export const memberships: StaffMember[] = [
  member(101, TENANT_A, 'p-franchise', { kind: 'owner', title: 'Franchise owner', origin: 'seed' }),
  member(102, TENANT_A, uuid(902), { title: 'Counsellor' }, 'Example Counsellor'),
  member(
    103,
    TENANT_A,
    uuid(903),
    {
      title: 'Counsellor',
      origin: 'new_person',
      validTo: '2027-06-30T23:59:59Z',
    },
    'Example Adviser',
  ),
  member(
    104,
    TENANT_A,
    uuid(904),
    {
      kind: 'contractor',
      title: 'Marketing assistant',
      status: 'ended',
      validTo: '2026-12-01T00:00:00Z',
      endedReason: 'contract_ended',
    },
    'Example Assistant',
  ),
  member(
    105,
    TENANT_A,
    uuid(905),
    { title: 'Support staff', status: 'suspended' },
    'Example Support',
  ),
  member(109, TENANT_B, uuid(909), { title: 'Counsellor' }, 'Example Other Counsellor'),
];

/** One invented dashboard in the contract's shape (`GET /v1/franchises/{id}/dashboard`). */
function dashboardOf(
  tenantId: string,
  name: string,
  f: {
    territory: { name: string; exclusivity: 'exclusive' | 'non_exclusive' };
    expiresOn: string;
    figures: [number, number, number];
    funnel: [number, number, number, number];
    currency: string;
    invoicedMinor: string;
    collectedMinor: string;
  },
): FranchiseDashboard {
  return {
    tenantId,
    name,
    status: 'active',
    timezone: 'UTC',
    asOf: '2026-12-20T09:00:00Z',
    month: '2026-12',
    contract: {
      status: 'active',
      effectiveFrom: '2025-07-01',
      expiresOn: f.expiresOn,
      renewalNoticeOn: null,
    },
    territories: [{ countryCode: 'XA', areaCode: 'XA-1', ...f.territory }],
    upNext: [],
    figures: {
      activeLearners: f.figures[0],
      activeLearnersChange: f.figures[1],
      newEnrolments: f.figures[2],
      openTickets: 0,
      ticketsPastTimeLimit: 0,
    },
    funnel: {
      enquiries: f.funnel[0],
      applied: f.funnel[1],
      offers: f.funnel[2],
      enrolled: f.funnel[3],
    },
    statement: {
      month: '2026-12',
      book: 'franchise',
      totals: [
        {
          currency: f.currency,
          invoicedMinor: f.invoicedMinor,
          creditedMinor: '0',
          collectedMinor: f.collectedMinor,
          refundedMinor: '0',
        },
      ],
    },
    thisWeek: [],
  };
}

/** Invented dashboard figures per franchise. */
export const dashboards: Record<string, FranchiseDashboard> = {
  [TENANT_A]: dashboardOf(TENANT_A, 'Example Learning Centre North', {
    territory: { name: 'Example Territory North', exclusivity: 'non_exclusive' },
    expiresOn: '2028-06-30',
    figures: [42, 3, 4],
    funnel: [5, 5, 1, 0],
    currency: 'AED',
    invoicedMinor: '18500000',
    collectedMinor: '15420000',
  }),
  [TENANT_B]: dashboardOf(TENANT_B, 'Example Learning Centre South', {
    territory: { name: 'Example Territory South', exclusivity: 'exclusive' },
    expiresOn: '2028-02-28',
    figures: [7, 0, 1],
    funnel: [1, 1, 0, 0],
    currency: 'PKR',
    invoicedMinor: '850000000',
    collectedMinor: '600000000',
  }),
};

/** Invented content of the later-phase parts. Fake names and figures only. */
export const sampleData: FranchiseSampleData = {
  dashboard: {
    openTickets: 3,
    ticketsLate: 1,
    satisfaction: '4.5 / 5',
    responses: 37,
    statementMonth: 'November',
    currency: 'AED',
    refundsMinor: '-120000',
    eligibleMinor: '15300000',
    royaltyLabel: 'IVU royalty (10%)',
    royaltyMinor: '-1530000',
    shareMinor: '13770000',
    royaltyDueAt: '2027-01-05T00:00:00Z',
    week: [
      { day: 'Mon', date: '15', title: 'Open day for applicants', note: 'Hall A · 20 booked' },
      { day: 'Wed', date: '17', title: 'Invigilator training', note: 'Required by IVU · 2 staff' },
      {
        day: 'Thu',
        date: '18',
        title: 'Midterm exam session',
        note: 'Approved by IVU · 12 students',
      },
    ],
  },
  compliance: {
    audit: {
      title: 'Quarterly quality audit',
      due: '2026-12-20T00:00:00Z',
      done: 3,
      total: 5,
      items: [
        { title: 'Student satisfaction survey results', note: 'Uploaded 2 Dec', done: true },
        { title: 'Complaints log and responses', note: 'Uploaded 2 Dec', done: true },
        { title: 'Accessibility of rooms and equipment', note: 'Uploaded 5 Dec', done: true },
        { title: 'Fire safety certificate', note: 'Your current one expires 31 Dec', done: false },
        {
          title: 'Exam hall checklist for 18 Dec session',
          note: 'Photos of the hall and seating plan',
          done: false,
        },
      ],
    },
    training: [
      {
        name: 'Example Manager',
        role: 'Centre manager · access until 30 Jun 2027',
        status: 'Trained',
        tone: 'success',
      },
      {
        name: 'Example Invigilator',
        role: 'Exam invigilator',
        status: 'Training on 17 Dec',
        tone: 'warning',
      },
      { name: 'Example Adviser', role: 'Student adviser', status: 'Trained', tone: 'success' },
    ],
    agreement: [
      { label: 'Type', value: 'Online-only centre' },
      { label: 'Territory', value: 'Example Territory North, not exclusive' },
      { label: 'Term', value: 'Jul 2025 to Jun 2028' },
      { label: 'Royalty', value: '10% of eligible tuition' },
      { label: 'Programmes allowed', value: '2 programmes' },
      { label: 'Renewal review', value: 'Starts Dec 2027' },
    ],
  },
  centre: {
    summary: 'Example Centre · 4 spaces · capacity 60',
    rooms: [
      {
        room: 'Exam hall',
        seats: '40',
        equipment: '40 desks, 2 cameras, clock',
        access: 'Step-free, hearing loop',
        today: 'Free until 14:00',
        tone: 'success',
      },
      {
        room: 'Study room 1',
        seats: '12',
        equipment: 'Screen, whiteboard',
        access: 'Step-free',
        today: 'Booked 10:00–12:00',
        tone: 'info',
      },
      {
        room: 'Study room 2',
        seats: '6',
        equipment: 'Screen, whiteboard',
        access: 'Step-free',
        today: 'Full: 6 of 6',
        tone: 'warning',
      },
      {
        room: 'Tutor desk',
        seats: '1',
        equipment: '',
        access: 'Reception',
        today: 'Open',
        tone: 'success',
      },
    ],
    bookings: [
      { time: '10:00', who: 'Example Student + 5', room: 'Study room 1', purpose: 'Group project' },
      { time: '11:30', who: 'Example Applicant', room: 'Tutor desk', purpose: 'Course choice' },
      {
        time: '14:00',
        who: '12 students',
        room: 'Exam hall',
        purpose: 'Statistics I final (invigilated)',
      },
    ],
    hours: [
      { title: 'Monday to Saturday', text: '8:00 to 22:00' },
      {
        title: 'Holiday hours',
        text: 'Set by the centre manager, shown to students automatically',
      },
      { title: 'Emergency contact', text: 'Centre manager · on call during opening hours' },
    ],
  },
  staffTraining: [
    { course: 'Exam rules 2027', who: 'Example Invigilator · 40 minutes online' },
    { course: 'Safeguarding basics', who: 'Example Adviser · must finish before first shift' },
  ],
};

/** Invented published catalog entries per franchise (data model 2.6 `catalog_entries`). */
export const catalogEntries: Record<string, { id: string; title: string }[]> = {
  [TENANT_A]: [
    { id: CE_A_BSC, title: 'BSc Computer Science' },
    { id: CE_A_MBA, title: 'MBA' },
  ],
  [TENANT_B]: [{ id: CE_B_MBA, title: 'MBA' }],
};

/** The invented consent notice shown before a lead is added (data model 2.5 `notice_versions`). */
export const leadNotice = {
  noticeVersionId: '00000000-0000-4000-8000-000000000501',
  purposeCode: 'recruitment_contact',
  title: 'How we contact people who ask about a programme',
  versionNo: 1,
  locale: 'en',
};
