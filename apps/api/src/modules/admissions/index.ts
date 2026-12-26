// Public entry point of the admissions module: franchise leads with their
// consent, the duplicate-lead check and the HQ dispute queue (Milestone 1
// task 23, OPS-02), and the tenants' catalog entries with the public program
// catalog (Milestone 1 task 22), and applications with their documents
// (Milestone 1 task 24) with the HQ duplicate-person queue (Milestone 1
// task 25), and eligibility decisions with identity confirmations (Milestone
// 1 task 26), and offers, waitlisting and decision appeals with the
// applicant's notices (Milestone 1 task 27), and the equivalence and
// transfer-credit workflow (Milestone 1 task 56). Other code imports it only
// through this file (ADR-009).
export { AdmissionsModule } from './admissions.module.js';
export type { AdmissionsModuleOptions } from './admissions.module.js';
export { checkDuplicateLead } from './leads/application/check-duplicate-lead.js';
export { createLead } from './leads/application/create-lead.js';
export { LEAD_CONTACT_PURPOSE } from './leads/application/lead-access.js';
export type { LeadCaller, LeadOutcome, LeadWrite } from './leads/application/lead-access.js';
export { leadForm, listLeads, readLead } from './leads/application/lead-reads.js';
export { stepLead } from './leads/application/step-lead.js';
export { withdrawLeadConsent } from './leads/application/withdraw-lead-consent.js';
export { decideLeadDispute, listLeadDisputes } from './leads/application/lead-disputes.js';
export { readLeadDailyCap, setLeadDailyCap } from './leads/application/lead-daily-cap.js';
export type { LeadDailyCapOutcome } from './leads/application/lead-daily-cap.js';
export type { DisputeOutcome } from './leads/application/lead-disputes.js';
export {
  createCatalogEntry,
  listCatalogEntries,
  listMarketableIntakes,
  publishCatalogEntry,
  readCatalogEntry,
  withdrawCatalogEntry,
} from './catalog/application/catalog-entries.js';
export type { CatalogEntryOutcome, Clock } from './catalog/application/catalog-entries.js';
export {
  PUBLIC_CATALOG_GUARD,
  PublicCatalogGuard,
} from './catalog/application/public-catalog-guard.js';
export {
  listPublicCatalog,
  readPublicCatalogEntry,
  readPublicCatalogFilters,
} from './catalog/application/public-catalog.js';
export type { PublicCatalogListQuery } from './catalog/application/public-catalog.js';
export type { CatalogCaller, CatalogWriteRequest } from './catalog/application/catalog-access.js';
// The catalog entry routes, for the test that pins their permissions
// (src/catalog-permissions.spec.ts; owner decision on PR #76).
export { CatalogEntriesController } from './catalog/api/catalog-entries.controller.js';
export type {
  ApplicantCaller,
  ApplicantWrite,
  ApplicationClock,
  ApplicationOutcome,
  ApplicationStaffCaller,
} from './applications/application/application-access.js';
export { applicationProblem } from './applications/application/application-errors.js';
export {
  attachDocument,
  detachDocument,
} from './applications/application/application-documents.js';
export {
  leadKeysPending,
  shredConvertedLeads,
} from './applications/application/converted-leads.js';
export { createApplication } from './applications/application/create-application.js';
export {
  listOwnApplications,
  readOwnApplication,
} from './applications/application/own-applications.js';
export {
  acceptPrivacyNotice,
  readPrivacyNotice,
} from './applications/application/privacy-notice.js';
export { reassignApplication } from './applications/application/reassign-application.js';
export type { ReassignWrite } from './applications/application/reassign-application.js';
export { saveDraft } from './applications/application/save-draft.js';
export { submitApplication } from './applications/application/submit-application.js';
export type { SubmissionHooks } from './applications/application/submit-application.js';
export {
  listTenantApplications,
  readTenantApplication,
} from './applications/application/tenant-applications.js';
export { withdrawApplication } from './applications/application/withdraw-application.js';
export {
  decideDuplicatePerson,
  flagDuplicatePersons,
  listDuplicatePersons,
  readDuplicatePerson,
} from './duplicate-persons/application/duplicate-persons.js';
// Two-officer release of a linked flag (Milestone 1 task 28c).
export {
  completeLinkRelease,
  requestLinkRelease,
  withdrawLinkRelease,
} from './duplicate-persons/application/link-releases.js';
export type {
  DuplicatePersonAction,
  DuplicatePersonOutcome,
} from './duplicate-persons/application/duplicate-persons.js';
export {
  confirmApplicantIdentity,
  decideEligibilityException,
  evaluateEligibility,
  recordEligibilityCheck,
  requestEligibilityException,
} from './eligibility/application/eligibility.js';
export {
  listEligibilityExceptions,
  readHqEligibility,
  readOfferBlockers,
  readTenantEligibility,
} from './eligibility/application/eligibility-views.js';
export type {
  EligibilityOutcomeView,
  HqEligibilityWrite,
  TenantEligibilityWrite,
} from './eligibility/application/eligibility.js';
export type { EligibilityCaller } from './eligibility/application/eligibility-common.js';
// Staff document downloads (tasks 26 and 56), off until task 12's nosniff policy.
export { issueCreditTransferDocumentDownload } from './equivalence/application/credit-transfer-documents.js';
export { issueStaffDocumentDownload } from './eligibility/application/staff-documents.js';
export {
  createCreditTransferRequest,
  decideCreditTransfer,
} from './equivalence/application/equivalence.js';
export {
  listCreditTransferQueue,
  listTenantCreditTransfers,
  readApprovedTransferCredits,
  readCreditTransferCase,
} from './equivalence/application/equivalence-views.js';
export type { ApprovedTransferCredit } from './equivalence/application/equivalence-views.js';
export type {
  EquivalenceCaller,
  HqEquivalenceWrite,
  TenantEquivalenceWrite,
} from './equivalence/application/equivalence-common.js';
export { fileAppeal, respondToOffer } from './offers/application/applicant-decisions.js';
export { decideAppeal, listDecisionAppeals } from './offers/application/appeals.js';
export {
  decideConditionWaiver,
  listConditionWaivers,
  requestConditionWaiver,
} from './offers/application/condition-waivers.js';
export {
  decideApplication,
  decideOfferCondition,
  issueOffer,
  withdrawOffer,
} from './offers/application/counsellor-decisions.js';
export type {
  ApplicantOfferWrite,
  ApplicantOffersOutcome,
  HqOfferWrite,
  OfferApplicantCaller,
  OfferClock,
  OfferStaffCaller,
  StaffOffersOutcome,
  TenantOfferWrite,
} from './offers/application/offer-access.js';
export { expireOffers } from './offers/application/offer-expiry.js';
export { readHqOffers, readOwnOffers, readTenantOffers } from './offers/application/offer-views.js';
export {
  publishApplicantNotices,
  readApplicantNotice,
} from './offers/application/applicant-notices.js';
export type { ApplicantNoticeFacts } from './offers/application/applicant-notices.js';
// The franchise dashboard's admissions counts (Milestone 1 task 34).
export { readAdmissionsFunnel } from './dashboard/application/franchise-funnel.js';
export type { AdmissionsFunnel, FunnelWindow } from './dashboard/application/franchise-funnel.js';
export {
  ADMISSIONS_QUEUE,
  APPLICANT_LINK_BATCH,
  CATALOG_LISTING_BATCH,
  DEFERRED_SHRED_BATCH,
  admissionsJobSet,
  flagOpenDuplicatePersons,
  unindexWithdrawnApplicants,
  reconcileApplicantLinks,
  reconcileCatalogListings,
  deleteOffboardedLeadsAfterHold,
  shredReleasedConvertedLeads,
} from './admissions-jobs.js';
// The offboarding of an exited franchise (Milestone 1 task 52): its leads'
// data keys for destruction and its admissions rows for the export.
export {
  offboardingExportAdmissions,
  offboardingLeadCounts,
  offboardingLeads,
  deleteOffboardingLead,
} from './leads/application/offboarding-leads.js';
export type {
  OffboardingAdmissionsRow,
  OffboardingLead,
  OffboardingLeadCounts,
} from './leads/application/offboarding-leads.js';
// The deposit condition (Milestone 2 task 5): what finance needs to bill it.
export {
  alertPaidEndedDeposits,
  failOverdueDeposits,
  meetPaidDeposits,
  readDepositBillingFacts,
} from './offers/application/deposit-conditions.js';
export type { DepositBillingFacts } from './offers/application/deposit-conditions.js';
// The admissions side of a franchise's exit (Milestone 2 task 10): its
// catalog entries withdrawn, its live applications moved to HQ.
export {
  closeEndedFranchiseAdmissions,
  EXIT_ACCEPTED_PAGE,
  listExitAcceptedApplications,
} from './applications/application/franchise-exit.js';
export type { FranchiseAdmissionsClosed } from './applications/application/franchise-exit.js';
