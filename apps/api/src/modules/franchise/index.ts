// Public entry point of the franchise module (data model 2.4): franchise
// applications and due diligence (Milestone 1 task 19). Other code imports
// it only through this file (ADR-009).
export { FranchiseModule } from './franchise.module.js';
export type { FranchiseModuleOptions } from './franchise.module.js';
export {
  APPLICATION_STATUSES,
  APPLICATION_TRANSITIONS,
  DUE_DILIGENCE_CHECK_TYPES,
  PHASE_ONE_MODELS,
  REQUIRED_DOCUMENT_KINDS,
  applicationTransition,
  decisionBlocker,
  missingForSubmission,
  recordBlocker,
} from './applications/domain/application-rules.js';
export {
  APPLICATIONS_PER_30_DAYS,
  attachDocument,
  createApplication,
  detachDocument,
  listOwnApplications,
  readOwnApplication,
  submitApplication,
  updateOwnDraft,
  withdrawApplication,
} from './applications/application/applicant-applications.js';
export type {
  ApplicantCaller,
  ApplicantOutcome,
  ApplicantWrite,
} from './applications/application/applicant-applications.js';
export {
  approveApplication,
  listQueue,
  readReview,
  recordDueDiligenceCheck,
  rejectApplication,
  startDueDiligence,
} from './applications/application/review-applications.js';
export type {
  ReviewCaller,
  ReviewOutcome,
  ReviewWrite,
} from './applications/application/review-applications.js';
