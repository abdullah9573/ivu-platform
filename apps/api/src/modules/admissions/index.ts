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
export {
  LEAD_CONTACT_PURPOSE,
  checkDuplicateLead,
  createLead,
  leadForm,
  listLeads,
  readLead,
  stepLead,
  withdrawLeadConsent,
} from './leads/application/leads.js';
export type { LeadCaller, LeadOutcome, LeadWrite } from './leads/application/leads.js';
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
  listPublicCatalog,
  readPublicCatalogEntry,
  readPublicCatalogFilters,
} from './catalog/application/public-catalog.js';
export type { PublicCatalogListQuery } from './catalog/application/public-catalog.js';
export type { CatalogCaller, CatalogWriteRequest } from './catalog/application/catalog-access.js';
// The catalog entry routes, for the test that pins their permissions
// (src/catalog-permissions.spec.ts; owner decision on PR #76).
export { CatalogEntriesController } from './catalog/api/catalog-entries.controller.js';
export {
  acceptPrivacyNotice,
  applicationProblem,
  attachDocument,
  createApplication,
  detachDocument,
  listOwnApplications,
  listTenantApplications,
  readOwnApplication,
  readPrivacyNotice,
  readTenantApplication,
  reassignApplication,
  saveDraft,
  leadKeysPending,
  shredConvertedLeads,
  submitApplication,
  withdrawApplication,
} from './applications/application/applications.js';
export type {
  ApplicantCaller,
  ApplicantWrite,
  ApplicationClock,
  ApplicationOutcome,
  ApplicationStaffCaller,
  ReassignWrite,
  SubmissionHooks,
} from './applications/application/applications.js';
export {
  decideDuplicatePerson,
  flagDuplicatePersons,
  listDuplicatePersons,
  readDuplicatePerson,
} from './duplicate-persons/application/duplicate-persons.js';
export type {
  DuplicatePersonAction,
  DuplicatePersonOutcome,
} from './duplicate-persons/application/duplicate-persons.js';
export {
  confirmApplicantIdentity,
  decideEligibilityException,
  evaluateEligibility,
  issueStaffDocumentDownload,
  listEligibilityExceptions,
  readHqEligibility,
  readOfferBlockers,
  readTenantEligibility,
  recordEligibilityCheck,
  requestEligibilityException,
} from './eligibility/application/eligibility.js';
export type {
  EligibilityCaller,
  EligibilityOutcomeView,
  HqEligibilityWrite,
  TenantEligibilityWrite,
} from './eligibility/application/eligibility.js';
export {
  createCreditTransferRequest,
  decideCreditTransfer,
  issueCreditTransferDocumentDownload,
  listCreditTransferQueue,
  listTenantCreditTransfers,
  readApprovedTransferCredits,
  readCreditTransferCase,
} from './equivalence/application/equivalence.js';
export type {
  ApprovedTransferCredit,
  EquivalenceCaller,
  HqEquivalenceWrite,
  TenantEquivalenceWrite,
} from './equivalence/application/equivalence.js';
export {
  decideAppeal,
  decideApplication,
  decideConditionWaiver,
  decideOfferCondition,
  expireOffers,
  fileAppeal,
  issueOffer,
  listConditionWaivers,
  listDecisionAppeals,
  readHqOffers,
  readOwnOffers,
  readTenantOffers,
  requestConditionWaiver,
  respondToOffer,
  withdrawOffer,
} from './offers/application/offers.js';
export type {
  ApplicantOfferWrite,
  ApplicantOffersOutcome,
  HqOfferWrite,
  OfferApplicantCaller,
  OfferClock,
  OfferStaffCaller,
  StaffOffersOutcome,
  TenantOfferWrite,
} from './offers/application/offers.js';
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
