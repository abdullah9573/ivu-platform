/**
 * The preview backend of the headquarters operations screens (Milestone 1 task 43). It applies the
 * rules the real API must apply, so the screens never decide them: the permission, the status, the
 * two-person rule (never the requester, never the person the request is about) and idempotent
 * retries. Never part of a production build (server.ts, check-no-mocks.mjs).
 */
import type {
  AgreementVersion,
  DueDiligenceCheckType,
  FranchiseApplicationSummary,
} from '@ivu/contracts';
import type * as hq from '@/features/hq/model';
import type { Api, Viewer } from '@/lib/api';
import { ApiError, FRIENDLY } from '@/lib/errors';
import * as data from './hq-data';
import { resetHqFranchiseStore } from './hq-franchise-server';
import { resetHqServicesStore } from './hq-services-server';

const delay = <T>(v: T, ms = 100) => new Promise<T>((r) => setTimeout(() => r(v), ms));
const copy = <T>(v: T) => delay(structuredClone(v));

const forbidden = () => new ApiError(403, FRIENDLY[403] ?? 'You cannot do this.');
const conflict = () => new ApiError(409, FRIENDLY[409] ?? 'This changed. Try again.');
const notFound = () => new ApiError(404, 'We could not find this.');
const notOwn = () =>
  new ApiError(403, 'You asked for this, so another authorised person must decide it.');

/** Refuses unless the viewer holds one of the codes. */
const allow = (viewer: Viewer, ...codes: string[]) => {
  if (!codes.some((c) => viewer.permissions.includes(c))) throw forbidden();
};

/** The preview's view of the HQ tenant: the session's tenant must be the HQ tenant (TEN-01). */
const inHq = (viewer: Viewer) => {
  if (viewer.tenantId !== data.HQ_TENANT) throw notFound();
};

let store = structuredClone({
  memberships: data.memberships,
  roleGrants: data.roleGrants,
  removals: data.removals,
  exceptions: data.exceptions,
  duplicates: data.duplicates,
  intakes: data.intakes,
  catalogEntries: data.catalogEntries,
  feeVersions: data.feeVersions,
  reconciliation: data.reconciliation,
  franchiseApplications: data.franchiseApplications,
  franchiseAgreements: data.franchiseAgreements,
  agreementVersions: data.agreementVersions,
  dsrQueue: data.dsrQueue,
  legalHolds: data.legalHolds,
  accessReviews: data.accessReviews,
  safeguardingCases: data.safeguardingCases,
  renewalCases: data.renewalCases,
  exitCases: data.exitCases,
  equivalenceCases: data.equivalenceCases,
  letterRequests: data.letterRequests,
});
/** Answers already given, by idempotency key: a retry gets the same answer and changes nothing. */
let replies = new Map<string, unknown>();
let lifecycles = new Map<string, hq.FranchiseLifecycle>();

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

/** Tests call this so one test's changes do not leak into the next. */
export const resetHqMockStore = () => {
  store = structuredClone({
    memberships: data.memberships,
    roleGrants: data.roleGrants,
    removals: data.removals,
    exceptions: data.exceptions,
    duplicates: data.duplicates,
    intakes: data.intakes,
    catalogEntries: data.catalogEntries,
    feeVersions: data.feeVersions,
    reconciliation: data.reconciliation,
    franchiseApplications: data.franchiseApplications,
    franchiseAgreements: data.franchiseAgreements,
    agreementVersions: data.agreementVersions,
    dsrQueue: data.dsrQueue,
    legalHolds: data.legalHolds,
    accessReviews: data.accessReviews,
    safeguardingCases: data.safeguardingCases,
    renewalCases: data.renewalCases,
    exitCases: data.exitCases,
    equivalenceCases: data.equivalenceCases,
    letterRequests: data.letterRequests,
  });
  replies = new Map();
  lifecycles = new Map();
  resetHqFranchiseStore();
  resetHqServicesStore();
};

/** Runs a command once per idempotency key (CMS-FIN-02, FINF-04). */
async function once<T>(key: string, run: () => T): Promise<T> {
  await delay(null);
  if (replies.has(key)) return structuredClone(replies.get(key) as T);
  const answer = run();
  replies.set(key, structuredClone(answer));
  return structuredClone(answer);
}

const page = <T>(items: T[]): hq.Page<T> => ({ items: structuredClone(items), nextCursor: null });
const now = () => new Date().toISOString();

const find = <T extends { id: string }>(list: T[], id: string): T => {
  const hit = list.find((x) => x.id === id);
  if (!hit) throw notFound();
  return hit;
};

/**
 * A row a franchise owns is decided under its own tenant: the path's tenant must be the row's, and
 * HQ reaches every tenant below it (data model 4.3; anything else answers 404).
 */
const underRowTenant = (viewer: Viewer, pathTenant: string, rowTenant: string) => {
  if (viewer.tenantId !== data.HQ_TENANT || pathTenant !== rowTenant) throw notFound();
};

/** The removal routes act on the HQ tenant only; the server fixes it (task 4). */
const removalCaller = (viewer: Viewer): Viewer => {
  inHq(viewer);
  return viewer;
};

/** The HQ operations calls of the mock server. */
export const hqMockApi: Pick<
  Api,
  | 'hqMemberships'
  | 'hqRoleGrants'
  | 'approveRoleGrant'
  | 'rejectRoleGrant'
  | 'privilegedRemovals'
  | 'requestPrivilegedRemoval'
  | 'decidePrivilegedRemoval'
  | 'eligibilityExceptions'
  | 'decideEligibilityException'
  | 'duplicatePersons'
  | 'decideDuplicatePerson'
  | 'intakes'
  | 'intakeForm'
  | 'createIntake'
  | 'catalogEntries'
  | 'catalogCommand'
  | 'feeScheduleVersions'
  | 'decideFeeScheduleVersion'
  | 'reconciliationQueue'
  | 'matchStatementLine'
  | 'investigateStatementLine'
  | 'hqFranchiseApplications'
  | 'hqFranchiseApplication'
  | 'startFranchiseDueDiligence'
  | 'recordFranchiseCheck'
  | 'approveFranchiseApplication'
  | 'rejectFranchiseApplication'
  | 'franchiseAgreement'
  | 'agreementVersion'
  | 'createAgreementVersion'
  | 'grantTerritoryRight'
  | 'revokeTerritoryRight'
  | 'recordAgreementSignedEvidence'
  | 'approveAgreementVersion'
  | 'withdrawAgreementVersion'
  | 'requestFranchiseInfo'
  | 'franchiseLifecycle'
  | 'updateTeachOutPlan'
  | 'approveTeachOutPlan'
  | 'franchiseLifecycleAction'
  | 'dsrQueue'
  | 'decideDsr'
  | 'legalHolds'
  | 'createLegalHold'
  | 'releaseLegalHold'
  | 'accessReviews'
  | 'decideAccessReview'
  | 'safeguardingQueue'
  | 'reportSafeguarding'
  | 'updateSafeguardingCase'
  | 'renewalCases'
  | 'saveRemediation'
  | 'exitCases'
  | 'requestExitCase'
  | 'approveExitCase'
  | 'toggleOffboardingCheck'
  | 'reviewOffboarding'
  | 'recordExitDrill'
  | 'equivalenceQueue'
  | 'decideEquivalence'
  | 'letterRequests'
  | 'requestLetter'
  | 'decideLetter'
> = {
  hqMemberships: async (viewer) => {
    inHq(viewer);
    allow(viewer, 'core.membership.manage', 'core.person.offboard');
    return copy(page(store.memberships));
  },
  hqRoleGrants: async (viewer) => {
    inHq(viewer);
    allow(viewer, 'core.role_grant.manage');
    return copy(page(store.roleGrants.filter((g) => g.status === 'requested')));
  },
  // Task 3: the approver is never the requester nor the grantee (data model 2.19.8).
  approveRoleGrant: (viewer, grantId, key) =>
    once(key, () => {
      inHq(viewer);
      allow(viewer, 'core.role_grant.manage');
      const g = find(store.roleGrants, grantId);
      if (g.status !== 'requested') throw conflict();
      if (g.requestedBy === viewer.personId) throw notOwn();
      const grantee = store.memberships.find((m) => m.id === g.membershipId)?.personId;
      if (grantee === viewer.personId) throw forbidden();
      // A break-glass grant needs two different approvers (data model 2.19.8, TEN-05): the first
      // approval is recorded and the grant stays requested until a second person approves.
      if (g.kind === 'break_glass') {
        if (g.approvedBy === null) {
          Object.assign(g, { approvedBy: viewer.personId, approvedAt: now() });
          return g;
        }
        if (g.approvedBy === viewer.personId) throw notOwn();
        Object.assign(g, { status: 'approved', secondApproverId: viewer.personId });
        return g;
      }
      Object.assign(g, { status: 'approved', approvedBy: viewer.personId, approvedAt: now() });
      return g;
    }),
  // Task 3: a rejection, or the requester withdrawing their own request.
  rejectRoleGrant: (viewer, grantId, key) =>
    once(key, () => {
      inHq(viewer);
      allow(viewer, 'core.role_grant.manage');
      const g = find(store.roleGrants, grantId);
      if (g.status !== 'requested') throw conflict();
      g.status = 'rejected';
      return g;
    }),

  privilegedRemovals: async (caller) => {
    const viewer = removalCaller(caller);
    allow(viewer, 'core.privileged_removal.read', 'core.privileged_removal.approve');
    // Approvers see every request; a requester sees their own (task 4).
    const all = viewer.permissions.includes('core.privileged_removal.approve');
    // A pending request nobody decided within 24 hours reads as expired (task 4).
    for (const r of store.removals)
      if (r.status === 'pending' && Date.parse(r.expiresAt) <= Date.now()) r.status = 'expired';
    return copy(page(store.removals.filter((r) => all || r.requestedBy === viewer.personId)));
  },
  requestPrivilegedRemoval: (caller, body, key) =>
    once(key, () => {
      const viewer = removalCaller(caller);
      allow(viewer, 'core.person.offboard');
      if (body.personId === viewer.personId) throw forbidden();
      if (!/^[a-z][a-z0-9_]{0,63}$/.test(body.reasonCode))
        throw new ApiError(400, 'Choose a reason from the list, then try again.');
      if (!store.memberships.some((m) => m.personId === body.personId)) throw notFound();
      const created: hq.PrivilegedRemoval = {
        id: `00000000-0000-4000-8000-${String(300 + store.removals.length + 1).padStart(12, '0')}`,
        personId: body.personId,
        requestedBy: viewer.personId,
        reasonCode: body.reasonCode,
        status: 'pending',
        createdAt: now(),
        expiresAt: new Date(Date.now() + 24 * 3600_000).toISOString(),
        decidedBy: null,
        decidedAt: null,
        decisionReason: null,
        suspensionNeedsConfirmation: false,
        suspensionConfirmedBy: null,
        suspensionConfirmedAt: null,
      };
      store.removals.push(created);
      return created;
    }),
  // Task 4: never the requester, never the target; an expired request does nothing.
  decidePrivilegedRemoval: (caller, requestId, decision, key) =>
    once(key, () => {
      const viewer = removalCaller(caller);
      allow(viewer, 'core.privileged_removal.approve');
      // Task 4: a holder of core.person.offboard on HQ never approves or refuses a removal.
      if (viewer.permissions.includes('core.person.offboard')) throw forbidden();
      const r = find(store.removals, requestId);
      if (r.requestedBy === viewer.personId) throw notOwn();
      if (r.personId === viewer.personId) throw forbidden();
      if (r.status !== 'pending' || Date.parse(r.expiresAt) <= Date.now()) throw conflict();
      Object.assign(r, {
        status: decision === 'approve' ? 'approved' : 'rejected',
        decidedBy: viewer.personId,
        decidedAt: now(),
      });
      return r;
    }),

  eligibilityExceptions: async (viewer) => {
    inHq(viewer);
    allow(viewer, 'admissions.eligibility_exception.decide');
    return copy(page(store.exceptions));
  },
  decideEligibilityException: (viewer, row, decision, body, key) =>
    once(key, () => {
      allow(viewer, 'admissions.eligibility_exception.decide');
      const e = find(store.exceptions, row.id);
      underRowTenant(viewer, row.tenantId, e.tenantId);
      if (e.requestedBy === viewer.personId) throw notOwn();
      if (e.status !== 'exception_requested') throw conflict();
      if (body.reason.trim().length < 20)
        throw new ApiError(422, 'Write the reason for this decision, then try again.');
      Object.assign(e, {
        // A refusal is a person-decided not_eligible (data model 2.6).
        status: decision === 'approve' ? 'exception_approved' : 'not_eligible',
        decidedBy: viewer.personId,
        decidedAt: now(),
      });
      return e;
    }),

  duplicatePersons: async (viewer) => {
    inHq(viewer);
    allow(viewer, 'admissions.duplicate_person.review');
    return copy(page(store.duplicates));
  },
  decideDuplicatePerson: (viewer, id, decision, key) =>
    once(key, () => {
      inHq(viewer);
      allow(viewer, 'admissions.duplicate_person.review');
      const d = find(store.duplicates, id);
      if (d.status !== 'open') throw conflict();
      Object.assign(d, {
        status: decision === 'link' ? 'linked' : 'kept_separate',
        decidedBy: viewer.personId,
        decidedAt: now(),
      });
      return d;
    }),

  intakes: async (viewer) => {
    inHq(viewer);
    allow(viewer, 'sis.intake.manage');
    return copy(page(store.intakes));
  },
  intakeForm: async (viewer) => {
    inHq(viewer);
    allow(viewer, 'sis.intake.manage');
    return copy(data.intakeForm);
  },
  createIntake: (viewer, body, key) =>
    once(key, () => {
      inHq(viewer);
      allow(viewer, 'sis.intake.manage');
      const version = data.intakeForm.programVersions.find((p) => p.id === body.programVersionId);
      const session = data.intakeForm.sessions.find((s) => s.id === body.sessionId);
      if (!version || !session) throw notFound();
      if (!Number.isInteger(body.capacity) || body.capacity < 1 || body.capacity > 10000)
        throw new ApiError(422, 'Enter a capacity from 1 to 10,000.');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(body.applicationDeadline))
        throw new ApiError(422, 'Enter the deadline as a date.');
      const created: hq.Intake = {
        id: `00000000-0000-4000-8000-${String(600 + store.intakes.length + 1).padStart(12, '0')}`,
        programTitle: version.label.split(',')[0] ?? version.label,
        programVersion: 'v2026',
        sessionName: session.label,
        applicationDeadline: `${body.applicationDeadline}T23:59:00.000Z`,
        capacity: body.capacity,
      };
      store.intakes.push(created);
      return created;
    }),
  catalogEntries: async (viewer) => {
    inHq(viewer);
    allow(viewer, 'admissions.catalog_entry.manage');
    return copy(page(store.catalogEntries));
  },
  catalogCommand: (viewer, row, command, key) =>
    once(key, () => {
      allow(viewer, 'admissions.catalog_entry.manage');
      const c = find(store.catalogEntries, row.id);
      underRowTenant(viewer, row.tenantId, c.tenantId);
      if (command === 'withdraw') {
        if (c.status !== 'published') throw conflict();
        c.status = 'withdrawn';
        return c;
      }
      if (c.status !== 'submitted') throw conflict();
      if (c.requestedBy === viewer.personId) throw notOwn();
      c.status = command === 'publish' ? 'published' : 'refused';
      return c;
    }),

  feeScheduleVersions: async (viewer) => {
    inHq(viewer);
    allow(viewer, 'finance.fee_schedule.approve', 'finance.invoice.issue');
    return copy(page(store.feeVersions));
  },
  // FINF-01, DM-2: a version takes effect only once a second person approves it.
  decideFeeScheduleVersion: (viewer, row, decision, key) =>
    once(key, () => {
      allow(viewer, 'finance.fee_schedule.approve');
      const f = find(store.feeVersions, row.id);
      underRowTenant(viewer, row.tenantId, f.tenantId);
      if (f.requestedBy === viewer.personId) throw notOwn();
      if (f.status !== 'submitted') throw conflict();
      Object.assign(f, {
        status: decision === 'approve' ? 'approved' : 'rejected',
        decidedBy: viewer.personId,
        decidedAt: now(),
      });
      return f;
    }),

  reconciliationQueue: async (viewer) => {
    inHq(viewer);
    allow(viewer, 'finance.reconciliation.manage');
    return copy(store.reconciliation);
  },
  matchStatementLine: (viewer, lineId, body, key) =>
    once(key, () => {
      inHq(viewer);
      allow(viewer, 'finance.reconciliation.manage');
      const line = find(store.reconciliation.lines.items, lineId);
      if (line.status === 'matched') throw conflict();
      if (!/^[A-Za-z0-9_-]{3,64}$/.test(body.matchedId))
        throw new ApiError(422, 'Enter the reference of the payment, refund, dispute or payout.');
      line.status = 'matched';
      return line;
    }),
  investigateStatementLine: (viewer, lineId, key) =>
    once(key, () => {
      inHq(viewer);
      allow(viewer, 'finance.reconciliation.manage');
      const line = find(store.reconciliation.lines.items, lineId);
      if (line.status !== 'unmatched') throw conflict();
      line.status = 'investigating';
      return line;
    }),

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

  requestFranchiseInfo: (viewer, id, note, key) =>
    once(key, () => {
      inHq(viewer);
      allow(viewer, 'franchise.application.read', 'franchise.application.decide');
      if (note.trim().length < 10)
        throw new ApiError(422, 'Write a clear question for the applicant (at least 10 characters).');
      const app = find(store.franchiseApplications, id);
      if (app.status !== 'submitted' && app.status !== 'due_diligence') throw conflict();
      app.updatedAt = now();
      return app;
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
          throw new ApiError(422, 'An approved, funded teach-out plan is required before activation.');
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

  dsrQueue: async (viewer) => {
    inHq(viewer);
    allow(viewer, 'privacy.dsr.manage');
    return copy(store.dsrQueue);
  },
  decideDsr: (viewer, id, decision, key) =>
    once(key, () => {
      inHq(viewer);
      allow(viewer, 'privacy.dsr.manage');
      const item = find(store.dsrQueue, id);
      if (item.status !== 'open') throw conflict();
      if (
        decision === 'approve' &&
        item.kind === 'erasure' &&
        store.legalHolds.some((h) => h.status === 'active' && h.subjectRef === item.subjectRef)
      ) {
        throw new ApiError(409, 'An active legal hold blocks erasure for this subject.');
      }
      item.status = decision === 'approve' ? 'approved' : 'rejected';
      item.decidedBy = viewer.personId;
      item.decidedAt = now();
      return item;
    }),
  legalHolds: async (viewer) => {
    inHq(viewer);
    allow(viewer, 'privacy.legal_hold.manage');
    return copy(store.legalHolds);
  },
  createLegalHold: (viewer, body, key) =>
    once(key, () => {
      inHq(viewer);
      allow(viewer, 'privacy.legal_hold.manage');
      if (!body.subjectRef.trim() || !body.reason.trim())
        throw new ApiError(422, 'Enter the subject reference and reason.');
      const created: hq.LegalHold = {
        id: `lh-${store.legalHolds.length + 1}`,
        subjectRef: body.subjectRef.trim(),
        reason: body.reason.trim(),
        status: 'active',
        placedBy: viewer.personId,
        placedAt: now(),
        releasedBy: null,
        releasedAt: null,
      };
      store.legalHolds.unshift(created);
      return created;
    }),
  releaseLegalHold: (viewer, id, key) =>
    once(key, () => {
      inHq(viewer);
      allow(viewer, 'privacy.legal_hold.manage');
      const hold = find(store.legalHolds, id);
      if (hold.status !== 'active') throw conflict();
      hold.status = 'released';
      hold.releasedBy = viewer.personId;
      hold.releasedAt = now();
      return hold;
    }),
  accessReviews: async (viewer) => {
    inHq(viewer);
    allow(viewer, 'core.access_review.read', 'audit.event.read');
    return copy(store.accessReviews);
  },
  decideAccessReview: (viewer, id, decision, key) =>
    once(key, () => {
      inHq(viewer);
      allow(viewer, 'core.access_review.read', 'audit.event.read');
      const item = find(store.accessReviews, id);
      if (item.status !== 'pending') throw conflict();
      if (item.actorId === viewer.personId) throw notOwn();
      item.status = decision === 'approve' ? 'approved' : 'rejected';
      item.reviewedBy = viewer.personId;
      item.reviewedAt = now();
      return item;
    }),
  safeguardingQueue: async (viewer) => {
    allow(viewer, 'safeguarding.case.handle', 'safeguarding.case.assign', 'safeguarding.report.create');
    return copy(store.safeguardingCases);
  },
  reportSafeguarding: (viewer, body, key) =>
    once(key, () => {
      allow(viewer, 'safeguarding.report.create', 'safeguarding.case.handle');
      if (!body.centreName.trim() || !body.summary.trim())
        throw new ApiError(422, 'Enter the centre and a summary of the concern.');
      const created: hq.SafeguardingCase = {
        id: `sg-${store.safeguardingCases.length + 1}`,
        centreName: body.centreName.trim(),
        summary: body.summary.trim(),
        severity: body.severity,
        status: 'open',
        reportedAt: now(),
        assignedTo: null,
      };
      store.safeguardingCases.unshift(created);
      return created;
    }),
  updateSafeguardingCase: (viewer, id, body, key) =>
    once(key, () => {
      if (body.action === 'assign') allow(viewer, 'safeguarding.case.assign', 'safeguarding.case.handle');
      else allow(viewer, 'safeguarding.case.handle');
      const item = find(store.safeguardingCases, id);
      if (body.action === 'assign') {
        item.status = 'assigned';
        item.assignedTo = body.assignedTo?.trim() || 'Designated safeguarding officer';
      } else {
        item.status = 'resolved';
      }
      return item;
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

  equivalenceQueue: async (viewer) => {
    allow(viewer, 'admissions.equivalence.decide');
    return copy(store.equivalenceCases);
  },
  decideEquivalence: (viewer, id, decision, key) =>
    once(key, () => {
      allow(viewer, 'admissions.equivalence.decide');
      const item = find(store.equivalenceCases, id);
      if (item.status !== 'pending') throw conflict();
      item.status = decision === 'approve' ? 'approved' : 'refused';
      item.decidedBy = viewer.personId;
      item.decidedAt = now();
      return item;
    }),
  letterRequests: async (viewer) => {
    allow(viewer, 'sis.letter.request', 'sis.letter.approve');
    return copy(store.letterRequests);
  },
  requestLetter: (viewer, body, key) =>
    once(key, () => {
      allow(viewer, 'sis.letter.request');
      if (!body.studentNumber.trim()) throw new ApiError(422, 'Enter the student number.');
      const created: hq.LetterRequest = {
        id: `ltr-${store.letterRequests.length + 1}`,
        studentNumber: body.studentNumber.trim(),
        studentName: 'Example Student',
        kind: body.kind,
        status: 'requested',
        requestedAt: now(),
        decidedBy: null,
      };
      store.letterRequests.unshift(created);
      return created;
    }),
  decideLetter: (viewer, id, decision, key) =>
    once(key, () => {
      allow(viewer, 'sis.letter.approve');
      const item = find(store.letterRequests, id);
      if (item.status !== 'requested') throw conflict();
      item.status = decision === 'approve' ? 'approved' : 'rejected';
      item.decidedBy = viewer.personId;
      return item;
    }),
};
