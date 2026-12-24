/**
 * Preview backend for franchise onboarding, teach-out plans, two-person lifecycle
 * changes, renewal, exit and offboarding (Milestone 1 tasks 21, 50, 51 and 52).
 * Never part of a production build.
 */
import type { ExitCase, FranchiseRenewal, Offboarding, Onboarding, TeachOutPlan } from '@ivu/contracts';
import type { Api } from '@/lib/api';
import { ApiError } from '@/lib/errors';
import { allow, conflict, copy, createOnce, inHq, notOwn, now } from './hq-helpers';

const TENANT_ID = '00000000-0000-4000-8000-000000000001';
const PLAN_ID = '00000000-0000-4000-8000-000000000p01';
const FILE_ID = '00000000-0000-4000-8000-000000000f09';
const AV_ID = '00000000-0000-4000-8000-00000000av01';

const seedOnboarding = (): Onboarding => ({
  tenantId: TENANT_ID,
  tenantStatus: 'onboarding',
  tasks: [
    { code: 'staff_identities', status: 'done', evidenceFileId: null, reasonCode: null, recordedBy: 'p-hq-other', recordedAt: '2026-12-10T09:00:00Z' },
    { code: 'staff_training', status: 'open', evidenceFileId: null, reasonCode: null, recordedBy: null, recordedAt: null },
  ],
  domains: [],
  teachOutPlans: [
    {
      id: PLAN_ID,
      versionNo: 1,
      successorTenantId: '00000000-0000-4000-8000-000000000099',
      planFileId: FILE_ID,
      status: 'draft',
      preparedBy: 'p-hq-other',
      approvedBy: null,
      approvedAt: null,
      rowVersion: 1,
      createdAt: '2026-12-12T09:00:00Z',
      fundingChecks: [],
    },
  ],
  funded: false,
  openRechecks: [],
  activationBlockers: ['franchise.activation_teach_out_unapproved'],
});

const seedRenewal = (): FranchiseRenewal => ({
  tenantId: TENANT_ID,
  tenantStatus: 'active',
  currentVersion: { id: AV_ID, versionNo: 1, effectiveFrom: '2026-09-01', expiresOn: '2027-06-30', renewalNoticeOn: '2027-01-01', expired: false },
  reminders: [{ id: '00000000-0000-4000-8000-00000000rm01', agreementVersionId: AV_ID, milestone: 'notice', dueOn: '2027-01-01', sentAt: '2026-12-15T09:00:00Z' }],
  case: { id: '00000000-0000-4000-8000-000000000r01', agreementVersionId: AV_ID, status: 'open', openedBy: 'p-hq-other', openedAt: '2026-12-15T09:00:00Z', decidedBy: null, decidedAt: null, decisionReasonCode: null, fundingCheckId: null, renewalVersionId: null, rowVersion: 1, items: [] },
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

let onboarding = seedOnboarding();
let renewal = seedRenewal();
let exitCase = seedExit();
let offboarding = seedOffboarding();
let changes = new Map<string, { changeId: string; status: 'pending' | 'approved' | 'rejected'; requestedBy: string }>();
let replies = new Map<string, unknown>();
let once = createOnce(replies);

/** Resets onboarding, lifecycle, renewal, exit and offboarding mock state. */
export const resetHqLifecycleStore = () => {
  onboarding = seedOnboarding();
  renewal = seedRenewal();
  exitCase = seedExit();
  offboarding = seedOffboarding();
  changes = new Map();
  replies = new Map();
  once = createOnce(replies);
};

/** Onboarding, teach-out, lifecycle, renewal, exit and offboarding mock handlers. */
export const hqLifecycleMockApi: Pick<
  Api,
  | 'franchiseOnboarding' | 'activationReadiness' | 'createTeachOutPlan' | 'approveTeachOutPlan'
  | 'requestLifecycleChange' | 'decideLifecycleChange' | 'franchiseRenewal' | 'decideFranchiseRenewal'
  | 'franchiseExitCase' | 'runExitStep' | 'tenantOffboarding' | 'runOffboardingStep'
> = {
  franchiseOnboarding: async (viewer) => { inHq(viewer); allow(viewer, 'franchise.agreement.approve', 'franchise.lifecycle.activate'); return copy(onboarding); },
  activationReadiness: async (viewer) => { inHq(viewer); allow(viewer, 'franchise.lifecycle.activate'); return copy({ tenantId: TENANT_ID, tenantStatus: onboarding.tenantStatus, contractBlockers: [], activationBlockers: onboarding.activationBlockers }); },
  createTeachOutPlan: (viewer, _tenantId, body, key) => once(key, () => {
    inHq(viewer); allow(viewer, 'franchise.agreement.approve', 'franchise.lifecycle.activate');
    if (!body.fileId.trim()) throw new ApiError(422, 'Upload or enter a valid plan file.');
    const base = onboarding.teachOutPlans[0]!;
    const next: TeachOutPlan = { ...base, id: `00000000-0000-4000-8000-${String(400 + (Date.now() % 500)).padStart(12, '0')}`, versionNo: base.versionNo + 1, planFileId: body.fileId.trim(), status: 'draft', preparedBy: viewer.personId, approvedBy: null, approvedAt: null, rowVersion: base.rowVersion + 1, createdAt: now() };
    onboarding.teachOutPlans.unshift(next);
    return next;
  }),
  approveTeachOutPlan: (viewer, _tenantId, planId, body, key) => once(key, () => {
    inHq(viewer); allow(viewer, 'franchise.lifecycle.activate');
    const plan = onboarding.teachOutPlans.find((p) => p.id === planId);
    if (!plan || plan.rowVersion !== body.rowVersion) throw conflict();
    if (plan.preparedBy === viewer.personId) throw notOwn();
    plan.status = 'approved'; plan.approvedBy = viewer.personId; plan.approvedAt = now(); plan.rowVersion += 1;
    onboarding.activationBlockers = onboarding.activationBlockers.filter((b) => b !== 'franchise.activation_teach_out_unapproved');
    return plan;
  }),
  requestLifecycleChange: (viewer, _tenantId, action, _reasonCode, key) => once(key, () => {
    inHq(viewer);
    allow(viewer, ({ activate: 'franchise.lifecycle.activate', suspend: 'franchise.lifecycle.suspend', reinstate: 'franchise.lifecycle.reinstate', terminate: 'franchise.lifecycle.terminate' } as const)[action]);
    const changeId = `00000000-0000-4000-8000-${String(500 + changes.size + 1).padStart(12, '0')}`;
    const rec = { changeId, status: 'pending' as const, requestedBy: viewer.personId };
    changes.set(changeId, rec);
    return rec;
  }),
  decideLifecycleChange: (viewer, _tenantId, action, changeId, decision, key) => once(key, () => {
    inHq(viewer); allow(viewer, 'franchise.lifecycle.activate', 'franchise.lifecycle.suspend', 'franchise.lifecycle.terminate');
    const rec = changes.get(changeId);
    if (!rec || rec.status !== 'pending') throw conflict();
    if (rec.requestedBy === viewer.personId) throw notOwn();
    rec.status = decision === 'approve' ? 'approved' : 'rejected';
    if (decision === 'approve') onboarding.tenantStatus = action === 'suspend' ? 'suspended' : action === 'terminate' ? 'terminated' : 'active';
    return rec;
  }),
  franchiseRenewal: async (viewer) => { inHq(viewer); allow(viewer, 'franchise.renewal.manage', 'franchise.contract.read'); return copy(renewal); },
  decideFranchiseRenewal: (viewer, _tenantId, body, key) => once(key, () => {
    inHq(viewer); allow(viewer, 'franchise.renewal.manage');
    if (renewal.case) { renewal.case.status = body.decision === 'renew' ? 'renewed' : 'not_renewed'; renewal.case.decidedBy = viewer.personId; renewal.case.decidedAt = now(); }
    return renewal;
  }),
  franchiseExitCase: async (viewer) => { inHq(viewer); allow(viewer, 'franchise.exit.approve', 'core.tenant.offboard', 'core.offboarding.review'); return copy(exitCase); },
  runExitStep: (viewer, _tenantId, step, key) => once(key, () => {
    inHq(viewer); allow(viewer, 'franchise.exit.approve', 'core.tenant.offboard');
    if (step === 'remove-access') { exitCase.accessRemovedAt = now(); exitCase.accessRemovedBy = viewer.personId; }
    if (step === 'move-students') { exitCase.studentsMovedAt = now(); exitCase.studentsMovedBy = viewer.personId; }
    return exitCase;
  }),
  tenantOffboarding: async (viewer) => { inHq(viewer); allow(viewer, 'core.tenant.offboard', 'core.offboarding.review'); return copy(offboarding); },
  runOffboardingStep: (viewer, _tenantId, step, key) => once(key, () => {
    inHq(viewer);
    if (step === 'review') { allow(viewer, 'core.offboarding.review'); if (offboarding.submittedBy === viewer.personId) throw notOwn(); offboarding.status = 'closed'; offboarding.reviewedBy = viewer.personId; offboarding.reviewedAt = now(); }
    else if (step === 'submit') { allow(viewer, 'core.tenant.offboard'); offboarding.status = 'submitted'; offboarding.submittedBy = viewer.personId; offboarding.submittedAt = now(); }
    else { allow(viewer, 'core.tenant.offboard'); const ts = now(); if (step === 'domains') offboarding.domainsRevokedAt = ts; if (step === 'integrations') offboarding.integrationsDisabledAt = ts; if (step === 'local-copies') offboarding.localCopiesDeletedAt = ts; if (step === 'export') offboarding.exportId = PLAN_ID; }
    offboarding.rowVersion += 1;
    return offboarding;
  }),
};
