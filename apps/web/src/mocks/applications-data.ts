/**
 * Invented applications of the preview franchise for the review screens (screen plan FE-5b,
 * CEN-04), in the contract shapes. Every person, number and document is fake.
 */
import type {
  EligibilityCheck,
  EligibilityDecision,
  EligibilityRule,
  StaffApplication,
  StaffConditionWaiver,
  StaffApplicationDecision,
  StaffOffer,
} from '@ivu/contracts';
import { TENANT_A, TENANT_B } from './franchise-data';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

/** Everything the preview server keeps about one application. */
export interface StoredReview {
  tenantId: string;
  application: StaffApplication;
  checks: EligibilityCheck[];
  decisions: EligibilityDecision[];
  identityConfirmed: boolean;
  staffDecisions: StaffApplicationDecision[];
  offers: StaffOffer[];
  waivers: StaffConditionWaiver[];
}

/** The rule in force for the fake programme: one academic and one language check. */
export const rule: EligibilityRule = {
  id: id(8001),
  versionNo: 1,
  effectiveFrom: '2026-01-01',
  checks: [
    { code: 'secondary_completion', kind: 'academic', evidence: 'transcript' },
    { code: 'english_b2', kind: 'language', evidence: 'english_test' },
  ],
};

const application = (n: number, tenantId: string, over: Partial<StaffApplication>) => ({
  id: id(8100 + n),
  applicationNumber: `APP-2026-${String(n).padStart(4, '0')}`,
  personId: id(8200 + n),
  catalogEntryId: id(8300),
  intakeId: id(8400),
  programVersionId: id(8500),
  handlingTenantId: tenantId,
  leadId: null,
  status: 'submitted' as const,
  formAnswers: {
    countryOfResidence: 'PK',
    birthDate: '2000-01-01',
    highestQualification: 'Example secondary certificate',
    alternativeVerification: null,
  },
  privacyNoticeVersionId: id(8600),
  documents: [
    {
      id: id(8700 + n * 10 + 1),
      kind: 'transcript' as const,
      fileId: id(8800 + n * 10 + 1),
      fileStatus: 'available' as const,
      attachedAt: '2026-12-10T09:00:00Z',
    },
    {
      id: id(8700 + n * 10 + 2),
      kind: 'english_test' as const,
      fileId: id(8800 + n * 10 + 2),
      fileStatus: 'available' as const,
      attachedAt: '2026-12-10T09:05:00Z',
    },
  ],
  history: [{ kind: 'status' as const, status: 'submitted' as const, at: '2026-12-10T10:00:00Z' }],
  submittedAt: '2026-12-10T10:00:00Z',
  updatedAt: '2026-12-10T10:00:00Z',
  ...over,
});

const empty = {
  checks: [],
  decisions: [],
  staffDecisions: [],
  offers: [],
  waivers: [],
};

/** Three applications of the preview franchise and one of another franchise. */
export const reviews: StoredReview[] = [
  // New: the counsellor records the findings and runs the rule; headquarters has not checked the
  // applicant's identity yet, so the page shows the reference to pass on.
  {
    tenantId: TENANT_A,
    application: application(1, TENANT_A, {}),
    identityConfirmed: false,
    ...empty,
  },
  // Rule-eligible and under review: ready for an offer.
  {
    tenantId: TENANT_A,
    application: application(2, TENANT_A, { status: 'under_review' }),
    identityConfirmed: true,
    ...empty,
    decisions: [
      {
        id: id(8901),
        sequenceNo: 1,
        ruleVersionId: rule.id,
        outcome: 'eligible',
        decidedByKind: 'rule',
        decidedBy: 'p-franchise',
        reasonCode: 'all_checks_met',
        programAuthorizationId: id(8950),
        createdAt: '2026-12-11T09:00:00Z',
      },
    ],
  },
  // The rule said not eligible: only HQ may grant an exception.
  {
    tenantId: TENANT_A,
    application: application(3, TENANT_A, {}),
    identityConfirmed: true,
    ...empty,
    decisions: [
      {
        id: id(8902),
        sequenceNo: 1,
        ruleVersionId: rule.id,
        outcome: 'not_eligible',
        decidedByKind: 'rule',
        decidedBy: 'p-franchise',
        reasonCode: 'checks_not_met',
        programAuthorizationId: null,
        createdAt: '2026-12-12T09:00:00Z',
      },
    ],
  },
  {
    tenantId: TENANT_B,
    application: application(9, TENANT_B, {}),
    identityConfirmed: true,
    ...empty,
  },
];
