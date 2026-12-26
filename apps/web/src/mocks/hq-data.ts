/**
 * Preview data of the headquarters operations screens (Milestone 1 task 43). Mock mode only.
 * Identifiers are clearly fake; no record carries another person's name or email, as the real
 * answers do not (data model 2.2). Money is minor units in a string with its currency.
 */
import type { DuplicatePersonFlag, EligibilityExceptionSummary } from '@ivu/contracts';
import type * as hq from '@/features/hq/model';

/** Fake UUIDs, easy to recognise as invented. */
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

/** The preview HQ tenant (fixtures.ts). */
export const HQ_TENANT = 't-hq';

/** The preview franchise tenant (fixtures.ts): it owns local fees, catalog entries and applications. */
export const FRANCHISE_TENANT = 't-franchise';

/** Another HQ staff administrator, so the preview shows requests that are not the viewer's. */
export const OTHER_ADMIN = 'p-hq-admin-2';

/** HQ staff memberships (task 3 contract shape). */
export const memberships: hq.Membership[] = [
  {
    id: id(101),
    tenantId: id(1),
    personId: 'p-hq',
    kind: 'staff',
    title: 'Staff administrator',
    origin: 'seed',
    status: 'active',
    validFrom: '2026-12-01T00:00:00.000Z',
    validTo: null,
    endedReason: null,
    displayName: null,
  },
  {
    id: id(102),
    tenantId: id(1),
    personId: 'p-hq-approver',
    kind: 'staff',
    title: 'Security auditor',
    origin: 'seed',
    status: 'active',
    validFrom: '2026-12-01T00:00:00.000Z',
    validTo: null,
    endedReason: null,
    displayName: null,
  },
  {
    id: id(103),
    tenantId: id(1),
    personId: id(9003),
    kind: 'staff',
    title: 'Admissions officer',
    origin: 'new_person',
    status: 'active',
    validFrom: '2026-12-10T00:00:00.000Z',
    validTo: null,
    endedReason: null,
    displayName: null,
  },
  {
    id: id(104),
    tenantId: id(1),
    personId: id(9004),
    kind: 'contractor',
    title: 'Finance approver',
    origin: 'invitation',
    status: 'active',
    validFrom: '2026-12-12T00:00:00.000Z',
    validTo: '2027-06-30T00:00:00.000Z',
    endedReason: null,
    displayName: null,
  },
];

const grant = (
  n: number,
  membershipId: string,
  roleCode: string,
  requestedBy: string,
  requestedAt: string,
  kind: hq.RoleGrant['kind'] = 'standard',
  purpose: string | null = null,
): hq.RoleGrant => ({
  id: id(n),
  tenantId: id(1),
  membershipId,
  roleCode,
  kind,
  status: 'requested',
  purpose,
  reason: null,
  validFrom: requestedAt,
  validTo: kind === 'break_glass' ? '2026-12-22T09:00:00.000Z' : null,
  requestedBy,
  requestedAt,
  approvedBy: null,
  approvedAt: null,
  secondApproverId: null,
  revokedAt: null,
  revokeReason: null,
});

/** Role grants waiting for a decision: one the viewer asked for, two another admin asked for. */
export const roleGrants: hq.RoleGrant[] = [
  grant(201, id(103), 'admissions_officer', OTHER_ADMIN, '2026-12-20T09:30:00.000Z'),
  grant(202, id(104), 'finance_approver', 'p-hq', '2026-12-20T11:00:00.000Z'),
  grant(
    203,
    id(103),
    'privacy_officer',
    OTHER_ADMIN,
    '2026-12-21T08:15:00.000Z',
    'break_glass',
    'Respond to an access request',
  ),
];

/** A time some hours before now: removal requests live 24 hours, so the preview keeps them fresh. */
const hoursAgo = (h: number) => new Date(Date.now() - h * 3600_000).toISOString();

/** Removal requests of HQ privileged holders (task 4 shape). */
export const removals: hq.PrivilegedRemoval[] = [
  {
    id: id(301),
    personId: id(9004),
    requestedBy: OTHER_ADMIN,
    reasonCode: 'left_hq',
    status: 'pending',
    createdAt: hoursAgo(3),
    expiresAt: hoursAgo(-21),
    decidedBy: null,
    decidedAt: null,
    decisionReason: null,
    suspensionNeedsConfirmation: false,
    suspensionConfirmedBy: null,
    suspensionConfirmedAt: null,
  },
  {
    id: id(302),
    personId: id(9003),
    requestedBy: 'p-hq',
    reasonCode: 'role_change',
    status: 'pending',
    createdAt: hoursAgo(2),
    expiresAt: hoursAgo(-22),
    decidedBy: null,
    decidedAt: null,
    decisionReason: null,
    suspensionNeedsConfirmation: false,
    suspensionConfirmedBy: null,
    suspensionConfirmedAt: null,
  },
];

/** Open exception requests in the HQ queue, as GET /v1/eligibility-exceptions answers them. */
export const exceptions: EligibilityExceptionSummary[] = [
  {
    applicationId: id(4101),
    applicationNumber: 'APP-SAMPLE-0001',
    handlingTenantId: FRANCHISE_TENANT,
    programVersionId: id(4201),
    ruleVersionId: id(4301),
    ruleReasonCode: 'checks_borderline',
    requestReasonCode: 'equivalent_experience',
    requestedBy: 'p-counsellor-1',
    requestedAt: '2026-12-19T10:00:00.000Z',
    firstApprovedBy: null,
  },
  {
    applicationId: id(4102),
    applicationNumber: 'APP-SAMPLE-0002',
    handlingTenantId: FRANCHISE_TENANT,
    programVersionId: id(4202),
    ruleVersionId: id(4301),
    ruleReasonCode: 'checks_not_met',
    requestReasonCode: 'alternative_evidence',
    requestedBy: 'p-hq',
    requestedAt: '2026-12-20T15:20:00.000Z',
    firstApprovedBy: null,
  },
];

/** Possible duplicate persons, as GET /v1/duplicate-persons answers them. */
export const duplicates: DuplicatePersonFlag[] = [
  {
    id: id(501),
    personId: id(5101),
    otherPersonId: id(5201),
    applicationId: id(5301),
    status: 'open',
    proposedBy: null,
    proposedAt: null,
    decidedBy: null,
    decidedAt: null,
    rowVersion: 1,
    createdAt: '2026-12-20T12:00:00.000Z',
    updatedAt: '2026-12-20T12:00:00.000Z',
  },
  {
    id: id(502),
    personId: id(5102),
    otherPersonId: id(5202),
    applicationId: id(5302),
    status: 'link_proposed',
    proposedBy: 'p-hq',
    proposedAt: '2026-12-21T09:45:00.000Z',
    decidedBy: null,
    decidedAt: null,
    rowVersion: 2,
    createdAt: '2026-12-21T09:00:00.000Z',
    updatedAt: '2026-12-21T09:45:00.000Z',
  },
];

/** Intakes (task 22 proposal). */
export const intakes: hq.Intake[] = [
  {
    id: id(601),
    programTitle: 'BSc Computer Science',
    programVersion: 'v2026',
    sessionName: 'Spring 2027',
    applicationDeadline: '2027-01-31T23:59:00.000Z',
    capacity: 120,
  },
];

/** What the add-intake form offers. */
export const intakeForm: hq.IntakeForm = {
  programVersions: [
    { id: id(6101), label: 'BSc Computer Science, version 2026' },
    { id: id(6102), label: 'BBA Business Administration, version 2026' },
  ],
  sessions: [
    { id: id(6201), label: 'Spring 2027' },
    { id: id(6202), label: 'Autumn 2027' },
  ],
};

/** Catalog entries franchises asked to market (task 22 proposal). */
export const catalogEntries: hq.CatalogEntry[] = [
  {
    id: id(701),
    tenantId: FRANCHISE_TENANT,
    franchiseName: 'IVU Dubai Franchise',
    programTitle: 'BSc Computer Science',
    intakeLabel: 'Spring 2027',
    publishedFrom: '2027-01-05T00:00:00.000Z',
    publishedTo: '2027-01-31T23:59:00.000Z',
    status: 'submitted',
    requestedBy: 'p-franchise',
    requestedAt: '2026-12-18T10:00:00.000Z',
  },
  {
    id: id(702),
    tenantId: FRANCHISE_TENANT,
    franchiseName: 'IVU Dubai Franchise',
    programTitle: 'BBA Business Administration',
    intakeLabel: 'Spring 2027',
    publishedFrom: '2026-12-15T00:00:00.000Z',
    publishedTo: null,
    status: 'published',
    requestedBy: 'p-franchise',
    requestedAt: '2026-12-10T10:00:00.000Z',
  },
];

/** Fee schedule versions waiting for approval (task 18 proposal). */
export const feeVersions: hq.FeeScheduleVersion[] = [
  {
    id: id(801),
    tenantId: FRANCHISE_TENANT,
    scheduleName: 'Local tuition',
    ownerName: 'IVU Dubai Franchise',
    programTitle: 'BSc Computer Science',
    versionNo: 2,
    effectiveFrom: '2027-02-01',
    items: [
      { kind: 'tuition', amountMinor: '4120000', currency: 'AED' },
      { kind: 'application', amountMinor: '25050', currency: 'AED' },
    ],
    status: 'submitted',
    requestedBy: OTHER_ADMIN,
    requestedAt: '2026-12-19T13:00:00.000Z',
    decidedBy: null,
    decidedAt: null,
  },
  {
    id: id(802),
    tenantId: HQ_TENANT,
    scheduleName: 'Headquarters default',
    ownerName: 'IVU Headquarters',
    programTitle: 'BBA Business Administration',
    versionNo: 4,
    effectiveFrom: '2027-02-01',
    items: [{ kind: 'tuition', amountMinor: '8500000', currency: 'PKR' }],
    status: 'submitted',
    requestedBy: 'p-hq',
    requestedAt: '2026-12-20T09:00:00.000Z',
    decidedBy: null,
    decidedAt: null,
  },
];

/** The reconciliation queue (task 32 proposal). */
export const reconciliation: hq.ReconciliationQueue = {
  runs: [
    {
      id: id(901),
      providerAccount: 'Example payment provider, AED account',
      currency: 'AED',
      runAt: '2026-12-21T06:00:00.000Z',
      unmatchedCount: 2,
      clearingBalanceMinor: '-25050',
      alert: true,
    },
    {
      id: id(902),
      providerAccount: 'Example payment provider, PKR account',
      currency: 'PKR',
      runAt: '2026-12-21T06:00:00.000Z',
      unmatchedCount: 0,
      clearingBalanceMinor: '0',
      alert: false,
    },
  ],
  lines: {
    items: [
      {
        id: id(9101),
        statementRef: 'STMT-SAMPLE-1201',
        lineNo: 14,
        kind: 'charge',
        providerRef: 'pay_sample_0001',
        amountMinor: '25050',
        currency: 'AED',
        bookedOn: '2026-12-20',
        status: 'unmatched',
      },
      {
        id: id(9102),
        statementRef: 'STMT-SAMPLE-1201',
        lineNo: 15,
        kind: 'fee',
        providerRef: 'fee_sample_0001',
        amountMinor: '-731',
        currency: 'AED',
        bookedOn: '2026-12-20',
        status: 'unmatched',
      },
    ],
    nextCursor: null,
  },
};
