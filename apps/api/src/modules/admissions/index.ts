// Public entry point of the admissions module: franchise leads with their
// consent, the duplicate-lead check and the HQ dispute queue (Milestone 1
// task 23, OPS-02), and the tenants' catalog entries with the public program
// catalog (Milestone 1 task 22). Applications, eligibility and offers come
// with tasks 24 to 27. Other code imports it only through this file
// (ADR-009).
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
