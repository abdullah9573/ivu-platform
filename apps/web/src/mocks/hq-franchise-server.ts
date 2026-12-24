/**
 * Preview backend for HQ franchise applications, agreements, territory rights,
 * onboarding/lifecycle, renewals and exits (Milestone 1 tasks 19, 20, 42 and 62).
 * Never part of a production build.
 */
import type {
  AgreementVersion,
  DueDiligenceCheckType,
  FranchiseApplicationSummary,
} from '@ivu/contracts';
import type * as hq from '@/features/hq/model';
import type { Api, Viewer } from '@/lib/api';
import { ApiError } from '@/lib/errors';
import * as data from './hq-franchise-data';
import {
  allow,
  conflict,
  copy,
  createOnce,
  find,
  inHq,
  notFound,
  notOwn,
  now,
  page,
} from './hq-helpers';

let store = structuredClone({
  franchiseApplications: data.franchiseApplications,
  franchiseAgreements: data.franchiseAgreements,
  agreementVersions: data.agreementVersions,
  renewalCases: data.renewalCases,
  exitCases: data.exitCases,
});
let replies = new Map<string, unknown>();
let lifecycles = new Map<string, hq.FranchiseLifecycle>();
let once = createOnce(replies);

/** Tests call this so one test's changes do not leak into the next. */
export const resetHqFranchiseStore = () => {
  store = structuredClone({
    franchiseApplications: data.franchiseApplications,
    franchiseAgreements: data.franchiseAgreements,
    agreementVersions: data.agreementVersions,
    renewalCases: data.renewalCases,
    exitCases: data.exitCases,
  });
  replies = new Map();
  lifecycles = new Map();
  once = createOnce(replies);
};

const lifecycleView = (lc: hq.FranchiseLifecycle, viewer: Viewer): hq.FranchiseLifecycle => {
  const actions: hq.LifecycleAction[] = [];
  if (
    (lc.status === 'approved' || lc.status === 'onboarding') &&
    viewer.permissions.includes('franchise.lifecycle.activate')
  )
    actions.push('activate');
  if (lc.status === 'active' && viewer.permissions.includes('franchise.lifecycle.suspend'))
    actions.push('suspend');
  if (lc.status === 'suspended' && viewer.permissions.includes('franchise.lifecycle.reinstate'))
    actions.push('reinstate');
  if (lc.status !== 'terminated' && viewer.permissions.includes('franchise.lifecycle.terminate'))
    actions.push('terminate');
  return { ...structuredClone(lc), allowedActions: actions };
};

/** HQ franchise network mock calls (tasks 19, 20, 42 and 62). */
export const hqFranchiseMockApi: Pick<
  Api,
  | 'hqFranchiseApplications'
  | 'hqFranchiseApplication'
  | 'startFranchiseDueDiligence'
  | 'recordFranchiseCheck'
  | 'approveFranchiseApplication'
  | 'rejectFranchiseApplication'
  | 'requestFranchiseInfo'
  | 'franchiseAgreement'
  | 'agreementVersion'
  | 'createAgreementVersion'
  | 'grantTerritoryRight'
  | 'revokeTerritoryRight'
  | 'recordAgreementSignedEvidence'
  | 'approveAgreementVersion'
  | 'withdrawAgreementVersion'
  | 'franchiseLifecycle'
  | 'updateTeachOutPlan'
  | 'approveTeachOutPlan'
  | 'franchiseLifecycleAction'
  | 'renewalCases'
  | 'saveRemediation'
  | 'exitCases'
  | 'requestExitCase'
  | 'approveExitCase'
  | 'toggleOffboardingCheck'
  | 'reviewOffboarding'
  | 'recordExitDrill'
> = {
  hqFranchiseApplications: async (viewer) => {
    inHq(viewer);
    allow(viewer, 'franchise.application.read', 'franchise.application.decide');
    const items: FranchiseApplicationSummary[] = store.franchiseApplications.map((a) => ({
      id: a.id,
      status: a.status,
      legalEntityName: a.legalEntityName,
      countryCode: a.countryCode,
      franchiseModel: a.franchiseModel,
      submittedAt: a.submittedAt,
      createdAt: a.createdAt,
    }));
    return copy(page(items));
  },
  hqFranchiseApplication: async (viewer, id) => {
    inHq(viewer);
    allow(viewer, 'franchise.application.read', 'franchise.application.decide');
    return copy(find(store.franchiseApplications, id));
  },
  startFranchiseDueDiligence: (viewer, id, key) =>
    once(key, () => {
      inHq(viewer);
      allow(viewer, 'franchise.application.read', 'franchise.application.decide');
      const app = find(store.franchiseApplications, id);
      if (app.status !== 'submitted') throw conflict();
      const types: DueDiligenceCheckType[] = ['risk', 'finance', 'legal', 'academic'];
      app.checks = types.map((checkType, idx) => ({
        id: `00000000-0000-4000-8000-${String(900 + idx + store.franchiseApplications.length * 10).padStart(12, '0')}`,
        checkType,
        status: 'pending',
        openedBy: viewer.personId,
        reviewerPersonId: null,
        outcomeReasonCode: null,
        evidenceFileId: null,
        decidedAt: null,
      }));
      app.status = 'due_diligence';
      app.updatedAt = now();
      return app;
    }),
  recordFranchiseCheck: (viewer, id, checkType, body, key) =>
    once(key, () => {
      inHq(viewer);
      allow(viewer, 'franchise.application.read', 'franchise.application.decide');
      const app = find(store.franchiseApplications, id);
      if (app.status !== 'due_diligence') throw conflict();
      const check = app.checks.find((c) => c.checkType === checkType);
      if (!check) throw notFound();
      if (check.status !== 'pending') throw conflict();
      check.status = body.outcome;
      check.reviewerPersonId = viewer.personId;
      check.outcomeReasonCode = body.reasonCode;
      check.evidenceFileId = body.evidenceFileId ?? null;
      check.decidedAt = now();
      app.updatedAt = now();
      return app;
    }),
  approveFranchiseApplication: (viewer, id, body, key) =>
    once(key, () => {
      inHq(viewer);
      allow(viewer, 'franchise.application.decide');
      const app = find(store.franchiseApplications, id);
      if (app.status !== 'due_diligence') throw conflict();
      if (app.checks.length < 4 || app.checks.some((c) => c.status !== 'passed'))
        throw new ApiError(422, 'Every due-diligence check must pass before approval.');
      // Separation of duties (task 19): the decider cannot have opened or reviewed any check.
      if (
        app.checks.some(
          (c) => c.openedBy === viewer.personId || c.reviewerPersonId === viewer.personId,
        )
      )
        throw notOwn();
      app.status = 'approved';
      app.decidedBy = viewer.personId;
      app.decisionReasonCode = body.reasonCode;
      app.decidedAt = now();
      app.createdTenantId = `t-franchise-${app.id.slice(-4)}`;
      app.updatedAt = now();
      store.franchiseAgreements.push({
        id: `00000000-0000-4000-8000-${String(800 + store.franchiseAgreements.length).padStart(12, '0')}`,
        tenantId: app.createdTenantId,
        applicationId: app.id,
        status: 'draft',
        versions: [],
        createdAt: now(),
      });
      return app;
    }),
  rejectFranchiseApplication: (viewer, id, body, key) =>
    once(key, () => {
      inHq(viewer);
      allow(viewer, 'franchise.application.decide');
      const app = find(store.franchiseApplications, id);
      if (app.status !== 'submitted' && app.status !== 'due_diligence') throw conflict();
      if (
        app.checks.some(
          (c) => c.openedBy === viewer.personId || c.reviewerPersonId === viewer.personId,
        )
      )
        throw notOwn();
      app.status = 'rejected';
      app.decidedBy = viewer.personId;
      app.decisionReasonCode = body.reasonCode;
      app.decidedAt = now();
      app.updatedAt = now();
      return app;
    }),
  requestFranchiseInfo: (viewer, id, note, key) =>
    once(key, () => {
      inHq(viewer);
      allow(viewer, 'franchise.application.read', 'franchise.application.decide');
      if (note.trim().length < 10)
        throw new ApiError(
          422,
          'Write a clear question for the applicant (at least 10 characters).',
        );
      const app = find(store.franchiseApplications, id);
      if (app.status !== 'submitted' && app.status !== 'due_diligence') throw conflict();
      app.updatedAt = now();
      return app;
    }),

  franchiseAgreement: async (viewer, tenantId) => {
    inHq(viewer);
    allow(viewer, 'franchise.agreement.approve');
    const ag = store.franchiseAgreements.find((a) => a.tenantId === tenantId);
    if (!ag) throw notFound();
    return copy(ag);
  },
  agreementVersion: async (viewer, tenantId, versionId) => {
    inHq(viewer);
    allow(viewer, 'franchise.agreement.approve');
    const ag = store.franchiseAgreements.find((a) => a.tenantId === tenantId);
    if (!ag) throw notFound();
    const v = store.agreementVersions.find((x) => x.id === versionId && x.agreementId === ag.id);
    if (!v) throw notFound();
    return copy(v);
  },
  createAgreementVersion: (viewer, tenantId, body, key) =>
    once(key, () => {
      inHq(viewer);
      allow(viewer, 'franchise.agreement.approve');
      const ag = store.franchiseAgreements.find((a) => a.tenantId === tenantId);
      if (!ag) throw notFound();
      const versionNo = ag.versions.length + 1;
      const renewalDate = new Date(
        Date.parse(`${body.expiresOn}T00:00:00Z`) - body.renewalNoticeDays * 86_400_000,
      )
        .toISOString()
        .slice(0, 10);
      const created: AgreementVersion = {
        id: `00000000-0000-4000-8000-${String(700 + store.agreementVersions.length + 1).padStart(12, '0')}`,
        agreementId: ag.id,
        versionNo,
        status: 'draft',
        franchiseType: body.franchiseType,
        effectiveFrom: body.effectiveFrom,
        expiresOn: body.expiresOn,
        renewalNoticeDays: body.renewalNoticeDays,
        renewalNoticeOn: renewalDate,
        subFranchisingAllowed: false,
        preparedBy: viewer.personId,
        programs: body.programs.map((p) => ({
          programId: p.programId,
          capacity: p.capacity ?? null,
        })),
        services: body.services,
        territoryRights: [],
        signedEvidence: null,
        approvals: [],
        signedAt: null,
        rowVersion: 1,
        createdAt: now(),
        updatedAt: now(),
      };
      store.agreementVersions.push(created);
      ag.versions.unshift({
        id: created.id,
        versionNo: created.versionNo,
        status: created.status,
        franchiseType: created.franchiseType,
        effectiveFrom: created.effectiveFrom,
        expiresOn: created.expiresOn,
        renewalNoticeOn: created.renewalNoticeOn,
        signedAt: null,
      });
      return created;
    }),
  grantTerritoryRight: (viewer, tenantId, versionId, body, key) =>
    once(key, () => {
      inHq(viewer);
      allow(viewer, 'franchise.agreement.approve');
      const ag = store.franchiseAgreements.find((a) => a.tenantId === tenantId);
      if (!ag) throw notFound();
      const v = store.agreementVersions.find((x) => x.id === versionId && x.agreementId === ag.id);
      if (!v) throw notFound();
      if (v.status !== 'draft') throw conflict();
      v.territoryRights.push({
        id: `00000000-0000-4000-8000-${String(600 + v.territoryRights.length + 1).padStart(12, '0')}`,
        territoryId: body.territoryId,
        countryCode: 'PK',
        areaCode: 'PK-LHE',
        exclusivity: body.exclusivity,
        onlineRecruitmentRule: body.onlineRecruitmentRule ?? 'allowed',
        validFrom: body.validFrom ?? `${v.effectiveFrom}T00:00:00Z`,
        validTo: body.validTo ?? `${v.expiresOn}T23:59:59Z`,
      });
      v.rowVersion += 1;
      v.updatedAt = now();
      return v;
    }),
  revokeTerritoryRight: (viewer, tenantId, versionId, rightId, key) =>
    once(key, () => {
      inHq(viewer);
      allow(viewer, 'franchise.agreement.approve');
      const ag = store.franchiseAgreements.find((a) => a.tenantId === tenantId);
      if (!ag) throw notFound();
      const v = store.agreementVersions.find((x) => x.id === versionId && x.agreementId === ag.id);
      if (!v) throw notFound();
      if (v.status !== 'draft') throw conflict();
      const before = v.territoryRights.length;
      v.territoryRights = v.territoryRights.filter((r) => r.id !== rightId);
      if (v.territoryRights.length === before) throw notFound();
      v.rowVersion += 1;
      v.updatedAt = now();
      return v;
    }),
  recordAgreementSignedEvidence: (viewer, tenantId, versionId, body, key) =>
    once(key, () => {
      inHq(viewer);
      allow(viewer, 'franchise.agreement.approve');
      const ag = store.franchiseAgreements.find((a) => a.tenantId === tenantId);
      if (!ag) throw notFound();
      const v = store.agreementVersions.find((x) => x.id === versionId && x.agreementId === ag.id);
      if (!v) throw notFound();
      if (v.status !== 'draft') throw conflict();
      v.signedEvidence = {
        fileId: body.fileId,
        provider: 's3',
        reference: `agreements/${body.fileId}.pdf`,
        recordedBy: viewer.personId,
        recordedAt: now(),
      };
      v.rowVersion += 1;
      v.updatedAt = now();
      return v;
    }),
  approveAgreementVersion: (viewer, tenantId, versionId, body, key) =>
    once(key, () => {
      inHq(viewer);
      allow(viewer, 'franchise.agreement.approve');
      const ag = store.franchiseAgreements.find((a) => a.tenantId === tenantId);
      if (!ag) throw notFound();
      const v = store.agreementVersions.find((x) => x.id === versionId && x.agreementId === ag.id);
      if (!v) throw notFound();
      if (v.status !== 'draft' || v.rowVersion !== body.rowVersion) throw conflict();
      if (!v.signedEvidence || v.signedEvidence.fileId !== body.signedFileId)
        throw new ApiError(422, 'Record the signed agreement file before approving.');
      if (v.approvals.some((a) => a.approverPersonId === viewer.personId)) throw notOwn();
      v.approvals.push({
        approverPersonId: viewer.personId,
        signedFileId: body.signedFileId,
        reasonCode: body.reasonCode,
        approvedAt: now(),
      });
      if (v.approvals.length >= 2) {
        v.status = 'signed';
        v.signedAt = now();
        ag.status = 'signed';
        const sum = ag.versions.find((s) => s.id === v.id);
        if (sum) {
          sum.status = 'signed';
          sum.signedAt = v.signedAt;
        }
      }
      v.rowVersion += 1;
      v.updatedAt = now();
      return v;
    }),
  withdrawAgreementVersion: (viewer, tenantId, versionId, _body, key) =>
    once(key, () => {
      inHq(viewer);
      allow(viewer, 'franchise.agreement.approve');
      const ag = store.franchiseAgreements.find((a) => a.tenantId === tenantId);
      if (!ag) throw notFound();
      const v = store.agreementVersions.find((x) => x.id === versionId && x.agreementId === ag.id);
      if (!v) throw notFound();
      if (v.status !== 'draft') throw conflict();
      v.status = 'withdrawn';
      v.rowVersion += 1;
      v.updatedAt = now();
      const sum = ag.versions.find((s) => s.id === v.id);
      if (sum) sum.status = 'withdrawn';
      return v;
    }),

  franchiseLifecycle: async (viewer, tenantId) => {
    inHq(viewer);
    allow(viewer, 'franchise.agreement.approve', 'franchise.lifecycle.activate');
    const ag = store.franchiseAgreements.find((a) => a.tenantId === tenantId);
    if (!ag) throw notFound();
    let lc = lifecycles.get(tenantId);
    if (!lc) {
      lc = {
        tenantId,
        status: ag.status === 'signed' ? 'onboarding' : 'approved',
        onboardingChecks: [
          { id: 'ob-1', title: 'Signed franchise agreement on file', done: ag.status === 'signed' },
          { id: 'ob-2', title: 'Initial franchise fee settled', done: true },
          { id: 'ob-3', title: 'Key staff accounts verified', done: true },
        ],
        teachOutPlan: {
          fileId: '00000000-0000-4000-8000-000000000t09',
          funded: true,
          submittedBy: 'p-hq-other',
          approvedBy: null,
          approvedAt: null,
        },
        allowedActions: [],
      };
      lifecycles.set(tenantId, lc);
    }
    return copy(lifecycleView(lc, viewer));
  },
  updateTeachOutPlan: (viewer, tenantId, body, key) =>
    once(key, () => {
      inHq(viewer);
      allow(viewer, 'franchise.agreement.approve', 'franchise.lifecycle.activate');
      const lc = lifecycles.get(tenantId);
      if (!lc) throw notFound();
      if (!body.fileId.trim()) throw new ApiError(422, 'Enter the teach-out plan file ID.');
      lc.teachOutPlan = {
        fileId: body.fileId.trim(),
        funded: body.funded,
        submittedBy: viewer.personId,
        approvedBy: null,
        approvedAt: null,
      };
      return lifecycleView(lc, viewer);
    }),
  approveTeachOutPlan: (viewer, tenantId, key) =>
    once(key, () => {
      inHq(viewer);
      allow(viewer, 'franchise.lifecycle.activate');
      const lc = lifecycles.get(tenantId);
      if (!lc || !lc.teachOutPlan) throw notFound();
      if (!lc.teachOutPlan.funded)
        throw new ApiError(422, 'The teach-out deposit or bank guarantee must be funded first.');
      if (lc.teachOutPlan.submittedBy === viewer.personId) throw notOwn();
      lc.teachOutPlan.approvedBy = viewer.personId;
      lc.teachOutPlan.approvedAt = now();
      return lifecycleView(lc, viewer);
    }),
  franchiseLifecycleAction: (viewer, tenantId, action, reasonCode, key) =>
    once(key, () => {
      inHq(viewer);
      const permMap = {
        activate: 'franchise.lifecycle.activate',
        suspend: 'franchise.lifecycle.suspend',
        reinstate: 'franchise.lifecycle.reinstate',
        terminate: 'franchise.lifecycle.terminate',
      } as const;
      allow(viewer, permMap[action]);
      const lc = lifecycles.get(tenantId);
      if (!lc) throw notFound();
      if (!reasonCode.trim()) throw new ApiError(422, 'Choose a reason code.');
      if (action === 'activate') {
        if (!lc.teachOutPlan?.approvedBy || !lc.teachOutPlan.funded)
          throw new ApiError(
            422,
            'An approved, funded teach-out plan is required before activation.',
          );
        lc.status = 'active';
      } else if (action === 'suspend') {
        if (lc.status !== 'active') throw conflict();
        lc.status = 'suspended';
      } else if (action === 'reinstate') {
        if (lc.status !== 'suspended') throw conflict();
        lc.status = 'active';
      } else if (action === 'terminate') {
        if (lc.status === 'terminated') throw conflict();
        lc.status = 'terminated';
      }
      return lifecycleView(lc, viewer);
    }),

  renewalCases: async (viewer) => {
    inHq(viewer);
    allow(viewer, 'franchise.renewal.manage', 'franchise.contract.read');
    return copy(store.renewalCases);
  },
  saveRemediation: (viewer, id, note, key) =>
    once(key, () => {
      inHq(viewer);
      allow(viewer, 'franchise.renewal.manage');
      if (!note.trim()) throw new ApiError(422, 'Write the remediation note.');
      const item = find(store.renewalCases, id);
      item.remediationNote = note.trim();
      item.status = 'remediation_open';
      item.updatedAt = now();
      return item;
    }),
  exitCases: async (viewer) => {
    inHq(viewer);
    allow(viewer, 'franchise.exit.approve', 'core.tenant.offboard', 'core.offboarding.review');
    return copy(store.exitCases);
  },
  requestExitCase: (viewer, body, key) =>
    once(key, () => {
      inHq(viewer);
      allow(viewer, 'core.tenant.offboard', 'franchise.exit.approve');
      if (!body.tenantId.trim() || !body.reason.trim())
        throw new ApiError(422, 'Enter the franchise tenant and reason.');
      const created: hq.ExitCase = {
        id: `ex-${store.exitCases.length + 1}`,
        tenantId: body.tenantId.trim(),
        franchiseName: body.tenantId.trim(),
        reason: body.reason.trim(),
        status: 'pending_approval',
        requestedBy: viewer.personId,
        approvedBy: null,
        checklist: [
          { id: 'chk-1', title: 'Student teach-out transfers confirmed', done: false },
          { id: 'chk-2', title: 'Final royalty settlement reconciled', done: false },
          { id: 'chk-3', title: 'Staff access and brand assets revoked', done: false },
        ],
        independentReviewBy: null,
        drillRecordedAt: null,
      };
      store.exitCases.unshift(created);
      return created;
    }),
  approveExitCase: (viewer, id, key) =>
    once(key, () => {
      inHq(viewer);
      allow(viewer, 'franchise.exit.approve');
      const item = find(store.exitCases, id);
      if (item.status !== 'pending_approval') throw conflict();
      if (item.requestedBy === viewer.personId) throw notOwn();
      item.approvedBy = viewer.personId;
      item.status = 'offboarding';
      return item;
    }),
  toggleOffboardingCheck: (viewer, exitId, checkId, key) =>
    once(key, () => {
      inHq(viewer);
      allow(viewer, 'core.tenant.offboard');
      const item = find(store.exitCases, exitId);
      const chk = item.checklist.find((c) => c.id === checkId);
      if (!chk) throw notFound();
      chk.done = !chk.done;
      return item;
    }),
  reviewOffboarding: (viewer, exitId, key) =>
    once(key, () => {
      inHq(viewer);
      allow(viewer, 'core.offboarding.review');
      const item = find(store.exitCases, exitId);
      if (item.checklist.some((c) => !c.done))
        throw new ApiError(422, 'Complete every offboarding check before independent review.');
      if (item.requestedBy === viewer.personId) throw notOwn();
      item.independentReviewBy = viewer.personId;
      item.status = 'closed';
      return item;
    }),
  recordExitDrill: (viewer, exitId, key) =>
    once(key, () => {
      inHq(viewer);
      allow(viewer, 'core.tenant.offboard', 'core.offboarding.review');
      const item = find(store.exitCases, exitId);
      item.drillRecordedAt = now();
      return item;
    }),
};
