/**
 * Preview backend for privacy requests, legal holds, break-glass reviews,
 * data exports, safeguarding, credit transfers and enrolment letters
 * (tasks 45, 46, 56, 57 and 58). Never part of a production build.
 */
import type { Api } from '@/lib/api';
import { ApiError } from '@/lib/errors';
import * as data from './hq-services-data';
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
  privacyRequests: data.privacyRequests,
  legalHolds: data.legalHolds,
  breakGlassReviews: data.breakGlassReviews,
  dataExports: data.dataExports,
  safeguardingCases: data.safeguardingCases,
  safeguardingDetails: data.safeguardingDetails,
  creditTransfers: data.creditTransfers,
  registrarLetters: data.registrarLetters,
  ownLetters: data.ownLetters,
});
let replies = new Map<string, unknown>();
let once = createOnce(replies);
/** Who sent each safeguarding report: the receipt route answers only its reporter. */
let reporters = new Map<string, string>();

/** The reporter's own receipt, or undefined (screen plan SAF-01: status only, no list). */
export const ownSafeguardingReceipt = (personId: string, tenantId: string, id: string) => {
  if (reporters.get(id) !== personId) return undefined;
  const found = store.safeguardingCases.find((c) => c.id === id && c.tenantId === tenantId);
  if (!found) return undefined;
  const { id: caseId, priority, status, createdAt } = found;
  return { id: caseId, tenantId, priority, status, createdAt };
};

/** Resets all HQ services mock stores between tests. */
export const resetHqServicesStore = () => {
  store = structuredClone({
    privacyRequests: data.privacyRequests,
    legalHolds: data.legalHolds,
    breakGlassReviews: data.breakGlassReviews,
    dataExports: data.dataExports,
    safeguardingCases: data.safeguardingCases,
    safeguardingDetails: data.safeguardingDetails,
    creditTransfers: data.creditTransfers,
    registrarLetters: data.registrarLetters,
    ownLetters: data.ownLetters,
  });
  replies = new Map();
  once = createOnce(replies);
  reporters = new Map();
};

/** Mock handlers matching tasks 45, 46, 56, 57 and 58 contracts. */
export const hqServicesMockApi: Pick<
  Api,
  | 'privacyRequests'
  | 'privacyRequestStep'
  | 'legalHolds'
  | 'placeLegalHold'
  | 'requestLegalHoldRelease'
  | 'releaseLegalHold'
  | 'breakGlassReviews'
  | 'recordBreakGlassReview'
  | 'dataExports'
  | 'decideDataExport'
  | 'safeguardingCases'
  | 'safeguardingCaseDetail'
  | 'closeSafeguardingCase'
  | 'safeguardingAssignments'
  | 'safeguardingEligibleOfficers'
  | 'assignSafeguardingCase'
  | 'createSafeguardingReport'
  | 'creditTransferQueue'
  | 'decideCreditTransfer'
  | 'enrolmentLetters'
  | 'approveEnrolmentLetter'
  | 'rejectEnrolmentLetter'
  | 'revokeEnrolmentLetter'
  | 'ownEnrolmentLetters'
  | 'requestOwnEnrolmentLetter'
> = {
  privacyRequests: async (viewer) => {
    inHq(viewer);
    allow(viewer, 'privacy.dsr.manage');
    return copy(page(store.privacyRequests));
  },
  privacyRequestStep: (viewer, requestId, step, _body, key) =>
    once(key, () => {
      inHq(viewer);
      allow(viewer, step === 'approve-export' ? 'core.data_export.approve' : 'privacy.dsr.manage');
      const req = find(store.privacyRequests, requestId);
      if (step === 'verify-identity') {
        req.identityVerifiedAt = now();
        req.verifiedBy = viewer.personId;
        req.status = 'in_progress';
        req.allowedActions =
          req.kind === 'erase' ? ['plan_erasure', 'reject'] : ['prepare_export', 'reject'];
      } else if (step === 'export') {
        req.status = 'awaiting_approval';
        req.allowedActions = ['approve_export', 'reject'];
      } else if (step === 'approve-export') {
        req.approvedBy = viewer.personId;
        req.approvedAt = now();
        req.status = 'completed';
        req.outcome = 'exported';
        req.completedAt = now();
        req.allowedActions = [];
      } else if (step === 'erasure-plan') {
        req.status = 'awaiting_approval';
        req.allowedActions = ['approve_erasure', 'reject'];
      } else if (step === 'approve-erasure') {
        if (
          store.legalHolds.some((h) => h.status !== 'released' && h.scopeId === req.subjectPersonId)
        )
          throw new ApiError(409, 'An active legal hold blocks erasure for this subject.');
        req.approvedBy = viewer.personId;
        req.approvedAt = now();
        req.status = 'approved';
        req.allowedActions = [];
      } else if (step === 'reject') {
        req.status = 'rejected';
        req.completedAt = now();
        req.allowedActions = [];
      }
      return req;
    }),
  legalHolds: async (viewer) => {
    inHq(viewer);
    allow(viewer, 'privacy.legal_hold.manage');
    return copy(page(store.legalHolds));
  },
  placeLegalHold: (viewer, body, key) =>
    once(key, () => {
      inHq(viewer);
      allow(viewer, 'privacy.legal_hold.manage');
      const hold = {
        id: `00000000-0000-4000-8000-${String(800 + store.legalHolds.length + 1).padStart(12, '0')}`,
        scopeType: body.scopeType,
        scopeId: body.scopeId,
        reasonCode: body.reasonCode,
        caseReference: body.caseReference,
        status: 'active' as const,
        placedBy: viewer.personId,
        placedAt: now(),
        releaseRequestedBy: null,
        releaseRequestedAt: null,
        releaseReasonCode: null,
        releasedBy: null,
        releasedAt: null,
        rowVersion: 1,
      };
      store.legalHolds.unshift(hold);
      return hold;
    }),
  requestLegalHoldRelease: (viewer, holdId, body, key) =>
    once(key, () => {
      inHq(viewer);
      allow(viewer, 'privacy.legal_hold.manage');
      const hold = find(store.legalHolds, holdId);
      if (hold.status !== 'active') throw conflict();
      hold.status = 'release_requested';
      hold.releaseRequestedBy = viewer.personId;
      hold.releaseRequestedAt = now();
      hold.releaseReasonCode = body.reasonCode;
      hold.rowVersion += 1;
      return hold;
    }),
  releaseLegalHold: (viewer, holdId, key) =>
    once(key, () => {
      inHq(viewer);
      allow(viewer, 'privacy.legal_hold.manage');
      const hold = find(store.legalHolds, holdId);
      if (hold.status !== 'release_requested') throw conflict();
      if (hold.releaseRequestedBy === viewer.personId) throw notOwn();
      hold.status = 'released';
      hold.releasedBy = viewer.personId;
      hold.releasedAt = now();
      hold.rowVersion += 1;
      return hold;
    }),
  breakGlassReviews: async (viewer) => {
    inHq(viewer);
    allow(viewer, 'core.break_glass.review');
    return copy(page(store.breakGlassReviews));
  },
  recordBreakGlassReview: (viewer, reviewId, body, key) =>
    once(key, () => {
      inHq(viewer);
      allow(viewer, 'core.break_glass.review');
      const r = find(store.breakGlassReviews, reviewId);
      if (r.status !== 'pending') throw conflict();
      if (
        [r.granteePersonId, r.requestedBy, r.approvedBy, r.secondApproverId].includes(
          viewer.personId,
        )
      )
        throw notOwn();
      r.status = 'reviewed';
      r.outcome = body.outcome;
      r.findingCode = body.findingCode ?? null;
      r.reviewedBy = viewer.personId;
      r.reviewedAt = now();
      return r;
    }),
  dataExports: async (viewer) => {
    inHq(viewer);
    allow(viewer, 'core.data_export.approve');
    return copy(page(store.dataExports));
  },
  decideDataExport: (viewer, exportId, decision, key) =>
    once(key, () => {
      inHq(viewer);
      allow(viewer, 'core.data_export.approve');
      const ex = find(store.dataExports, exportId);
      if (ex.status !== 'requested') throw conflict();
      if (ex.requestedBy === viewer.personId) throw notOwn();
      ex.status = decision === 'approve' ? 'approved' : 'rejected';
      ex.decidedBy = viewer.personId;
      ex.decidedAt = now();
      return ex;
    }),
  safeguardingCases: async (viewer) => {
    allow(viewer, 'safeguarding.case.handle');
    return copy(page(store.safeguardingCases));
  },
  safeguardingCaseDetail: async (viewer, caseId) => {
    allow(viewer, 'safeguarding.case.handle');
    const detail = store.safeguardingDetails[caseId];
    if (!detail) throw notFound();
    return copy(detail);
  },
  closeSafeguardingCase: (viewer, caseId, body, key) =>
    once(key, () => {
      allow(viewer, 'safeguarding.case.handle');
      const detail = store.safeguardingDetails[caseId];
      if (!detail || detail.status === 'closed' || detail.rowVersion !== body.rowVersion)
        throw conflict();
      detail.status = 'closed';
      detail.outcome = body.outcome;
      detail.closedAt = now();
      detail.rowVersion += 1;
      const sum = store.safeguardingCases.find((c) => c.id === caseId);
      if (sum) {
        sum.status = 'closed';
        sum.rowVersion = detail.rowVersion;
      }
      return detail;
    }),
  safeguardingAssignments: async (viewer) => {
    allow(viewer, 'safeguarding.case.assign');
    return copy(
      page(
        store.safeguardingCases.map((c) => ({
          id: c.id,
          tenantId: c.tenantId,
          priority: c.priority,
          status: c.status,
          createdAt: c.createdAt,
          assigneePersonIds: ['00000000-0000-4000-8000-00000000sg02'],
        })),
      ),
    );
  },
  safeguardingEligibleOfficers: async (viewer, caseId) => {
    allow(viewer, 'safeguarding.case.assign');
    return copy({
      caseId,
      personIds: ['00000000-0000-4000-8000-00000000sg02', '00000000-0000-4000-8000-00000000sg03'],
    });
  },
  assignSafeguardingCase: (viewer, caseId, body, key) =>
    once(key, () => {
      allow(viewer, 'safeguarding.case.assign');
      const sum = find(store.safeguardingCases, caseId);
      if (body.personId === viewer.personId) throw notOwn();
      sum.rowVersion += 1;
      return {
        id: `00000000-0000-4000-8000-${String(650 + sum.rowVersion).padStart(12, '0')}`,
        caseId,
        personId: body.personId,
      };
    }),
  createSafeguardingReport: (viewer, tenantId, body, key) =>
    once(key, () => {
      allow(viewer, 'safeguarding.report.create');
      if (!tenantId) throw new ApiError(404, 'We could not find this.');
      const id = `00000000-0000-4000-8000-${String(600 + store.safeguardingCases.length + 1).padStart(12, '0')}`;
      const receipt = {
        id,
        tenantId,
        priority: body.priority,
        status: 'open' as const,
        createdAt: now(),
      };
      store.safeguardingCases.unshift({ ...receipt, rowVersion: 1, overLimit: false });
      reporters.set(id, viewer.personId);
      return receipt;
    }),
  creditTransferQueue: async (viewer) => {
    allow(viewer, 'admissions.equivalence.decide');
    return copy(page(store.creditTransfers));
  },
  decideCreditTransfer: (viewer, requestId, body, key) =>
    once(key, () => {
      allow(viewer, 'admissions.equivalence.decide');
      const item = store.creditTransfers.find((c) => c.requestId === requestId);
      if (!item) throw notFound();
      if (item.requestedBy === viewer.personId) throw notOwn();
      if (body.decision === 'refuse') {
        item.status = 'refused';
      } else if (item.status === 'submitted') {
        item.status = 'first_approval';
        item.firstApprovedBy = viewer.personId;
      } else if (item.status === 'first_approval') {
        if (item.firstApprovedBy === viewer.personId) throw notOwn();
        item.status = 'approved';
      }
      return item;
    }),
  enrolmentLetters: async (viewer) => {
    allow(viewer, 'sis.letter.approve');
    return copy(
      page(
        store.registrarLetters.map((l) => ({
          id: l.id,
          studentId: l.studentId,
          studentNumber: l.facts?.studentNumber ?? 'IVU-00-000000',
          programEnrollmentId: l.programEnrollmentId,
          purpose: l.purpose,
          status: l.status,
          requestedAt: l.requestedAt,
          decidedAt: l.decidedAt,
          issuedOn: l.facts?.issuedOn ?? null,
          rowVersion: l.rowVersion,
        })),
      ),
    );
  },
  approveEnrolmentLetter: (viewer, letterId, rowVersion, key) =>
    once(key, () => {
      allow(viewer, 'sis.letter.approve');
      const l = find(store.registrarLetters, letterId);
      if (l.status !== 'requested' || l.rowVersion !== rowVersion) throw conflict();
      l.status = 'issued';
      l.decidedBy = viewer.personId;
      l.decidedAt = now();
      l.fileState = 'available';
      l.rowVersion += 1;
      return l;
    }),
  rejectEnrolmentLetter: (viewer, letterId, rowVersion, reason, key) =>
    once(key, () => {
      allow(viewer, 'sis.letter.approve');
      const l = find(store.registrarLetters, letterId);
      if (l.status !== 'requested' || l.rowVersion !== rowVersion) throw conflict();
      l.status = 'rejected';
      l.rejectReason = reason;
      l.decidedBy = viewer.personId;
      l.decidedAt = now();
      l.rowVersion += 1;
      return l;
    }),
  revokeEnrolmentLetter: (viewer, letterId, rowVersion, reason, key) =>
    once(key, () => {
      allow(viewer, 'sis.letter.approve');
      const l = find(store.registrarLetters, letterId);
      if (l.status !== 'issued' || l.rowVersion !== rowVersion) throw conflict();
      l.status = 'revoked';
      l.revokeReason = reason;
      l.revokedAt = now();
      l.rowVersion += 1;
      return l;
    }),
  ownEnrolmentLetters: async () => copy({ items: store.ownLetters }),
  requestOwnEnrolmentLetter: async (body) => {
    const created = {
      id: `00000000-0000-4000-8000-${String(700 + store.ownLetters.length + 1).padStart(12, '0')}`,
      programEnrollmentId: body.programEnrollmentId,
      purpose: body.purpose,
      status: 'requested' as const,
      requestedAt: now(),
      decidedAt: null,
      issuedOn: null,
      rejectReason: null,
      revokedAt: null,
      downloadable: false,
      fileState: null,
    };
    store.ownLetters.unshift(created);
    return copy(created);
  },
};
