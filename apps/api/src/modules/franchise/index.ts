// Public entry point of the franchise module (data model 2.4): franchise
// applications and due diligence (Milestone 1 task 19); agreements,
// franchise types and territory rights (task 20); onboarding, staff checks,
// the funded teach-out plan and the lifecycle routes (task 21); renewal
// reminders, remediation and the renewal decision (task 50). Other code
// imports it only through this file (ADR-009).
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
export {
  createAgreementVersion,
  updateAgreementVersion,
} from './agreements/application/agreement-drafts.js';
export {
  approveAgreementVersion,
  recordSignedEvidence,
  withdrawAgreementVersion,
} from './agreements/application/agreement-signing.js';
export {
  readAgreementVersion,
  readFranchiseAgreement,
} from './agreements/application/agreement-views.js';
// The term of a signed version, for finance's royalty rules (Milestone 2 task 20).
export { signedAgreementTerm } from './agreements/application/agreement-terms.js';
export type { SignedAgreementTerm } from './agreements/application/agreement-terms.js';
export {
  grantTerritoryRight,
  removeTerritoryRight,
} from './agreements/application/territory-rights.js';
export type {
  AgreementCaller,
  AgreementWrite,
  VersionOutcome,
} from './agreements/application/agreement-access.js';
export { submitCentreRequest } from './agreements/application/centre-requests.js';
export type { CentreRequestCaller } from './agreements/application/centre-requests.js';
export {
  PHASE_ONE_TYPES,
  REQUIRED_APPROVALS,
  approvalBlocker,
  defaultRightPeriod,
  termsProblem,
} from './agreements/domain/agreement-rules.js';
export {
  ESignatureError,
  UnconfiguredESignatureProvider,
} from './agreements/domain/e-signature.js';
export type {
  ESignatureProvider,
  SignatureRecord,
  SignedDocument,
} from './agreements/domain/e-signature.js';
export { createESignatureProvider } from './agreements/infrastructure/e-signature-factory.js';
export { LocalFakeESignatureProvider } from './agreements/infrastructure/local-fake-e-signature.js';
// The agreement half of the enrollment gate (task 16, FMS-02, FMS-03).
export {
  AGREEMENT_REFUSAL_CODES,
  agreementRefusal,
} from './agreements/application/agreement-gate.js';
export type { AgreementRefusalCode } from './agreements/application/agreement-gate.js';
// Onboarding and activation (task 21; FMS-07, OPS-05, HEF-12).
export { decideFundingCheck, submitFundingCheck } from './onboarding/application/funding-checks.js';
export { recordOnboardingTask } from './onboarding/application/onboarding-checklist.js';
export { readOnboarding } from './onboarding/application/onboarding-view.js';
export {
  approveTeachOutPlan,
  createTeachOutPlan,
} from './onboarding/application/teach-out-plans.js';
export {
  addTenantDomain,
  revokeTenantDomain,
  verifyTenantDomain,
} from './onboarding/application/tenant-domains.js';
export type { OnboardingOutcome } from './onboarding/application/onboarding-view.js';
export type {
  OnboardingCaller,
  OnboardingWrite,
} from './onboarding/application/onboarding-common.js';
export { listStaffChecks, recordStaffCheck } from './onboarding/application/staff-checks.js';
export {
  approveLifecycleChange,
  contractFranchise,
  readActivationReadiness,
  readLifecycleChange,
  rejectLifecycleChange,
  requestActivation,
  requestExit,
  requestExpiry,
  requestReinstatement,
  requestTermination,
  reviewSuspension,
  startOnboarding,
  suspendFranchise,
} from './onboarding/application/franchise-lifecycle.js';
export {
  ONBOARDING_TASK_CODES,
  enrolmentRoseBeyondLimit,
  fundingOutcome,
  rechecksDue,
  requiredFunding,
  txtProvesControl,
} from './onboarding/domain/onboarding-rules.js';
export { DomainLookupError } from './onboarding/domain/domain-verifier.js';
export type { DomainVerifier } from './onboarding/domain/domain-verifier.js';
// The teach-out half of the enrollment gate (task 21, HEF-12, Decisions 44).
export {
  TEACH_OUT_REFUSAL_CODES,
  teachOutRefusal,
} from './onboarding/application/teach-out-gate.js';
export type { TeachOutRefusalCode } from './onboarding/application/teach-out-gate.js';
// The worker's scheduled checks (task 21, Decisions 44, PR #47 (e)).
export {
  FRANCHISE_QUEUE,
  franchiseJobSet,
  openDueTeachOutRechecks,
} from './onboarding/application/onboarding-jobs.js';
// HQ approvers' downloads of a case's evidence (task 6b, Decisions 53).
export {
  downloadAgreementEvidence,
  downloadApplicationEvidence,
  downloadFundingEvidence,
  downloadOnboardingEvidence,
  downloadTeachOutPlanDocument,
} from './case-evidence/application/case-evidence.js';
export type { EvidenceCaller } from './case-evidence/application/case-evidence.js';
// The franchise dashboard (task 34, SRS OPS-01, §27).
export { readFranchiseDashboard } from './dashboard/application/dashboard.js';
export type { DashboardCaller } from './dashboard/application/dashboard.js';
// Renewal reminders, remediation and the renewal decision (task 50, FMS-10).
export { agreementLapsed, decideRenewal, openRenewalCase } from './renewal/application/renewal.js';
export {
  createRemediationItem,
  decideRemediationItem,
  submitRemediationEvidence,
} from './renewal/application/remediation.js';
export { readFranchiseRenewal } from './renewal/application/renewal-reads.js';
export type { RenewalOutcome } from './renewal/application/renewal-steps.js';
// The franchise's own side (owner decision 2026-12-24).
export {
  readOwnRenewal,
  submitOwnRemediationEvidence,
} from './renewal/application/franchise-remediation.js';
export {
  addDays,
  remediationOverdue,
  renewalMilestoneDue,
  renewalTermProblem,
} from './renewal/domain/renewal-rules.js';
export {
  escalateOverdueRemediation,
  publishRenewalNotices,
  readRenewalNotice,
  runRenewalReminders,
} from './renewal/application/renewal-jobs.js';
export type { RenewalNoticeFacts } from './renewal/application/renewal-jobs.js';
// The exit of an ended franchise (task 51, FMS-10, ExitPlan).
export {
  exitBlockers,
  moveExitStudents,
  openExitCase,
  readExitCase,
  removeExitAccess,
} from './exit/application/exit.js';
export type { ExitOutcome } from './exit/application/exit.js';
// The domains of an exited franchise are revoked at its offboarding (task 52).
export { revokeOffboardedDomains } from './onboarding/application/offboarding-domains.js';
