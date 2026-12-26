/**
 * Preview backend for HQ franchise applications and due diligence (task 19).
 * Never part of a production build.
 */
import type { DueDiligenceCheckType, FranchiseApplicationSummary } from '@ivu/contracts';
import type { Api } from '@/lib/api';
import { ApiError } from '@/lib/errors';
import { franchiseApplications as seedApps } from './hq-franchise-data';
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

let applications = structuredClone(seedApps);
let replies = new Map<string, unknown>();
let once = createOnce(replies);

/** Resets the franchise applications mock store between tests. */
export const resetHqApplicationsStore = () => {
  applications = structuredClone(seedApps);
  replies = new Map();
  once = createOnce(replies);
};

/** HQ franchise applications mock handlers (task 19). */
export const hqApplicationsMockApi: Pick<
  Api,
  | 'hqFranchiseApplications'
  | 'hqFranchiseApplication'
  | 'startFranchiseDueDiligence'
  | 'recordFranchiseCheck'
  | 'approveFranchiseApplication'
  | 'rejectFranchiseApplication'
> = {
  hqFranchiseApplications: async (viewer, _cursor, status) => {
    inHq(viewer);
    allow(viewer, 'franchise.application.read', 'franchise.application.decide');
    const chosen = status ? applications.filter((a) => a.status === status) : applications;
    const items: FranchiseApplicationSummary[] = chosen.map((a) => ({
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
    return copy(find(applications, id));
  },
  startFranchiseDueDiligence: (viewer, id, key) =>
    once(key, () => {
      inHq(viewer);
      allow(viewer, 'franchise.due_diligence.record');
      const app = find(applications, id);
      if (app.status !== 'submitted') throw conflict();
      const types: DueDiligenceCheckType[] = ['risk', 'finance', 'legal', 'academic'];
      app.checks = types.map((checkType, idx) => ({
        id: `00000000-0000-4000-8000-${String(900 + idx).padStart(12, '0')}`,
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
      allow(viewer, 'franchise.due_diligence.record');
      const app = find(applications, id);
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
      const app = find(applications, id);
      if (app.status !== 'due_diligence') throw conflict();
      if (app.checks.length < 4 || app.checks.some((c) => c.status !== 'passed'))
        throw new ApiError(422, 'Every due-diligence check must pass before approval.');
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
      return app;
    }),
  rejectFranchiseApplication: (viewer, id, body, key) =>
    once(key, () => {
      inHq(viewer);
      allow(viewer, 'franchise.application.decide');
      const app = find(applications, id);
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
};
