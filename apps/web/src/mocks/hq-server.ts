/**
 * The preview backend of the headquarters operations screens (Milestone 1 task 43). It applies the
 * rules the real API must apply, so the screens never decide them: the permission, the status, the
 * two-person rule (never the requester, never the person the request is about) and idempotent
 * retries. Never part of a production build (server.ts, check-no-mocks.mjs).
 */
import type {
  DecideEligibilityExceptionRequest,
  DuplicatePersonFlag,
  EligibilityExceptionSummary,
  EligibilityView,
} from '@ivu/contracts';
import type * as hq from '@/features/hq/model';
import type { Api, DuplicateStep, Viewer } from '@/lib/api';
import { ApiError, FRIENDLY } from '@/lib/errors';
import * as data from './hq-data';
import { resetHqAgreementsStore } from './hq-agreements-server';
import { resetHqApplicationsStore } from './hq-applications-server';
import { resetHqLifecycleStore } from './hq-lifecycle-server';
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
});
/** Answers already given, by idempotency key: a retry gets the same answer and changes nothing. */
let replies = new Map<string, unknown>();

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
  });
  replies = new Map();
  resetHqApplicationsStore();
  resetHqAgreementsStore();
  resetHqLifecycleStore();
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

/** The status a duplicate step leads to, or a refusal (two officers for a link). */
function duplicateStep(d: DuplicatePersonFlag, step: DuplicateStep, personId: string) {
  const at = now();
  if (step === 'keep-separate' || step === 'link') {
    if (d.status !== 'open') throw conflict();
    return step === 'link'
      ? { status: 'link_proposed' as const, proposedBy: personId, proposedAt: at }
      : { status: 'kept_separate' as const, decidedBy: personId, decidedAt: at };
  }
  if (d.status !== 'link_proposed') throw conflict();
  // The proposer never approves their own proposal, but may withdraw it (link-rejection).
  if (step === 'link-approval' && d.proposedBy === personId) throw notOwn();
  return step === 'link-approval'
    ? { status: 'linked' as const, decidedBy: personId, decidedAt: at }
    : { status: 'open' as const, proposedBy: null, proposedAt: null };
}

/** The eligibility view after a decision, as the real route answers it (contract shape). */
function eligibilityAfter(
  e: EligibilityExceptionSummary,
  body: DecideEligibilityExceptionRequest,
  personId: string,
  first: boolean,
): EligibilityView {
  const outcome = first
    ? 'exception_first_approval'
    : body.decision === 'approve'
      ? 'exception_approved'
      : 'not_eligible';
  return {
    applicationId: e.applicationId,
    applicationNumber: e.applicationNumber,
    handlingTenantId: e.handlingTenantId,
    applicationStatus: 'under_review',
    rule: null,
    outcome,
    checks: [],
    decisions: [
      {
        id: `${e.applicationId.slice(0, -4)}9999`,
        sequenceNo: 2,
        ruleVersionId: e.ruleVersionId,
        outcome,
        decidedByKind: 'person',
        decidedBy: personId,
        reasonCode: body.reasonCode,
        programAuthorizationId: null,
        createdAt: now(),
      },
    ],
    identityConfirmations: [],
    offerBlockers: [],
    allowedActions: [],
  };
}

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
    return copy({ items: store.exceptions, nextCursor: null });
  },
  decideEligibilityException: (viewer, applicationId, body, key) =>
    once(key, () => {
      inHq(viewer);
      allow(viewer, 'admissions.eligibility_exception.decide');
      const index = store.exceptions.findIndex((e) => e.applicationId === applicationId);
      if (index < 0) throw notFound();
      const e = store.exceptions[index]!;
      // Never the requester, and an approval needs two different officers.
      if (e.requestedBy === viewer.personId || e.firstApprovedBy === viewer.personId) {
        throw notOwn();
      }
      const approvals = ['meets_program_intent', 'equivalent_experience', 'alternative_evidence'];
      if ((body.decision === 'approve') !== approvals.includes(body.reasonCode)) {
        throw new ApiError(422, 'Choose a reason that fits this decision, then try again.');
      }
      const first = body.decision === 'approve' && e.firstApprovedBy === null;
      if (first) e.firstApprovedBy = viewer.personId;
      else store.exceptions.splice(index, 1);
      return eligibilityAfter(e, body, viewer.personId, first);
    }),

  duplicatePersons: async (viewer, status) => {
    inHq(viewer);
    allow(viewer, 'admissions.duplicate_person.review');
    // A flag about the caller is never listed to them (the API answers 404 for it).
    const items = store.duplicates.filter(
      (d) =>
        (status === undefined || d.status === status) &&
        ![d.personId, d.otherPersonId].includes(viewer.personId),
    );
    return copy({ items, nextCursor: null });
  },
  decideDuplicatePerson: (viewer, flag, step, key) =>
    once(key, () => {
      inHq(viewer);
      allow(viewer, 'admissions.duplicate_person.review');
      const d = find(store.duplicates, flag.id);
      // A flag about the caller does not exist for them (404), before any other check.
      if ([d.personId, d.otherPersonId].includes(viewer.personId)) throw notFound();
      if (d.rowVersion !== flag.rowVersion) throw conflict();
      const next = duplicateStep(d, step, viewer.personId);
      Object.assign(d, next, { rowVersion: d.rowVersion + 1, updatedAt: now() });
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
};
