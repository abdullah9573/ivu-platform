/**
 * Preview backend for privacy, safeguarding, access reviews, equivalence and
 * enrolment letters (Milestone 1 tasks 47 and 63).
 * Never part of a production build.
 */
import type * as hq from '@/features/hq/model';
import type { Api } from '@/lib/api';
import { ApiError } from '@/lib/errors';
import * as data from './hq-services-data';
import { allow, conflict, copy, createOnce, find, inHq, notOwn, now } from './hq-helpers';

let store = structuredClone({
  dsrQueue: data.dsrQueue,
  legalHolds: data.legalHolds,
  accessReviews: data.accessReviews,
  safeguardingCases: data.safeguardingCases,
  equivalenceCases: data.equivalenceCases,
  letterRequests: data.letterRequests,
});
let replies = new Map<string, unknown>();
let once = createOnce(replies);

/** Tests call this so one test's changes do not leak into the next. */
export const resetHqServicesStore = () => {
  store = structuredClone({
    dsrQueue: data.dsrQueue,
    legalHolds: data.legalHolds,
    accessReviews: data.accessReviews,
    safeguardingCases: data.safeguardingCases,
    equivalenceCases: data.equivalenceCases,
    letterRequests: data.letterRequests,
  });
  replies = new Map();
  once = createOnce(replies);
};

/** Privacy, safeguarding, security review, equivalence and letters mock calls. */
export const hqServicesMockApi: Pick<
  Api,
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
  | 'equivalenceQueue'
  | 'decideEquivalence'
  | 'letterRequests'
  | 'requestLetter'
  | 'decideLetter'
> = {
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
    allow(
      viewer,
      'safeguarding.case.handle',
      'safeguarding.case.assign',
      'safeguarding.report.create',
    );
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
      if (body.action === 'assign')
        allow(viewer, 'safeguarding.case.assign', 'safeguarding.case.handle');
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
