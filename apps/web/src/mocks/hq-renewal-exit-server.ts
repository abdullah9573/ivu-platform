/**
 * Preview backend for franchise renewal, exit and offboarding
 * (Milestone 1 tasks 50, 51 and 52). Never part of a production build.
 */
import type { ExitCase, FranchiseRenewal, Offboarding } from '@ivu/contracts';
import type { Api } from '@/lib/api';
import { allow, conflict, copy, createOnce, inHq, notFound, notOwn, now } from './hq-helpers';

const TENANT_ID = '00000000-0000-4000-8000-000000000001';
const PLAN_ID = '00000000-0000-4000-8000-000000000p01';
const AV_ID = '00000000-0000-4000-8000-00000000av01';

const seedRenewal = (): FranchiseRenewal => ({
  tenantId: TENANT_ID,
  tenantStatus: 'active',
  currentVersion: {
    id: AV_ID,
    versionNo: 1,
    effectiveFrom: '2026-09-01',
    expiresOn: '2027-06-30',
    renewalNoticeOn: '2027-01-01',
    expired: false,
  },
  reminders: [
    {
      id: '00000000-0000-4000-8000-00000000rm01',
      agreementVersionId: AV_ID,
      milestone: 'notice',
      dueOn: '2027-01-01',
      sentAt: '2026-12-15T09:00:00Z',
    },
  ],
  case: {
    id: '00000000-0000-4000-8000-000000000r01',
    agreementVersionId: AV_ID,
    status: 'open',
    openedBy: 'p-hq-other',
    openedAt: '2026-12-15T09:00:00Z',
    decidedBy: null,
    decidedAt: null,
    decisionReasonCode: null,
    fundingCheckId: null,
    renewalVersionId: null,
    rowVersion: 1,
    items: [],
  },
});

const seedExit = (): ExitCase => ({
  tenantId: TENANT_ID,
  id: '00000000-0000-4000-8000-000000000e01',
  teachOutPlanId: PLAN_ID,
  successorTenantId: '00000000-0000-4000-8000-000000000099',
  openedBy: 'p-hq-other',
  openedAt: '2026-12-18T09:00:00Z',
  accessRemovedBy: null,
  accessRemovedAt: null,
  studentsMovedBy: null,
  studentsMovedAt: null,
  rowVersion: 1,
  blockers: [],
  refunds: { refundsInFlight: 0, paymentsPending: 0, payments: [], paymentsTruncated: false },
});

const seedOffboarding = (): Offboarding => ({
  tenantId: TENANT_ID,
  id: '00000000-0000-4000-8000-00000000ob01',
  status: 'open',
  openedBy: 'p-hq-other',
  openedAt: '2026-12-18T09:00:00Z',
  identitiesCheckedBy: 'p-hq-other',
  identitiesCheckedAt: '2026-12-19T09:00:00Z',
  domainsRevokedBy: null,
  domainsRevokedAt: null,
  integrationsDisabledBy: null,
  integrationsDisabledAt: null,
  localCopiesDeletedBy: null,
  localCopiesDeletedAt: null,
  exportId: null,
  submittedBy: null,
  submittedAt: null,
  reviewedBy: null,
  reviewedAt: null,
  rowVersion: 1,
  evidence: [],
});

let renewal = seedRenewal();
let exitCase = seedExit();
let offboarding = seedOffboarding();
let replies = new Map<string, unknown>();
let once = createOnce(replies);

/** Resets renewal, exit and offboarding mock state. */
export const resetHqRenewalExitStore = () => {
  renewal = seedRenewal();
  exitCase = seedExit();
  offboarding = seedOffboarding();
  replies = new Map();
  once = createOnce(replies);
};

/** Renewal, exit and offboarding mock handlers. */
export const hqRenewalExitMockApi: Pick<
  Api,
  | 'franchiseRenewal'
  | 'openRenewalCase'
  | 'createRemediationItem'
  | 'submitRemediationEvidence'
  | 'decideRemediationItem'
  | 'decideFranchiseRenewal'
  | 'franchiseExitCase'
  | 'runExitStep'
  | 'tenantOffboarding'
  | 'tenantOffboardingForReview'
  | 'runOffboardingStep'
  | 'requestOffboardingExport'
> = {
  franchiseRenewal: async (viewer) => {
    inHq(viewer);
    allow(viewer, 'franchise.renewal.manage');
    return copy(renewal);
  },
  openRenewalCase: (viewer, _tenantId, key) =>
    once(key, () => {
      inHq(viewer);
      allow(viewer, 'franchise.renewal.manage');
      if (!renewal.case) {
        renewal.case = {
          id: '00000000-0000-4000-8000-000000000r02',
          agreementVersionId: AV_ID,
          status: 'open',
          openedBy: viewer.personId,
          openedAt: now(),
          decidedBy: null,
          decidedAt: null,
          decisionReasonCode: null,
          fundingCheckId: null,
          renewalVersionId: null,
          rowVersion: 1,
          items: [],
        };
      }
      return renewal;
    }),
  createRemediationItem: (viewer, _tenantId, body, key) =>
    once(key, () => {
      inHq(viewer);
      allow(viewer, 'franchise.renewal.manage');
      if (!renewal.case) throw conflict();
      renewal.case.items.push({
        id: `00000000-0000-4000-8000-${String(700 + renewal.case.items.length + 1).padStart(12, '0')}`,
        category: body.category,
        description: body.description,
        assignedTo: 'hq',
        ownerPersonId: body.ownerPersonId,
        dueOn: body.dueOn,
        status: 'open',
        overdue: false,
        escalatedAt: null,
        closedBy: null,
        closedAt: null,
        closeEvidenceId: null,
        createdBy: viewer.personId,
        createdAt: now(),
        rowVersion: 1,
        evidence: [],
      });
      return renewal;
    }),
  submitRemediationEvidence: (viewer, _tenantId, itemId, body, key) =>
    once(key, () => {
      inHq(viewer);
      allow(viewer, 'franchise.renewal.manage');
      const item = renewal.case?.items.find((i) => i.id === itemId);
      if (!item) throw notFound();
      item.evidence.unshift({
        id: `00000000-0000-4000-8000-${String(800 + item.evidence.length + 1).padStart(12, '0')}`,
        fileId: body.fileId,
        submittedBy: viewer.personId,
        submittedAt: now(),
      });
      item.status = 'evidence_submitted';
      item.rowVersion += 1;
      return renewal;
    }),
  decideRemediationItem: (viewer, _tenantId, itemId, body, key) =>
    once(key, () => {
      inHq(viewer);
      allow(viewer, 'franchise.renewal.manage');
      const item = renewal.case?.items.find((i) => i.id === itemId);
      if (!item) throw notFound();
      item.status = body.outcome === 'accepted' ? 'closed' : 'open';
      item.closedBy = viewer.personId;
      item.closedAt = now();
      item.rowVersion += 1;
      return renewal;
    }),
  decideFranchiseRenewal: (viewer, _tenantId, body, key) =>
    once(key, () => {
      inHq(viewer);
      allow(viewer, 'franchise.renewal.manage');
      if (renewal.case) {
        renewal.case.status = body.decision === 'renew' ? 'renewed' : 'not_renewed';
        renewal.case.decidedBy = viewer.personId;
        renewal.case.decidedAt = now();
      }
      return renewal;
    }),
  franchiseExitCase: async (viewer) => {
    inHq(viewer);
    allow(viewer, 'franchise.exit.approve');
    return copy(exitCase);
  },
  runExitStep: (viewer, _tenantId, step, key) =>
    once(key, () => {
      inHq(viewer);
      allow(viewer, 'franchise.exit.approve');
      if (step === 'remove-access') {
        exitCase.accessRemovedAt = now();
        exitCase.accessRemovedBy = viewer.personId;
      }
      if (step === 'move-students') {
        exitCase.studentsMovedAt = now();
        exitCase.studentsMovedBy = viewer.personId;
      }
      exitCase.rowVersion += 1;
      return { exitCase, changed: 1 };
    }),
  tenantOffboarding: async (viewer) => {
    inHq(viewer);
    allow(viewer, 'core.tenant.offboard');
    return copy(offboarding);
  },
  tenantOffboardingForReview: async (viewer) => {
    inHq(viewer);
    allow(viewer, 'core.offboarding.review');
    return copy(offboarding);
  },
  runOffboardingStep: (viewer, _tenantId, step, key) =>
    once(key, () => {
      inHq(viewer);
      if (step === 'review') {
        allow(viewer, 'core.offboarding.review');
        if (offboarding.submittedBy === viewer.personId) throw notOwn();
        offboarding.status = 'closed';
        offboarding.reviewedBy = viewer.personId;
        offboarding.reviewedAt = now();
        offboarding.rowVersion += 1;
        return offboarding;
      }
      if (step === 'submit') {
        allow(viewer, 'core.tenant.offboard');
        offboarding.status = 'submitted';
        offboarding.submittedBy = viewer.personId;
        offboarding.submittedAt = now();
        offboarding.rowVersion += 1;
        return offboarding;
      }
      allow(viewer, 'core.tenant.offboard');
      const ts = now();
      if (step === 'identities') offboarding.identitiesCheckedAt = ts;
      if (step === 'domains') offboarding.domainsRevokedAt = ts;
      if (step === 'integrations') offboarding.integrationsDisabledAt = ts;
      if (step === 'local-copies') offboarding.localCopiesDeletedAt = ts;
      offboarding.rowVersion += 1;
      return { offboarding, changed: 1 };
    }),
  requestOffboardingExport: (viewer, _tenantId, _body, key) =>
    once(key, () => {
      inHq(viewer);
      allow(viewer, 'core.tenant.offboard');
      offboarding.exportId = PLAN_ID;
      offboarding.rowVersion += 1;
      return offboarding;
    }),
};
