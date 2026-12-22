import type { CountryLaunch, RoyaltyOverview } from '@/features/hq/model';
import type { FinanceOverview, RefundDetail, ResultSet } from '@/features/staff/model';
import type { ModItem } from '@/mocks/fixtures';
import type { AppealDetail, ListRow, Row } from '@/mocks/portal-data';

/**
 * Static sample content of the staff and headquarters later-phase pages, shown outside mock mode
 * under the "Sample data — this feature is coming" banner with every action locked (Milestone 1
 * task 43; Decisions 22, 23, 25 and 48).
 *
 * Rules: clearly fake names and identifiers only ("Sample ..."), never a real person, never next
 * to real records, and never on a public or own-record page. Money is minor units in a string with
 * its currency (CMS-FIN-03). Only type imports come from the mock folder, so no mock code reaches a
 * production build.
 */

/** Sample moderation items: one waiting, one decided and ready for release. */
export const SAMPLE_MODERATION: readonly ModItem[] = [
  {
    id: 'sample-m1',
    ref: 'Sample submission 0001',
    course: 'Sample Course 101',
    assessment: 'Sample lab report',
    highStakes: false,
    confidence: 0.61,
    flag: 'Low confidence',
    status: 'waiting',
    markedAt: '2026-12-16T09:00:00Z',
    modelVersion: 'sample-grader-v1',
    rubricVersion: 'Sample rubric v1',
    excerpt: 'Sample answer text. It shows where the student work appears on this page.',
    criteria: [
      {
        id: 'sc1',
        name: 'Sample criterion one',
        max: 6,
        aiScore: 4,
        evidence: 'Sample evidence quoted from the work.',
        feedback: 'Sample feedback for the student.',
      },
      {
        id: 'sc2',
        name: 'Sample criterion two',
        max: 4,
        aiScore: 3,
        evidence: 'Sample evidence quoted from the work.',
        feedback: 'Sample feedback for the student.',
      },
    ],
  },
  {
    id: 'sample-m2',
    ref: 'Sample submission 0002',
    course: 'Sample Course 102',
    assessment: 'Sample essay',
    highStakes: true,
    confidence: 0.9,
    flag: 'High stakes',
    status: 'ready',
    markedAt: '2026-12-15T14:00:00Z',
    modelVersion: 'sample-grader-v1',
    rubricVersion: 'Sample rubric v1',
    excerpt: 'Sample answer text. It shows where the student work appears on this page.',
    criteria: [
      {
        id: 'sc1',
        name: 'Sample criterion one',
        max: 10,
        aiScore: 8,
        evidence: 'Sample evidence quoted from the work.',
        feedback: 'Sample feedback for the student.',
      },
    ],
    decision: {
      kind: 'confirm',
      by: 'Sample Reviewer',
      byPersonId: 'sample-person-reviewer',
      at: '2026-12-16T10:00:00Z',
      scores: { sc1: 8 },
      totalX100: 800,
      maxX100: 1000,
    },
  },
];

/** Sample appeals, with the detail shown on the appeal page. */
export const SAMPLE_APPEALS: readonly Row[] = [
  {
    id: 'sample-ap1',
    student: 'Sample Student 0001',
    course: 'Sample Course 101',
    reason: 'Sample reason for an appeal',
    filed: '2026-12-10T09:00:00Z',
    status: 'New',
    due: '2026-12-24T17:00:00Z',
  },
];

/** The appeal page's detail of each sample appeal. */
export const SAMPLE_APPEAL_DETAILS: Readonly<Record<string, AppealDetail>> = {
  'sample-ap1': {
    id: 'sample-ap1',
    what: 'Sample question, sample lab report',
    original: '6 of 10',
    studentSays: 'Sample text of what the student wrote in the appeal.',
    evidence: ['Sample evidence file'],
    markedBy: 'Sample Marker',
    markedByPersonId: 'sample-person-marker',
    reasonChosen: 'The marking did not follow the rubric',
    question: 'Sample question. (10 marks)',
    answerCode: 'SELECT name FROM sample_table;',
    sandbox: 'Sandbox check: output matches the expected result',
    markGiven: 6,
    markMax: 10,
    markedByLine: 'AI marker sample-v1 · checked by Sample Marker',
    reasonRecorded: 'Sample reason recorded with the mark.',
    rubricSays: 'Sample rubric line.',
  },
};

/** Sample rows of each later-phase list screen, keyed by its API resource. */
export const SAMPLE_ROWS: Readonly<Record<string, readonly Row[]>> = {
  appeals: SAMPLE_APPEALS,
  'finance/refunds': [
    {
      id: 'sample-rf1',
      student: 'Sample Student 0001',
      kind: 'Refund',
      amountMinor: '4500000',
      currency: 'PKR',
      requestedBy: 'Sample Finance Officer',
      requestedById: 'sample-person-finance',
      requestedAt: '2026-12-10T09:00:00Z',
      status: 'Waiting for approval',
    },
    {
      id: 'sample-rf2',
      student: 'Sample Student 0002',
      kind: 'Instalment plan',
      amountMinor: '120000',
      currency: 'AED',
      requestedBy: 'Sample Finance Officer',
      requestedById: 'sample-person-finance',
      status: 'Approved',
    },
  ],
  'support/tickets': [
    {
      id: 'sample-tk1',
      subject: 'Sample question about a timetable',
      from: 'Sample Student 0001',
      opened: '2026-12-16T08:30:00Z',
      status: 'Open',
      owner: 'Unassigned',
    },
    {
      id: 'sample-tk2',
      subject: 'Sample question about a receipt',
      from: 'Sample Student 0002',
      opened: '2026-12-15T10:10:00Z',
      status: 'Resolved',
      owner: 'Sample Support Officer',
    },
  ],
  'hq/settlements': [
    {
      id: 'sample-hs1',
      franchise: 'Sample Franchise A',
      period: 'November 2026',
      royaltyMinor: '3675000',
      currency: 'AED',
      status: 'Waiting for approval',
    },
    {
      id: 'sample-hs2',
      franchise: 'Sample Franchise B',
      period: 'October 2026',
      royaltyMinor: '91000000',
      currency: 'PKR',
      status: 'Approved',
    },
  ],
  'hq/audit-findings': [
    {
      id: 'sample-au1',
      finding: 'Sample finding about signage',
      centre: 'Sample Centre A',
      due: '2026-12-20T17:00:00Z',
      status: 'Open',
    },
    {
      id: 'sample-au2',
      finding: 'Sample finding about training',
      centre: 'Sample Centre B',
      due: '2026-12-10T17:00:00Z',
      status: 'Overdue',
    },
  ],
};

/** A sample list as a list screen reads it: no action is ever allowed on sample content. */
export const sampleRows = (resource: string): ListRow[] =>
  (SAMPLE_ROWS[resource] ?? []).map((row) => ({ ...structuredClone(row), allowedActions: [] }));

/** One sample moderation item, or undefined (the page then shows "not found"). */
export const sampleModerationItem = (id: string): ModItem | undefined =>
  structuredClone(SAMPLE_MODERATION.find((m) => m.id === id));

/** Sample royalty settlements of one month (07-franchise-and-hq page 08). */
export const SAMPLE_ROYALTIES: RoyaltyOverview = {
  period: 'November 2026',
  reportingCurrency: 'USD',
  dueMinor: '21240000',
  receivedMinor: '16890000',
  receivedShareBp: 8000,
  receivedCentres: 19,
  overdueMinor: '1430000',
  overdueCentres: 2,
  disputed: 1,
  disputedNote: 'Refund amount questioned',
  centres: 23,
  lines: [
    {
      id: 'sample-ry1',
      centre: 'Sample Centre A',
      currency: 'AED',
      rateBp: 1000,
      clause: 'contract clause 7.1',
      tuitionMinor: '45000000',
      refundsMinor: '3800000',
      eligibleMinor: '41200000',
      royaltyMinor: '4120000',
      status: 'due',
      date: '2026-12-15',
      overdueDays: 0,
      reminders: [],
    },
    {
      id: 'sample-ry2',
      centre: 'Sample Centre B',
      currency: 'PKR',
      rateBp: 800,
      clause: 'contract clause 7.1',
      tuitionMinor: '1840000000',
      refundsMinor: '62000000',
      eligibleMinor: '1778000000',
      royaltyMinor: '142240000',
      status: 'paid',
      date: '2026-12-10',
      overdueDays: 0,
      reminders: [],
    },
    {
      id: 'sample-ry3',
      centre: 'Sample Centre C',
      currency: 'GBP',
      rateBp: 1200,
      clause: 'contract clause 7.1',
      tuitionMinor: '9600000',
      refundsMinor: '400000',
      eligibleMinor: '9200000',
      royaltyMinor: '1104000',
      status: 'overdue',
      date: '2026-12-01',
      overdueDays: 12,
      reminders: ['2026-12-05', '2026-12-12'],
    },
    {
      id: 'sample-ry4',
      centre: 'Sample Centre D',
      currency: 'SAR',
      rateBp: 1000,
      clause: 'contract clause 7.1',
      tuitionMinor: '0',
      refundsMinor: '0',
      eligibleMinor: '0',
      royaltyMinor: '0',
      status: 'not_trading',
      date: null,
      overdueDays: 0,
      reminders: [],
    },
  ],
};

/** A sample country launch (07-franchise-and-hq page 05). */
export const SAMPLE_LAUNCH: CountryLaunch = {
  country: 'Sample Country',
  partner: 'Sample Centre D',
  targetOpening: 'Sept 2027',
  groups: [
    {
      title: 'Legal and regulatory',
      checks: [
        {
          id: 'l1',
          title: 'Franchise registration and disclosure',
          detail: 'Owner: legal counsel',
          state: 'done',
        },
        {
          id: 'l2',
          title: 'Education licence for online and hybrid study',
          detail: 'Waiting for the national regulator',
          state: 'review',
        },
        {
          id: 'l3',
          title: 'Consumer protection and refund rules',
          detail: 'Refund policy adapted',
          state: 'done',
        },
        {
          id: 'l4',
          title: 'Tax registration and invoices',
          detail: 'Tax set up for local invoices',
          state: 'done',
        },
        {
          id: 'l5',
          title: 'Employment rules for centre staff',
          detail: 'Checked by local counsel',
          state: 'done',
        },
        {
          id: 'l6',
          title: 'Rules for teaching with AI',
          detail: 'Needed before any AI professor is used',
          state: 'todo',
        },
      ],
    },
    {
      title: 'Data and security',
      checks: [
        {
          id: 'd1',
          title: 'Student data stays in an approved region',
          detail: 'New regional cell planned',
          state: 'review',
        },
        {
          id: 'd2',
          title: 'Privacy notice in the local languages',
          detail: 'Translated and approved',
          state: 'done',
        },
        {
          id: 'd3',
          title: 'Security test of the regional set-up',
          detail: 'After the regional cell is ready',
          state: 'todo',
        },
      ],
    },
    {
      title: 'Operations',
      checks: [
        {
          id: 'o1',
          title: 'Local payment provider',
          detail: 'Card and bank transfer',
          state: 'done',
        },
        {
          id: 'o2',
          title: 'Interface in the local language',
          detail: 'Passed language and accessibility checks',
          state: 'done',
        },
        {
          id: 'o3',
          title: 'Teach-out plan if the centre closes',
          detail: 'Draft with finance',
          state: 'review',
        },
      ],
    },
  ],
  programmes: [
    { title: 'Sample Programme A', status: 'Approved' },
    { title: 'Sample Programme B', status: 'In review' },
    { title: 'Sample Programme C', status: 'Not applied' },
  ],
  signOffs: [
    { role: 'Legal counsel', status: 'Waiting' },
    { role: 'Academic board', status: 'Waiting' },
    { role: 'Registrar', status: 'Approved' },
    { role: 'Security officer', status: 'Waiting' },
    { role: 'Franchise director', status: 'Approved' },
  ],
};

/** The finance office's sample month (06-staff-portal page 02). */
export const SAMPLE_FINANCE: FinanceOverview = {
  period: 'December 2026',
  currency: 'PKR',
  ledgerUpdatedAt: '2026-12-21T09:58:00Z',
  collectedMinor: '4820000000',
  collectedShareBp: 9200,
  toCollectMinor: '610000000',
  toCollectStudents: 214,
  overdueMinor: '130000000',
  overdueStudents: 37,
  bankMatchBp: 9960,
  notMatched: 3,
  attention: [
    {
      id: 'sample-at1',
      kind: 'Approve',
      title: 'A refund waits for second approval',
      detail: 'Sample Student 0001 · requested 10 Dec',
      action: 'Review',
    },
    {
      id: 'sample-at2',
      kind: 'Match',
      title: '3 bank transfers have no student reference',
      detail: 'Since 8 Dec',
      action: 'Match',
    },
    {
      id: 'sample-at3',
      kind: 'Aid',
      title: '5 financial aid applications assigned to you',
      detail: 'Oldest: 4 days',
      action: 'Open',
    },
    {
      id: 'sample-at4',
      kind: 'Alert',
      title: 'Payment partner reported 2 chargebacks',
      detail: 'Card payments · 9 Dec',
      action: 'Investigate',
    },
  ],
  payments: [
    {
      id: 'sample-py1',
      at: '2026-12-21T06:42:00Z',
      student: 'Sample Student 0001',
      method: 'Card',
      amountMinor: '8500000',
      ledger: 'Posted',
    },
    {
      id: 'sample-py2',
      at: '2026-12-21T06:05:00Z',
      student: 'Sample Student 0002',
      method: 'Mobile wallet',
      amountMinor: '6000000',
      ledger: 'Posted',
    },
    {
      id: 'sample-py3',
      at: '2026-12-21T04:30:00Z',
      student: 'Unknown sender · sample reference',
      method: 'Bank transfer',
      amountMinor: '8500000',
      ledger: 'Not matched',
    },
  ],
};

/** The refund panel's detail of each sample refund. */
export const SAMPLE_REFUND_DETAILS: Readonly<Record<string, RefundDetail>> = {
  'sample-rf1': {
    reason: 'Withdrew within 14 days',
    policy: 'Refund policy v4, clause 2.1',
    paidTo: 'Original card',
    firstApproval: 'Sample Finance Officer',
  },
};

/** Sample result sets of a semester (05-registry-and-exam-board page 01). */
export const SAMPLE_RESULT_SETS: readonly ResultSet[] = [
  {
    id: 'sample-rs1',
    course: 'Sample Course 101',
    exam: 'Midterm',
    students: 214,
    aiMarked: 214,
    checksDone: 41,
    checksTotal: 41,
    moderation: 'Passed',
    release: 'ready',
    releasedOn: null,
    sampleRemarked: 22,
    agreedWithin: 21,
    meanDifferenceX10: 8,
    calibration:
      'Calibration passed for Sample Course 101, English, rubric v3.1, AI marker sample-v1.',
    moderatedById: 'sample-person-reviewer',
    deciderIds: ['sample-person-marker'],
  },
  {
    id: 'sample-rs2',
    course: 'Sample Course 102',
    exam: 'Quiz 4',
    students: 198,
    aiMarked: 198,
    checksDone: 12,
    checksTotal: 12,
    moderation: 'Passed',
    release: 'released',
    releasedOn: '2026-12-15',
    sampleRemarked: 20,
    agreedWithin: 20,
    meanDifferenceX10: 2,
    calibration: 'Calibration passed.',
    moderatedById: 'sample-person-reviewer',
    deciderIds: ['sample-person-marker'],
  },
  {
    id: 'sample-rs3',
    course: 'Sample Course 103',
    exam: 'Essay',
    students: 160,
    aiMarked: 160,
    checksDone: 8,
    checksTotal: 8,
    moderation: 'Failed',
    moderationNote: 'AI too strict on 2 criteria',
    release: 'held_remark',
    releasedOn: null,
    sampleRemarked: 16,
    agreedWithin: 11,
    meanDifferenceX10: -31,
    calibration: 'Calibration failed: the AI marker was too strict on 2 criteria.',
    moderatedById: 'sample-person-reviewer',
    deciderIds: ['sample-person-marker'],
  },
];
