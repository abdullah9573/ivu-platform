/**
 * The preview backend of the centre portal application review (screen plan FE-5b, CEN-04). Like
 * the real API it takes the tenant only from the session, answers 404 for another tenant's
 * application, checks `admissions.application.review`, and refuses a command the view does not
 * allow, so screens never decide. Never part of a production build.
 */
import type { StaffApplicationSummary } from '@ivu/contracts';
import type { Api, Viewer } from '@/lib/api';
import { ApiError, FRIENDLY } from '@/lib/errors';
import * as data from './applications-data';
import { eligibilityView, liveOffer, offersView } from './applications-rules';

const REVIEW = 'admissions.application.review';
const delay = <T>(v: T, ms = 120) => new Promise<T>((r) => setTimeout(() => r(v), ms));
const notFound = () => new ApiError(404, 'We could not find this.');
const conflict = () => new ApiError(409, FRIENDLY[409] ?? 'This changed. Try again.');
const invalid = (message: string) => new ApiError(422, message);
/** CMS-ADM-06: the rule waits for the equivalence decision of a qualification issued abroad. */
const foreignPending = () =>
  new ApiError(409, 'A qualification issued abroad waits for its equivalence decision first.');

let reviews = structuredClone(data.reviews);
const done = new Map<string, unknown>();

/** Tests call this so one test's changes do not leak into the next. */
export const resetApplicationsStore = () => {
  reviews = structuredClone(data.reviews);
  done.clear();
};

/** The review of an application in the caller's tenant, or 404 (TEN-01). */
function reviewOf(viewer: Viewer, id: string): data.StoredReview {
  if (!viewer.tenantId) throw notFound();
  const found = reviews.find((r) => r.application.id === id && r.tenantId === viewer.tenantId);
  if (!found) throw notFound();
  if (!viewer.permissions.includes(REVIEW))
    throw new ApiError(403, FRIENDLY[403] ?? 'You cannot do this.');
  return found;
}

/** One write per idempotency key: a replay answers the first result. */
async function once<T>(viewer: Viewer, key: string, work: () => T): Promise<T> {
  await delay(null, 150);
  const scoped = `${viewer.tenantId ?? ''}:${key}`;
  if (done.has(scoped)) return structuredClone(done.get(scoped) as T);
  const result = work();
  done.set(scoped, result);
  return structuredClone(result);
}

const now = () => new Date().toISOString();

/** Refuses a command the eligibility view does not allow now. */
function needEligibility(r: data.StoredReview, viewer: Viewer, action: string) {
  if (!eligibilityView(r, viewer).allowedActions.includes(action as never)) throw conflict();
}

/** Refuses a command the offers view does not allow now. */
function needOffers(r: data.StoredReview, viewer: Viewer, action: string) {
  if (!offersView(r, viewer).allowedActions.includes(action as never)) throw conflict();
}

const summaryOf = ({ application: a }: data.StoredReview): StaffApplicationSummary => ({
  id: a.id,
  applicationNumber: a.applicationNumber,
  personId: a.personId,
  intakeId: a.intakeId,
  programVersionId: a.programVersionId,
  handlingTenantId: a.handlingTenantId,
  status: a.status,
  submittedAt: a.submittedAt,
  updatedAt: a.updatedAt,
});

/** The rule decides from the findings (CMS-ADM-03); the screen never does. */
function evaluate(r: data.StoredReview, viewer: Viewer) {
  const findings = data.rule.checks.map(
    (c) => r.checks.filter((x) => x.checkCode === c.code).at(-1)?.finding,
  );
  if (findings.some((f) => f === undefined))
    throw invalid('Record a finding for every check first.');
  if (findings.includes('foreign_credential')) throw foreignPending();
  const eligible = findings.every((f) => f === 'met');
  const reasonCode = eligible
    ? ('all_checks_met' as const)
    : findings.includes('not_met')
      ? ('checks_not_met' as const)
      : ('checks_borderline' as const);
  r.decisions.push({
    id: crypto.randomUUID(),
    sequenceNo: r.decisions.length + 1,
    ruleVersionId: data.rule.id,
    outcome: eligible ? 'eligible' : 'not_eligible',
    decidedByKind: 'rule',
    decidedBy: viewer.personId,
    reasonCode,
    programAuthorizationId: eligible ? crypto.randomUUID() : null,
    createdAt: now(),
  });
}

type ReviewCalls = Pick<
  Api,
  | 'tenantApplications'
  | 'tenantApplication'
  | 'applicationEligibility'
  | 'recordEligibilityCheck'
  | 'evaluateEligibility'
  | 'requestEligibilityException'
  | 'applicationDocumentDownload'
  | 'applicationOffers'
>;

/** The reads and eligibility commands of the review. */
export const applicationsMockApi: ReviewCalls = {
  tenantApplications: async (viewer) => {
    await delay(null);
    if (!viewer.tenantId) throw notFound();
    if (!viewer.permissions.includes(REVIEW))
      throw new ApiError(403, FRIENDLY[403] ?? 'You cannot do this.');
    const items = reviews.filter((r) => r.tenantId === viewer.tenantId).map(summaryOf);
    return { items, nextCursor: null };
  },
  tenantApplication: async (viewer, id) => {
    await delay(null);
    return structuredClone(reviewOf(viewer, id).application);
  },
  applicationEligibility: async (viewer, id) => {
    await delay(null);
    return eligibilityView(reviewOf(viewer, id), viewer);
  },
  recordEligibilityCheck: (viewer, id, body, key) =>
    once(viewer, key, () => {
      const r = reviewOf(viewer, id);
      needEligibility(r, viewer, 'record_check');
      const check = data.rule.checks.find((c) => c.code === body.checkCode);
      if (!check) throw invalid('Choose a check.');
      // As the API: no more findings once a qualification issued abroad waits for equivalence.
      if (r.checks.some((c) => c.finding === 'foreign_credential')) throw foreignPending();
      // As the API: the document is of the kind the check takes as evidence.
      const docOk = r.application.documents.some(
        (d) => d.id === body.documentId && d.kind === check.evidence,
      );
      if (
        (body.method === 'document') !== (body.documentId !== null) ||
        (body.documentId && !docOk)
      )
        throw invalid('A document finding names one of the application’s documents.');
      r.checks.push({
        id: crypto.randomUUID(),
        ruleVersionId: data.rule.id,
        checkCode: body.checkCode,
        finding: body.finding,
        method: body.method,
        documentId: body.documentId ?? null,
        recordedBy: viewer.personId,
        recordedAt: now(),
      });
      return eligibilityView(r, viewer);
    }),
  evaluateEligibility: (viewer, id, key) =>
    once(viewer, key, () => {
      const r = reviewOf(viewer, id);
      needEligibility(r, viewer, 'evaluate');
      evaluate(r, viewer);
      return eligibilityView(r, viewer);
    }),
  requestEligibilityException: (viewer, id, body, key) =>
    once(viewer, key, () => {
      const r = reviewOf(viewer, id);
      needEligibility(r, viewer, 'request_exception');
      r.decisions.push({
        id: crypto.randomUUID(),
        sequenceNo: r.decisions.length + 1,
        ruleVersionId: data.rule.id,
        outcome: 'exception_requested',
        decidedByKind: 'person',
        decidedBy: viewer.personId,
        reasonCode: body.reasonCode,
        programAuthorizationId: null,
        createdAt: now(),
      });
      return eligibilityView(r, viewer);
    }),
  applicationDocumentDownload: async (viewer, id, documentId) => {
    await delay(null);
    const r = reviewOf(viewer, id);
    // As the API: identity documents are read by headquarters only (404 here).
    if (!r.application.documents.some((d) => d.id === documentId && d.kind !== 'id'))
      throw notFound();
    return {
      url: `https://files.example.com/preview/${documentId}`,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    };
  },
  applicationOffers: async (viewer, id) => {
    await delay(null);
    return offersView(reviewOf(viewer, id), viewer);
  },
};

export { reviewOf, once, needOffers, liveOffer, now, invalid, conflict };
