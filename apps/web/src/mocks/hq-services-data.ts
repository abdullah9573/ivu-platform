/**
 * Preview data for privacy, safeguarding, HQ access reviews, equivalence and
 * enrolment letters (tasks 45, 46, 56, 57 and 58) using exact `@ivu/contracts`
 * shapes. Every ID is fake. Never part of a production build.
 */
import type {
  BreakGlassReview,
  CreditTransferSummary,
  DataExport,
  LegalHold,
  OwnLetter,
  PrivacyRequest,
  RegistrarLetter,
  SafeguardingCaseDetail,
  SafeguardingCaseSummary,
} from '@ivu/contracts';

const TENANT_A = '00000000-0000-4000-8000-000000000001';
const SUBJ_1 = '00000000-0000-4000-8000-000000000101';
const SUBJ_2 = '00000000-0000-4000-8000-000000000102';

export const privacyRequests: PrivacyRequest[] = [
  {
    id: '00000000-0000-4000-8000-00000000d001',
    subjectPersonId: SUBJ_1,
    requestedBy: SUBJ_1,
    kind: 'access',
    rectifyFields: null,
    receivedVia: 'self_service',
    receivedAt: '2026-12-19T10:00:00Z',
    dueAt: '2027-01-18T10:00:00Z',
    extendedAt: null,
    extensionReasonCode: null,
    intakeApprovedBy: 'p-hq-other',
    identityVerifiedAt: '2026-12-19T12:00:00Z',
    verifiedBy: 'p-hq-other',
    verificationMethod: 'signed_in_account',
    status: 'in_progress',
    handledBy: null,
    approvedBy: null,
    approvedAt: null,
    outcome: null,
    refusalBasis: null,
    completedAt: null,
    tasks: [],
    export: null,
    allowedActions: ['prepare_export', 'reject'],
  },
  {
    id: '00000000-0000-4000-8000-00000000d002',
    subjectPersonId: SUBJ_2,
    requestedBy: SUBJ_2,
    kind: 'erase',
    rectifyFields: null,
    receivedVia: 'self_service',
    receivedAt: '2026-12-20T14:30:00Z',
    dueAt: '2027-01-19T14:30:00Z',
    extendedAt: null,
    extensionReasonCode: null,
    intakeApprovedBy: 'p-hq-other',
    identityVerifiedAt: null,
    verifiedBy: null,
    verificationMethod: null,
    status: 'received',
    handledBy: null,
    approvedBy: null,
    approvedAt: null,
    outcome: null,
    refusalBasis: null,
    completedAt: null,
    tasks: [],
    export: null,
    allowedActions: ['verify_identity', 'reject'],
    completionBlockers: ['legal_hold'],
  },
];

export const legalHolds: LegalHold[] = [
  {
    id: '00000000-0000-4000-8000-00000000h001',
    scopeType: 'person',
    scopeId: SUBJ_2,
    reasonCode: 'academic_appeal',
    caseReference: 'APP-2026-009',
    status: 'active',
    placedBy: 'p-hq-other',
    placedAt: '2026-12-18T09:00:00Z',
    releaseRequestedBy: null,
    releaseRequestedAt: null,
    releaseReasonCode: null,
    releasedBy: null,
    releasedAt: null,
    rowVersion: 1,
  },
];

export const breakGlassReviews: BreakGlassReview[] = [
  {
    id: '00000000-0000-4000-8000-00000000b001',
    grantTenantId: TENANT_A,
    grantId: '00000000-0000-4000-8000-00000000g001',
    roleCode: 'support_agent',
    purpose: 'Emergency student safeguarding contact lookup (INC-104)',
    granteePersonId: 'p-staff-other',
    requestedBy: 'p-staff-other',
    approvedBy: 'p-hq-other',
    secondApproverId: 'p-hq-other-2',
    validFrom: '2026-12-21T08:00:00Z',
    validTo: '2026-12-21T09:00:00Z',
    endedAt: '2026-12-21T09:00:00Z',
    endReason: 'expired',
    status: 'pending',
    outcome: null,
    findingCode: null,
    reviewedBy: null,
    reviewedAt: null,
    createdAt: '2026-12-21T09:05:00Z',
  },
];

export const dataExports: DataExport[] = [
  {
    id: '00000000-0000-4000-8000-00000000x001',
    tenantId: TENANT_A,
    kind: 'finance_report',
    purposeCode: 'regulatory_return',
    requestedBy: 'p-hq-other',
    requestedAt: '2026-12-21T11:00:00Z',
    subjectCount: 620,
    tenantCount: 1,
    rowCount: 1240,
    containsPersonalData: true,
    isBulk: true,
    status: 'requested',
    expiresAt: '2026-12-28T11:00:00Z',
    decidedBy: null,
    decidedAt: null,
    releasedAt: null,
    releasedSubjectCount: null,
    releasedTenantCount: null,
    releasedRowCount: null,
  },
];

export const safeguardingCases: SafeguardingCaseSummary[] = [
  {
    id: '00000000-0000-4000-8000-00000000s001',
    tenantId: TENANT_A,
    priority: 'high',
    status: 'open',
    createdAt: '2026-12-20T18:00:00Z',
    rowVersion: 1,
    overLimit: false,
  },
];

export const safeguardingDetails: Record<string, SafeguardingCaseDetail> = {
  '00000000-0000-4000-8000-00000000s001': {
    id: '00000000-0000-4000-8000-00000000s001',
    tenantId: TENANT_A,
    priority: 'high',
    status: 'open',
    subjectPersonId: null,
    unverifiedSubjectPersonId: null,
    reporterPersonId: 'p-franchise-other',
    outcome: null,
    closedAt: null,
    createdAt: '2026-12-20T18:00:00Z',
    rowVersion: 1,
    overLimit: false,
    notes: [
      {
        id: '00000000-0000-4000-8000-00000000sn01',
        kind: 'report',
        authorPersonId: null,
        text: 'Student welfare concern reported during evening lab session.',
        createdAt: '2026-12-20T18:00:00Z',
      },
    ],
  },
};

export const creditTransfers: CreditTransferSummary[] = [
  {
    requestId: '00000000-0000-4000-8000-00000000e001',
    applicationId: '00000000-0000-4000-8000-00000000a001',
    applicationNumber: 'APP-2026-0412',
    handlingTenantId: TENANT_A,
    kind: 'foreign_credential',
    status: 'submitted',
    requestedBy: 'p-franchise-other',
    requestedAt: '2026-12-19T10:00:00Z',
    firstApprovedBy: null,
  },
];

export const registrarLetters: RegistrarLetter[] = [
  {
    id: '00000000-0000-4000-8000-00000000l001',
    studentId: SUBJ_1,
    programEnrollmentId: '00000000-0000-4000-8000-00000000pe01',
    purpose: 'visa',
    status: 'requested',
    requestedAt: '2026-12-21T09:30:00Z',
    decidedBy: null,
    decidedAt: null,
    rejectReason: null,
    revokedAt: null,
    revokeReason: null,
    rowVersion: 1,
    studentName: null,
    facts: {
      studentNumber: 'IVU-26-000123',
      programCode: 'BSC-CS',
      programName: 'BSc Computer Science',
      programVersionNo: 1,
      qualificationLevel: 'ug',
      awardingBody: 'Imperial Virtual University',
      deliveryMode: 'online',
      startedOn: '2026-09-01',
      durationMonths: 36,
      issuedOn: '2026-12-21',
    },
    fileState: null,
  },
];

export const ownLetters: OwnLetter[] = [
  {
    id: '00000000-0000-4000-8000-00000000l001',
    programEnrollmentId: '00000000-0000-4000-8000-00000000pe01',
    purpose: 'visa',
    status: 'requested',
    requestedAt: '2026-12-21T09:30:00Z',
    decidedAt: null,
    issuedOn: null,
    rejectReason: null,
    revokedAt: null,
    downloadable: false,
    fileState: null,
  },
];
