// Public entry point of the services module (Milestone 1 task 45; SRS
// OPS-09, REG-04, CMS-SVC-02; data model 2.16): the safeguarding report
// route, its HQ officer and lead routes, and the alert read of the
// notifications job. Other code imports it only through this file (ADR-009).
export { ServicesModule } from './services.module.js';
export type { ServicesModuleOptions } from './services.module.js';
export {
  addCaseNote,
  closeCase,
  designateOfficers,
  grantCase,
  listEligibleOfficers,
  listLeadCases,
  listOfficerCases,
  readDesignation,
  readOfficerCase,
  readOwnReport,
  readOwnReportAsApplicant,
  readSafeguardingCaseAlert,
  reportConcern,
  reportConcernAsApplicant,
} from './safeguarding/application/safeguarding.js';
export type {
  CasePageRequest,
  ReportInput,
  SafeguardingCaller,
  SafeguardingCaseAlert,
  SafeguardingOutcomeOf,
  SafeguardingWrite,
} from './safeguarding/application/safeguarding.js';
