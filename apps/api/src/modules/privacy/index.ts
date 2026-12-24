// Public entry point of the privacy module (Milestone 1 task 46; SRS
// SEC-08, TEN-06; data model 2.3): data-subject requests (access export,
// correction, erasure) with deadlines, identity check and second approvers;
// legal holds; the retention schedule and its purge job. Consent events stay
// with the paths that record them (task 23). Other code imports it only
// through this file (ADR-009).
export { PrivacyModule } from './privacy.module.js';
export type { PrivacyModuleOptions } from './privacy.module.js';
export { PRIVACY_QUEUE, privacyJobSet } from './privacy-jobs.js';
export {
  acceptIntake,
  completeRectification,
  createRequestForSubject,
  createSelfRequest,
  extendRequest,
  listPrivacyRequests,
  listSelfRequests,
  readPrivacyRequest,
  readSelfRequest,
  rejectRequest,
  verifyIdentity,
} from './requests/application/requests.js';
export type { PrivacyWrite, RequestOutcome } from './requests/application/requests.js';
export {
  EXPORT_LINK_SECONDS,
  approveExport,
  createExportLink,
  downloadExport,
  prepareExport,
  readExportReview,
  reopenExport,
} from './requests/application/exports.js';
export {
  approveRequestErasure,
  confirmErasureTask,
  executeErasure,
  planRequestErasure,
  resumeErasure,
} from './requests/application/erasure.js';
export {
  listInvitationCandidates,
  resolveInvitationCandidate,
} from './requests/application/invitation-candidates.js';
export {
  cancelLegalHoldRelease,
  listLegalHolds,
  placeLegalHold,
  readLegalHold,
  releaseLegalHold,
  requestLegalHoldRelease,
} from './legal-holds/application/legal-holds.js';
export {
  RETENTION_PURGES,
  listRetentionRules,
  runRetention,
} from './retention/application/retention.js';
export type { PrivacyCaller } from './shared/privacy-access.js';
// The offboarding deletes nothing of a tenant under a legal hold (task 52).
export { unlessTenantsOnHold } from './legal-holds/application/tenant-hold.js';
