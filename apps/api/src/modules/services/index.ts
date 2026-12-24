// Public entry point of the services module (Milestone 1 tasks 45 and 55;
// SRS OPS-09, REG-04, REG-06, CMS-SVC-02, NFR-06; data model 2.14): the
// safeguarding report route, its HQ officer and lead routes, the alert read
// of the notifications job, the helpdesk and its worker sweep. Other code
// imports it only through this file (ADR-009).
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
export {
  addMyTicketMessage,
  addStaffMessage,
  assignTicket,
  closeTicket,
  handOverCase,
  listMyTickets,
  listStaffTickets,
  openApplicantTicket,
  openStaffTicket,
  readMyTicket,
  readStaffTicket,
  referTicket,
  withdrawMyTicket,
} from './helpdesk/application/helpdesk.js';
export type {
  HelpdeskCaller,
  HelpdeskOutcomeOf,
  HelpdeskWrite,
  OpenTicketInput,
  SelfHelpdeskWrite,
  StaffSeat,
  TicketPageRequest,
} from './helpdesk/application/helpdesk.js';
// The franchise dashboard's ticket counts (Milestone 1 task 34).
export { readTicketFigures } from './helpdesk/application/ticket-figures.js';
export type { TicketFigures } from './helpdesk/application/ticket-figures.js';
export {
  HELPDESK_QUEUE,
  helpdeskJobSet,
  routeWaitingSensitiveCases,
} from './helpdesk/helpdesk-jobs.js';
