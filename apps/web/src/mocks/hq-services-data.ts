/**
 * Preview data for privacy, safeguarding, access reviews, equivalence and enrolment
 * letters (Milestone 1 tasks 47 and 63). Every name, email and id is fake.
 * Never part of a production build.
 */
import type * as hq from '@/features/hq/model';

/** Invented DSR queue (task 45 / 47). */
export const dsrQueue: hq.DsrRequest[] = [
  {
    id: 'dsr-1',
    kind: 'export',
    subjectRef: 'IVU-26-000101',
    status: 'open',
    requestedAt: '2026-12-19T10:00:00Z',
    decidedBy: null,
    decidedAt: null,
  },
  {
    id: 'dsr-2',
    kind: 'erasure',
    subjectRef: 'IVU-26-000102',
    status: 'open',
    requestedAt: '2026-12-20T14:30:00Z',
    decidedBy: null,
    decidedAt: null,
  },
];

/** Invented legal holds (task 45 / 47). */
export const legalHolds: hq.LegalHold[] = [
  {
    id: 'lh-1',
    subjectRef: 'IVU-26-000102',
    reason: 'Pending academic appeal record retention',
    status: 'active',
    placedBy: 'p-hq-other',
    placedAt: '2026-12-18T09:00:00Z',
    releasedBy: null,
    releasedAt: null,
  },
];

/** Invented break-glass and bulk-export reviews (task 57 / 63). */
export const accessReviews: hq.AccessReviewItem[] = [
  {
    id: 'ar-1',
    kind: 'break_glass',
    actorId: 'p-staff-other',
    scope: 'sis.record.read (incident INC-104)',
    reason: 'Emergency student safeguarding contact lookup',
    status: 'pending',
    requestedAt: '2026-12-21T08:15:00Z',
    reviewedBy: null,
    reviewedAt: null,
  },
  {
    id: 'ar-2',
    kind: 'bulk_export',
    actorId: 'p-hq-other',
    scope: 'Regulatory return · PK cohort 2026',
    reason: 'Scheduled regulatory compliance submission',
    status: 'pending',
    requestedAt: '2026-12-21T11:00:00Z',
    reviewedBy: null,
    reviewedAt: null,
  },
];

/** Invented safeguarding cases (task 46 / 47). */
export const safeguardingCases: hq.SafeguardingCase[] = [
  {
    id: 'sg-1',
    centreName: 'Example Centre Dubai',
    summary: 'Student welfare concern raised during evening lab session',
    severity: 'high',
    status: 'open',
    reportedAt: '2026-12-20T18:00:00Z',
    assignedTo: null,
  },
];

/** Invented equivalence cases (task 56 / 63). */
export const equivalenceCases: hq.EquivalenceCase[] = [
  {
    id: 'eq-1',
    applicationNumber: 'APP-2026-0412',
    applicantName: 'Example Applicant One',
    countryCode: 'PK',
    credentialTitle: 'Higher Secondary School Certificate (Pre-Engineering)',
    status: 'pending',
    decidedBy: null,
    decidedAt: null,
  },
];

/** Invented enrolment letter requests (task 58 / 63). */
export const letterRequests: hq.LetterRequest[] = [
  {
    id: 'ltr-1',
    studentNumber: 'IVU-26-000123',
    studentName: 'Example Student',
    kind: 'Enrolment letter',
    status: 'requested',
    requestedAt: '2026-12-21T09:30:00Z',
    decidedBy: null,
  },
];
