/**
 * Preview backend for franchise onboarding, teach-out plans and two-person
 * lifecycle changes (Milestone 1 task 21). Never part of a production build.
 */
import type { Onboarding, TeachOutPlan, TenantStatus, TenantStatusChange } from '@ivu/contracts';
import type { Api } from '@/lib/api';
import { ApiError } from '@/lib/errors';
import { allow, conflict, copy, createOnce, inHq, notFound, notOwn, now } from './hq-helpers';
import { hqRenewalExitMockApi, resetHqRenewalExitStore } from './hq-renewal-exit-server';

const TENANT_ID = '00000000-0000-4000-8000-000000000001';
const PLAN_ID = '00000000-0000-4000-8000-000000000p01';
const FILE_ID = '00000000-0000-4000-8000-000000000f09';

const seedOnboarding = (): Onboarding => ({
  tenantId: TENANT_ID,
  tenantStatus: 'onboarding',
  tasks: [
    {
      code: 'staff_identities',
      status: 'done',
      evidenceFileId: null,
      reasonCode: null,
      recordedBy: 'p-hq-other',
      recordedAt: '2026-12-10T09:00:00Z',
    },
    {
      code: 'staff_training',
      status: 'open',
      evidenceFileId: null,
      reasonCode: null,
      recordedBy: null,
      recordedAt: null,
    },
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

let onboarding = seedOnboarding();
let changes = new Map<string, TenantStatusChange>();
let replies = new Map<string, unknown>();
let once = createOnce(replies);

/** Resets onboarding, lifecycle, renewal, exit and offboarding mock state. */
export const resetHqLifecycleStore = () => {
  onboarding = seedOnboarding();
  changes = new Map();
  replies = new Map();
  once = createOnce(replies);
  resetHqRenewalExitStore();
};

/** Onboarding, teach-out, lifecycle, renewal, exit and offboarding mock handlers. */
export const hqLifecycleMockApi: Pick<
  Api,
  | 'franchiseOnboarding'
  | 'activationReadiness'
  | 'createTeachOutPlan'
  | 'approveTeachOutPlan'
  | 'requestLifecycleChange'
  | 'readLifecycleChange'
  | 'decideLifecycleChange'
  | 'reviewSuspension'
> &
  typeof hqRenewalExitMockApi = {
  franchiseOnboarding: async (viewer) => {
    inHq(viewer);
    allow(viewer, 'franchise.lifecycle.activate');
    return copy(onboarding);
  },
  activationReadiness: async (viewer) => {
    inHq(viewer);
    allow(viewer, 'franchise.lifecycle.activate');
    return copy({
      tenantId: TENANT_ID,
      tenantStatus: onboarding.tenantStatus,
      contractBlockers: [],
      activationBlockers: onboarding.activationBlockers,
    });
  },
  createTeachOutPlan: (viewer, _tenantId, body, key) =>
    once(key, () => {
      inHq(viewer);
      allow(viewer, 'franchise.lifecycle.activate');
      if (!body.planFileId.trim()) throw new ApiError(422, 'Upload or enter a valid plan file.');
      const base = onboarding.teachOutPlans[0]!;
      const next: TeachOutPlan = {
        ...base,
        id: `00000000-0000-4000-8000-${String(400 + (Date.now() % 500)).padStart(12, '0')}`,
        versionNo: base.versionNo + 1,
        planFileId: body.planFileId.trim(),
        status: 'draft',
        preparedBy: viewer.personId,
        approvedBy: null,
        approvedAt: null,
        rowVersion: base.rowVersion + 1,
        createdAt: now(),
      };
      onboarding.teachOutPlans.unshift(next);
      return next;
    }),
  approveTeachOutPlan: (viewer, _tenantId, planId, body, key) =>
    once(key, () => {
      inHq(viewer);
      allow(viewer, 'franchise.lifecycle.activate');
      const plan = onboarding.teachOutPlans.find((p) => p.id === planId);
      if (!plan || plan.rowVersion !== body.rowVersion) throw conflict();
      if (plan.preparedBy === viewer.personId) throw notOwn();
      plan.status = 'approved';
      plan.approvedBy = viewer.personId;
      plan.approvedAt = now();
      plan.rowVersion += 1;
      onboarding.activationBlockers = onboarding.activationBlockers.filter(
        (b) => b !== 'franchise.activation_teach_out_unapproved',
      );
      return plan;
    }),
  requestLifecycleChange: (viewer, tenantId, action, reasonCode, key) =>
    once(key, () => {
      inHq(viewer);
      allow(
        viewer,
        (
          {
            activate: 'franchise.lifecycle.activate',
            suspend: 'franchise.lifecycle.suspend',
            reinstate: 'franchise.lifecycle.reinstate',
            terminate: 'franchise.lifecycle.terminate',
          } as const
        )[action],
      );
      const id = `00000000-0000-4000-8000-${String(500 + changes.size + 1).padStart(12, '0')}`;
      const toStatus: TenantStatus =
        action === 'suspend' ? 'suspended' : action === 'terminate' ? 'terminated' : 'active';
      const isSuspend = action === 'suspend';
      if (isSuspend) onboarding.tenantStatus = 'suspended';
      const rec: TenantStatusChange = {
        id,
        tenantId,
        fromStatus: onboarding.tenantStatus as TenantStatus,
        toStatus,
        approval: isSuspend ? 'single_reviewed' : 'two_person',
        state: isSuspend ? 'applied' : 'pending',
        reasonCode,
        requestedBy: viewer.personId,
        requestedAt: now(),
        expiresAt: isSuspend ? null : now(),
        decidedBy: null,
        decidedAt: null,
        appliedAt: isSuspend ? now() : null,
        reviewState: isSuspend ? 'pending' : null,
        reviewedBy: null,
        reviewedAt: null,
      };
      changes.set(id, rec);
      return rec;
    }),
  readLifecycleChange: async (viewer, _tenantId, changeId) => {
    inHq(viewer);
    allow(viewer, 'franchise.lifecycle.activate');
    const rec = changes.get(changeId);
    if (!rec) throw notFound();
    return copy(rec);
  },
  decideLifecycleChange: (viewer, _tenantId, action, changeId, decision, _reasonCode, key) =>
    once(key, () => {
      inHq(viewer);
      allow(
        viewer,
        'franchise.lifecycle.activate',
        'franchise.lifecycle.reinstate',
        'franchise.lifecycle.terminate',
      );
      const rec = changes.get(changeId);
      if (!rec || rec.state !== 'pending') throw conflict();
      if (rec.requestedBy === viewer.personId) throw notOwn();
      rec.state = decision === 'approve' ? 'applied' : 'rejected';
      rec.decidedBy = viewer.personId;
      rec.decidedAt = now();
      if (decision === 'approve') {
        rec.appliedAt = now();
        onboarding.tenantStatus = action === 'terminate' ? 'terminated' : 'active';
      }
      return rec;
    }),
  reviewSuspension: (viewer, _tenantId, changeId, body, key) =>
    once(key, () => {
      inHq(viewer);
      allow(viewer, 'franchise.lifecycle.suspend');
      const rec = changes.get(changeId);
      if (!rec || rec.reviewState !== 'pending') throw conflict();
      if (rec.requestedBy === viewer.personId) throw notOwn();
      rec.reviewState = body.outcome;
      rec.reviewedBy = viewer.personId;
      rec.reviewedAt = now();
      if (body.outcome === 'overturned') onboarding.tenantStatus = 'active';
      return rec;
    }),
  ...hqRenewalExitMockApi,
};
