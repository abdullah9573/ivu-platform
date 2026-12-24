/**
 * Preview data for HQ franchise applications, agreements, renewals and exits
 * (Milestone 1 tasks 19, 20, 42 and 62). Every name, email and id is fake.
 * Never part of a production build.
 */
import type {
  AgreementVersion,
  FranchiseAgreement,
  FranchiseApplicationReview,
} from '@ivu/contracts';
import type * as hq from '@/features/hq/model';

/** Invented franchise applications for HQ due diligence and approval (task 19). */
export const franchiseApplications: FranchiseApplicationReview[] = [
  {
    id: '00000000-0000-4000-8000-00000000fa01',
    status: 'due_diligence',
    franchiseModel: 'support_centre',
    legalEntityName: 'Example Learning Group',
    registrationNumber: 'EX-104829',
    countryCode: 'AE',
    city: 'Dubai',
    owners: [
      {
        id: '00000000-0000-4000-8000-000000000a01',
        fullName: 'Example Owner One',
        ownershipBasisPoints: 10000,
        isApplicant: true,
      },
    ],
    documents: [
      {
        id: '00000000-0000-4000-8000-000000000d01',
        kind: 'legal_entity',
        fileId: '00000000-0000-4000-8000-000000000f01',
        attachedAt: '2026-12-10T09:00:00Z',
      },
      {
        id: '00000000-0000-4000-8000-000000000d02',
        kind: 'funding',
        fileId: '00000000-0000-4000-8000-000000000f02',
        attachedAt: '2026-12-10T09:05:00Z',
      },
    ],
    submittedAt: '2026-12-10T10:00:00Z',
    decidedAt: null,
    createdAt: '2026-12-09T14:00:00Z',
    updatedAt: '2026-12-12T11:00:00Z',
    applicantPersonId: '00000000-0000-4000-8000-000000000091',
    proposedType: 'franchise',
    decidedBy: null,
    decisionReasonCode: null,
    createdTenantId: null,
    checks: [
      {
        id: '00000000-0000-4000-8000-000000000c01',
        checkType: 'risk',
        status: 'passed',
        openedBy: 'p-hq-other',
        reviewerPersonId: 'p-hq-other',
        outcomeReasonCode: 'verified',
        evidenceFileId: null,
        decidedAt: '2026-12-11T10:00:00Z',
      },
      {
        id: '00000000-0000-4000-8000-000000000c02',
        checkType: 'finance',
        status: 'passed',
        openedBy: 'p-hq-other',
        reviewerPersonId: 'p-hq-other',
        outcomeReasonCode: 'verified',
        evidenceFileId: null,
        decidedAt: '2026-12-11T11:00:00Z',
      },
      {
        id: '00000000-0000-4000-8000-000000000c03',
        checkType: 'legal',
        status: 'pending',
        openedBy: 'p-hq-other',
        reviewerPersonId: null,
        outcomeReasonCode: null,
        evidenceFileId: null,
        decidedAt: null,
      },
      {
        id: '00000000-0000-4000-8000-000000000c04',
        checkType: 'academic',
        status: 'pending',
        openedBy: 'p-hq-other',
        reviewerPersonId: null,
        outcomeReasonCode: null,
        evidenceFileId: null,
        decidedAt: null,
      },
    ],
  },
  {
    id: '00000000-0000-4000-8000-00000000fa02',
    status: 'due_diligence',
    franchiseModel: 'hybrid',
    legalEntityName: 'Example Education Ltd',
    registrationNumber: 'EX-209412',
    countryCode: 'MY',
    city: 'Kuala Lumpur',
    owners: [
      {
        id: '00000000-0000-4000-8000-000000000a02',
        fullName: 'Example Owner Two',
        ownershipBasisPoints: 10000,
        isApplicant: true,
      },
    ],
    documents: [
      {
        id: '00000000-0000-4000-8000-000000000d03',
        kind: 'legal_entity',
        fileId: '00000000-0000-4000-8000-000000000f03',
        attachedAt: '2026-12-08T09:00:00Z',
      },
    ],
    submittedAt: '2026-12-08T10:00:00Z',
    decidedAt: null,
    createdAt: '2026-12-07T14:00:00Z',
    updatedAt: '2026-12-12T15:00:00Z',
    applicantPersonId: '00000000-0000-4000-8000-000000000092',
    proposedType: 'franchise',
    decidedBy: null,
    decisionReasonCode: null,
    createdTenantId: null,
    checks: [
      {
        id: '00000000-0000-4000-8000-000000000c11',
        checkType: 'risk',
        status: 'passed',
        openedBy: 'p-hq-other',
        reviewerPersonId: 'p-hq-other',
        outcomeReasonCode: 'verified',
        evidenceFileId: null,
        decidedAt: '2026-12-09T10:00:00Z',
      },
      {
        id: '00000000-0000-4000-8000-000000000c12',
        checkType: 'finance',
        status: 'passed',
        openedBy: 'p-hq-other',
        reviewerPersonId: 'p-hq-other',
        outcomeReasonCode: 'verified',
        evidenceFileId: null,
        decidedAt: '2026-12-09T11:00:00Z',
      },
      {
        id: '00000000-0000-4000-8000-000000000c13',
        checkType: 'legal',
        status: 'passed',
        openedBy: 'p-hq-other',
        reviewerPersonId: 'p-hq-other',
        outcomeReasonCode: 'verified',
        evidenceFileId: null,
        decidedAt: '2026-12-10T09:00:00Z',
      },
      {
        id: '00000000-0000-4000-8000-000000000c14',
        checkType: 'academic',
        status: 'passed',
        openedBy: 'p-hq-other',
        reviewerPersonId: 'p-hq-other',
        outcomeReasonCode: 'verified',
        evidenceFileId: null,
        decidedAt: '2026-12-10T10:00:00Z',
      },
    ],
  },
  {
    id: '00000000-0000-4000-8000-00000000fa03',
    status: 'submitted',
    franchiseModel: 'online',
    legalEntityName: 'Example Academy',
    registrationNumber: 'EX-301190',
    countryCode: 'PK',
    city: 'Lahore',
    owners: [
      {
        id: '00000000-0000-4000-8000-000000000a03',
        fullName: 'Example Owner Three',
        ownershipBasisPoints: 10000,
        isApplicant: true,
      },
    ],
    documents: [],
    submittedAt: '2026-12-18T10:00:00Z',
    decidedAt: null,
    createdAt: '2026-12-17T12:00:00Z',
    updatedAt: '2026-12-18T10:00:00Z',
    applicantPersonId: '00000000-0000-4000-8000-000000000093',
    proposedType: 'franchise',
    decidedBy: null,
    decisionReasonCode: null,
    createdTenantId: null,
    checks: [],
  },
];

/** Invented franchise agreements (task 20). */
export const franchiseAgreements: FranchiseAgreement[] = [
  {
    id: '00000000-0000-4000-8000-00000000ag01',
    tenantId: 't-franchise',
    applicationId: '00000000-0000-4000-8000-00000000fa00',
    status: 'signed',
    versions: [
      {
        id: '00000000-0000-4000-8000-00000000av01',
        versionNo: 1,
        status: 'signed',
        franchiseType: 'support_centre',
        effectiveFrom: '2026-09-01',
        expiresOn: '2029-08-31',
        renewalNoticeOn: '2029-03-04',
        signedAt: '2026-08-15T12:00:00Z',
      },
    ],
    createdAt: '2026-08-01T09:00:00Z',
  },
];

/** Invented agreement versions (task 20). */
export const agreementVersions: AgreementVersion[] = [
  {
    id: '00000000-0000-4000-8000-00000000av01',
    agreementId: '00000000-0000-4000-8000-00000000ag01',
    versionNo: 1,
    status: 'signed',
    franchiseType: 'support_centre',
    effectiveFrom: '2026-09-01',
    expiresOn: '2029-08-31',
    renewalNoticeDays: 180,
    renewalNoticeOn: '2029-03-04',
    subFranchisingAllowed: false,
    preparedBy: 'p-hq-other',
    programs: [{ programId: '00000000-0000-4000-8000-000000000p01', capacity: 250 }],
    services: ['recruitment', 'admissions_support', 'learner_support', 'centre_operations'],
    territoryRights: [
      {
        id: '00000000-0000-4000-8000-00000000tr01',
        territoryId: '00000000-0000-4000-8000-00000000t001',
        countryCode: 'AE',
        areaCode: 'AE-DU',
        exclusivity: 'exclusive',
        onlineRecruitmentRule: 'allowed',
        validFrom: '2026-09-01T00:00:00Z',
        validTo: '2029-08-31T23:59:59Z',
      },
    ],
    signedEvidence: {
      fileId: '00000000-0000-4000-8000-000000000f91',
      provider: 's3',
      reference: 'agreements/v1-signed.pdf',
      recordedBy: 'p-hq-other',
      recordedAt: '2026-08-14T10:00:00Z',
    },
    approvals: [
      {
        approverPersonId: 'p-hq-other',
        signedFileId: '00000000-0000-4000-8000-000000000f91',
        reasonCode: 'approved',
        approvedAt: '2026-08-14T12:00:00Z',
      },
      {
        approverPersonId: 'p-hq-approver',
        signedFileId: '00000000-0000-4000-8000-000000000f91',
        reasonCode: 'approved',
        approvedAt: '2026-08-15T12:00:00Z',
      },
    ],
    signedAt: '2026-08-15T12:00:00Z',
    rowVersion: 1,
    createdAt: '2026-08-01T09:00:00Z',
    updatedAt: '2026-08-15T12:00:00Z',
  },
];

/** Invented franchise renewal cases (task 50 / 62). */
export const renewalCases: hq.RenewalCase[] = [
  {
    id: 'ren-1',
    tenantId: 't-franchise',
    franchiseName: 'Example Centre Dubai',
    expiresOn: '2027-06-30',
    status: 'reminder_sent',
    remediationNote: null,
    updatedAt: '2026-12-15T09:00:00Z',
  },
];

/** Invented franchise exit and offboarding cases (tasks 51-53 / 62). */
export const exitCases: hq.ExitCase[] = [
  {
    id: 'ex-1',
    tenantId: 't-franchise-old',
    franchiseName: 'Example Former Partner',
    reason: 'Mutual non-renewal at end of initial term',
    status: 'pending_approval',
    requestedBy: 'p-hq-other',
    approvedBy: null,
    checklist: [
      { id: 'chk-1', title: 'Student teach-out transfers confirmed', done: true },
      { id: 'chk-2', title: 'Final royalty settlement reconciled', done: false },
      { id: 'chk-3', title: 'Staff access and brand assets revoked', done: false },
    ],
    independentReviewBy: null,
    drillRecordedAt: null,
  },
];
