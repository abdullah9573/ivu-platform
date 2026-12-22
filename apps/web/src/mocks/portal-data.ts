/**
 * Preview data for the staff, franchise, HQ and student request screens. Names and addresses are
 * clearly fake (example.com). Money is in minor units with a currency code, as the backend stores it.
 */
import { moreResources } from './more-data';

/** One value in a list row. */
export type Cell = string | number | boolean | null | undefined;
/** One stored preview record. */
export interface Row extends Record<string, Cell> {
  id: string;
}
/** A listed row, with the commands the caller may run on it. */
export interface ListRow {
  id: string;
  allowedActions: string[];
  [field: string]: Cell | string[];
}

/** Invented rows of the list screens. */
export const resources: Record<string, Row[]> = {
  ...moreResources,
  // Staff
  appeals: [
    {
      id: 'ap1',
      student: 'Student 4821',
      course: 'CS201 Data Structures',
      reason: 'Mark for question 3',
      filed: '2026-12-10T09:00:00Z',
      status: 'New',
      due: '2026-12-24T17:00:00Z',
    },
    {
      id: 'ap2',
      student: 'Student 3377',
      course: 'MA110 Discrete Mathematics',
      reason: 'Missed exam, medical',
      filed: '2026-12-08T14:20:00Z',
      status: 'In review',
      due: '2026-12-22T17:00:00Z',
    },
    {
      id: 'ap3',
      student: 'Student 5102',
      course: 'CS210 Databases',
      reason: 'Late submission penalty',
      filed: '2026-12-01T11:05:00Z',
      status: 'Decided',
      due: '2026-12-15T17:00:00Z',
    },
  ],
  finance: [
    {
      id: 'rf1',
      student: 'Student 4821',
      kind: 'Refund',
      amountMinor: '4500000',
      currency: 'PKR',
      requestedBy: 'Example Finance',
      requestedById: 'p-finance',
      requestedAt: '2026-12-10T09:00:00Z',
      status: 'Waiting for approval',
    },
    {
      id: 'rf2',
      student: 'Student 2290',
      kind: 'Refund',
      amountMinor: '120000',
      currency: 'AED',
      requestedBy: 'Example Registrar',
      requestedById: 'p-staff',
      requestedAt: '2026-12-11T10:30:00Z',
      status: 'Waiting for approval',
    },
    {
      id: 'rf3',
      student: 'Student 6014',
      kind: 'Instalment plan',
      amountMinor: '8500000',
      currency: 'PKR',
      requestedBy: 'Example Finance',
      requestedById: 'p-finance',
      status: 'Approved',
    },
  ],
  support: [
    {
      id: 'tk1',
      subject: 'I cannot open my timetable',
      from: 'Student 4821',
      opened: '2026-12-16T08:30:00Z',
      status: 'Open',
      owner: 'Unassigned',
    },
    {
      id: 'tk2',
      subject: 'Receipt for November fee',
      from: 'Student 3377',
      opened: '2026-12-15T10:10:00Z',
      status: 'Waiting for student',
      owner: 'Example Registrar',
    },
    {
      id: 'tk3',
      subject: 'Change my contact number',
      from: 'Student 5102',
      opened: '2026-12-12T16:45:00Z',
      status: 'Resolved',
      owner: 'Example Registrar',
    },
  ],
  records: [
    {
      id: 'st1',
      student: 'Example Student A',
      programme: 'BSc Computer Science',
      year: 'Year 2',
      standing: 'Good standing',
      centre: 'IVU Dubai Centre',
    },
    {
      id: 'st2',
      student: 'Student 3377',
      programme: 'BSc Computer Science',
      year: 'Year 1',
      standing: 'Academic notice',
      centre: 'Online',
    },
    {
      id: 'st3',
      student: 'Student 5102',
      programme: 'MBA',
      year: 'Year 1',
      standing: 'Good standing',
      centre: 'IVU Lahore Centre',
    },
  ],
  // Franchise
  centres: [
    {
      id: 'ct1',
      name: 'IVU Dubai Centre',
      city: 'Dubai',
      rooms: 6,
      capacity: 120,
      status: 'Approved',
    },
    {
      id: 'ct2',
      name: 'IVU Sharjah Annex',
      city: 'Sharjah',
      rooms: 2,
      capacity: 40,
      status: 'Inspection due',
    },
  ],
  settlements: [
    {
      id: 'sl1',
      period: 'November 2026',
      collectedMinor: '245000000',
      royaltyMinor: '36750000',
      currency: 'AED',
      status: 'Waiting for approval',
    },
    {
      id: 'sl2',
      period: 'October 2026',
      collectedMinor: '231000000',
      royaltyMinor: '34650000',
      currency: 'AED',
      status: 'Paid',
    },
    {
      id: 'sl3',
      period: 'September 2026',
      collectedMinor: '198000000',
      royaltyMinor: '29700000',
      currency: 'AED',
      status: 'Paid',
    },
  ],
  quality: [
    {
      id: 'au4',
      finding: 'Library hours not published',
      centre: 'IVU Dubai Centre',
      raised: '2026-11-20T09:00:00Z',
      due: '2026-12-18T17:00:00Z',
      status: 'Fix sent',
    },
    {
      id: 'au1',
      finding: 'Exam room signage missing',
      centre: 'IVU Sharjah Annex',
      raised: '2026-12-01T09:00:00Z',
      due: '2026-12-20T17:00:00Z',
      status: 'Open',
    },
    {
      id: 'au2',
      finding: 'Staff safeguarding training',
      centre: 'IVU Dubai Centre',
      raised: '2026-11-10T09:00:00Z',
      due: '2026-12-10T17:00:00Z',
      status: 'Overdue',
    },
    {
      id: 'au3',
      finding: 'Fire exit check',
      centre: 'IVU Dubai Centre',
      raised: '2026-10-05T09:00:00Z',
      due: '2026-11-05T17:00:00Z',
      status: 'Closed',
    },
  ],
  // HQ
  applications: [
    {
      id: 'fa2',
      applicant: 'Example Learning Group',
      location: 'Kuala Lumpur, Malaysia',
      country: 'Malaysia',
      model: 'Hybrid centre',
      checks: '3 of 5',
      status: 'Checks in progress',
    },
    {
      id: 'fa3',
      applicant: 'Example Academy',
      location: 'Cairo, Egypt',
      country: 'Egypt',
      model: 'Exam centre',
      checks: '1 of 5',
      status: 'Due diligence',
    },
    {
      id: 'fa1',
      applicant: 'Example Education Ltd',
      location: 'Nairobi, Kenya',
      country: 'Kenya',
      model: 'Master franchise',
      checks: '5 of 5',
      status: 'Ready for decision',
    },
  ],
  contracts: [
    {
      id: 'ctr1',
      franchise: 'IVU Dubai Franchise',
      signed: '2025-03-01',
      renews: '2028-03-01',
      royaltyBp: 1500,
      status: 'Active',
    },
    {
      id: 'ctr2',
      franchise: 'IVU Lahore Franchise',
      signed: '2025-09-15',
      renews: '2026-12-31',
      royaltyBp: 1400,
      status: 'Renewal due',
    },
  ],
  authorizations: [
    {
      id: 'au-1',
      country: 'United Arab Emirates',
      programmes: 'All approved programmes',
      status: 'Approved',
      note: 'Recognition confirmed',
    },
    {
      id: 'au-2',
      country: 'Pakistan',
      programmes: 'BSc Computer Science, MBA',
      status: 'Approved',
      note: 'Recognition confirmed',
    },
    {
      id: 'au-3',
      country: 'Kenya',
      programmes: 'None yet',
      status: 'Under legal review',
      note: 'Waiting for local advice',
    },
  ],
  // Franchise: students moving between franchises. Records are never copied, only access moves.
  transfers: [
    {
      id: 'tr1',
      student: 'Student 4821',
      from: 'IVU Lahore Centre',
      to: 'IVU Dubai Centre',
      toTenantId: 't-franchise',
      requested: '2026-12-12T09:00:00Z',
      requestedBy: 'Example Finance',
      requestedById: 'p-finance',
      status: 'Waiting for receiving centre',
    },
    {
      id: 'tr3',
      student: 'Student 1175',
      from: 'IVU Dubai Centre',
      to: 'IVU Lahore Centre',
      toTenantId: 't-lahore',
      requested: '2026-12-14T09:00:00Z',
      requestedBy: 'Example Registrar',
      requestedById: 'p-staff',
      status: 'Waiting for receiving centre',
    },
    {
      id: 'tr2',
      student: 'Student 2290',
      from: 'IVU Sharjah Annex',
      to: 'IVU Dubai Centre',
      requested: '2026-11-30T09:00:00Z',
      requestedBy: 'Example Registrar',
      requestedById: 'p-staff',
      status: 'Approved',
    },
  ],
  // HQ: monthly statements from each franchise
  'hq-settlements': [
    {
      id: 'hs1',
      franchise: 'IVU Dubai Franchise',
      period: 'November 2026',
      royaltyMinor: '36750000',
      currency: 'AED',
      requestedBy: 'System',
      requestedById: 'system',
      status: 'Waiting for approval',
    },
    {
      id: 'hs2',
      franchise: 'IVU Lahore Franchise',
      period: 'November 2026',
      royaltyMinor: '910000000',
      currency: 'PKR',
      requestedBy: 'System',
      requestedById: 'system',
      status: 'Waiting for approval',
    },
    {
      id: 'hs3',
      franchise: 'IVU Dubai Franchise',
      period: 'October 2026',
      royaltyMinor: '34650000',
      currency: 'AED',
      requestedBy: 'System',
      requestedById: 'system',
      status: 'Paid',
    },
  ],
  // Student requests
  'my-appeals': [
    {
      id: 'ma1',
      subject: 'Hash table lab mark',
      filed: '2026-12-10T09:00:00Z',
      status: 'In review',
    },
  ],
  'my-documents': [
    {
      id: 'doc1',
      subject: 'Enrolment letter',
      requested: '2026-11-20T09:00:00Z',
      status: 'Ready',
    },
    {
      id: 'doc2',
      subject: 'Official transcript',
      requested: '2026-12-14T09:00:00Z',
      status: 'Preparing',
    },
  ],
  'my-tickets': [
    {
      id: 'mt1',
      subject: 'Receipt for November fee',
      opened: '2026-12-15T10:10:00Z',
      status: 'Waiting for you',
    },
  ],
};

/** Preview shape of an appeal with its evidence. */
export interface AppealDetail {
  id: string;
  what: string;
  original: string;
  studentSays: string;
  evidence: string[];
  markedBy: string;
  markedByPersonId: string;
  // The appeal page of 04-teacher-portal page 04; optional so an older answer still renders.
  /** The reason the student chose from the list, such as "The marking did not follow the rubric". */
  reasonChosen?: string;
  /** The question as the student saw it. */
  question?: string;
  /** The student's answer when it is code, shown on the dark stage. */
  answerCode?: string;
  /** The result of running the answer in the code sandbox, in words. */
  sandbox?: string;
  /** The mark given and the most the question allows. */
  markGiven?: number;
  markMax?: number;
  /** Who marked it: the AI marker's version and the person who checked it. */
  markedByLine?: string;
  reasonRecorded?: string;
  rubricSays?: string;
}

/** Extra detail shown on the appeal page. A person who marked the work cannot decide the appeal. */
export const appealDetails: Record<string, AppealDetail> = {
  ap1: {
    id: 'ap1',
    what: 'Question 3, Hash table lab report',
    original: '6 of 10',
    studentSays:
      'My answer used chaining, as the lesson showed. I think the marker expected open addressing.',
    evidence: ['Submission, page 3', 'Lesson 4 slides'],
    markedBy: 'Dr. Example Marker',
    markedByPersonId: 'p-marker-1',
    reasonChosen: 'The marking did not follow the rubric',
    question: 'Q3. Explain how your hash table handles collisions. (10 marks)',
    answerCode:
      'def put(table, key, value):\n    bucket = table[hash(key) % len(table)]\n    bucket.insert(0, (key, value))',
    sandbox: 'Sandbox check: output matches the expected result (12 tests)',
    markGiven: 6,
    markMax: 10,
    markedByLine: 'AI marker v2.6 · checked by Dr. Example Marker',
    reasonRecorded: 'Correct handling. Did not use open addressing as in the model answer (-4).',
    rubricSays: 'Full marks for any collision method that works and is explained.',
  },
  ap2: {
    id: 'ap2',
    what: 'Midterm, missed for medical reasons',
    original: 'Not sat',
    studentSays: 'I was in hospital on the exam day. A letter is attached.',
    evidence: ['Medical letter'],
    markedBy: 'Dr. Example Second',
    markedByPersonId: 'p-marker-2',
  },
  ap3: {
    id: 'ap3',
    what: 'Late submission penalty',
    original: '-10%',
    studentSays: 'The portal was down for an hour before the deadline.',
    evidence: ['Support ticket'],
    markedBy: 'Dr. Example Marker',
    markedByPersonId: 'p-marker-1',
  },
};

/** One node of the territory tree (FMS-01). */
export interface TerritoryNode {
  name: string;
  kind: string;
  status: string;
  /** Rights end, go-live or student count, as one short line (07-franchise-and-hq page 14). */
  note?: string;
  /** A clash with another node's rights, said in words; blocks the approval that caused it. */
  clash?: string;
  children?: TerritoryNode[];
}

/** Invented territory tree. */
export const territories: TerritoryNode[] = [
  {
    name: 'IVU Headquarters',
    kind: 'Headquarters',
    status: 'Active',
    children: [
      {
        name: 'Middle East and Africa',
        kind: 'Regional office',
        status: 'Active',
        children: [
          {
            name: 'IVU Dubai Franchise',
            kind: 'Country master franchise · UAE',
            status: 'Active, exclusive',
            note: 'to Aug 2031',
            clash:
              'Example Learning Group (new application) asks for exclusive rights in Dubai. IVU Dubai Franchise already holds exclusive rights there until 2031. The application cannot be approved until this is resolved.',
            children: [
              {
                name: 'IVU Dubai Centre',
                kind: 'Hybrid centre',
                status: 'Active',
                note: '312 students',
              },
              {
                name: 'IVU Sharjah Annex',
                kind: 'Exam centre',
                status: 'Onboarding',
                note: 'Go-live 1 Feb',
              },
            ],
          },
          { name: 'Kenya', kind: 'Country', status: 'Under legal review' },
        ],
      },
      {
        name: 'South Asia',
        kind: 'Regional office',
        status: 'Active',
        children: [
          {
            name: 'IVU Lahore Franchise',
            kind: 'Direct franchise · Pakistan',
            status: 'Active, non-exclusive',
            note: 'to Mar 2030',
            children: [
              {
                name: 'IVU Lahore Centre',
                kind: 'Physical centre',
                status: 'Active',
                note: '1,046 students',
              },
            ],
          },
        ],
      },
    ],
  },
];

/** Invented certificates for the public check. */
export const certificates: Record<
  string,
  { status: 'valid' | 'revoked'; holder: string; award: string; issued: string }
> = {
  'IVU-7K2M-94QD': {
    status: 'valid',
    holder: 'S. Example',
    award: 'BSc Computer Science',
    issued: '2026-07-12',
  },
  'IVU-3R8T-55LB': {
    status: 'revoked',
    holder: 'T. Example',
    award: 'Certificate in Data Analysis',
    issued: '2025-11-03',
  },
};
