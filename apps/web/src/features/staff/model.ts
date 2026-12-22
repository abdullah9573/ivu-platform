/**
 * Shapes of the later-phase staff screens laid out by the owner's screen designs (Milestone 1
 * task 43; Decisions 22, 23, 48). They are the web app's proposals for the milestone that builds
 * each feature; outside mock mode the pages read static sample content and call no API. Money is
 * minor units in a string with its currency (CMS-FIN-03).
 */

/** One item of the finance office's "Needs your attention" list (06-staff-portal page 02). */
export interface FinanceAttention {
  id: string;
  kind: 'Approve' | 'Match' | 'Aid' | 'Alert';
  title: string;
  detail: string;
  /** The link's words, such as "Review". */
  action: string;
}

/** One payment of the "Latest payments" list. */
export interface FinancePayment {
  id: string;
  at: string;
  student: string;
  method: string;
  amountMinor: string;
  ledger: 'Posted' | 'Not matched';
}

/** The finance office's month (06-staff-portal page 02; CMS-FIN-01..04). */
export interface FinanceOverview {
  /** Such as "December 2026". */
  period: string;
  currency: string;
  ledgerUpdatedAt: string;
  collectedMinor: string;
  collectedShareBp: number;
  toCollectMinor: string;
  toCollectStudents: number;
  overdueMinor: string;
  overdueStudents: number;
  bankMatchBp: number;
  notMatched: number;
  attention: FinanceAttention[];
  payments: FinancePayment[];
}

/** A refund waiting for its second approval, as the finance panel shows it (CMS-FIN-03). */
export interface RefundDetail {
  reason: string;
  policy: string;
  paidTo: string;
  firstApproval: string;
}

/** One set of results waiting for release (05-registry-and-exam-board page 01; LMS-EXAM-06). */
export interface ResultSet {
  id: string;
  course: string;
  exam: string;
  students: number;
  aiMarked: number;
  checksDone: number;
  checksTotal: number;
  moderation: 'Passed' | 'In progress' | 'Failed';
  moderationNote?: string;
  release: 'ready' | 'released' | 'held' | 'held_remark';
  releasedOn: string | null;
  sampleRemarked: number;
  agreedWithin: number;
  meanDifferenceX10: number;
  calibration: string;
  /** The person who moderated the set: never the one who releases it (HEF-09). */
  moderatedById: string;
  /** Everyone who decided a mark in the set: none of them releases it either (HEF-09). */
  deciderIds: string[];
}

/** One course of a semester's enrolment on the student record (06-staff-portal page 04). */
export interface RecordCourse {
  code: string;
  title: string;
  credits: number;
  status: string;
}

/** A student's record as the registrar sees it (06-staff-portal page 04; CMS-SIS-01). */
export interface StudentRecord {
  id: string;
  name: string;
  number: string;
  programme: string;
  cohort: string;
  curriculum: string;
  centre: string;
  /** Later-phase (needs grades): the page shows it in mock mode only. */
  standing: string;
  /** True when exam adjustments exist; the reasons are never shown here. */
  adjustments: boolean;
  /** Later-phase (needs grades): the page shows it in mock mode only. */
  gpaX100: number;
  creditsEarned: number;
  creditsTotal: number;
  fees: string;
  expectedGraduation: string;
  semester: string;
  courses: RecordCourse[];
}
