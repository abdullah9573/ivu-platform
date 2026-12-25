// Public entry point of the services module (Milestone 1 tasks 45 and 55;
// SRS OPS-09, REG-04, REG-06, CMS-SVC-02, NFR-06; data model 2.14): the
// safeguarding report route, its HQ officer and lead routes, the alert read
// of the notifications job, the helpdesk and its worker sweep. Other code
// imports it only through this file (ADR-009).
export { ServicesModule } from './services.module.js';
export type { ServicesModuleOptions } from './services.module.js';
export {
  readOwnReportAsApplicant,
  reportConcernAsApplicant,
} from './safeguarding/application/applicant-reports.js';
export { readSafeguardingCaseAlert } from './safeguarding/application/case-alerts.js';
export { designateOfficers, readDesignation } from './safeguarding/application/designations.js';
export {
  grantCase,
  listEligibleOfficers,
  listLeadCases,
} from './safeguarding/application/lead-cases.js';
export {
  addCaseNote,
  closeCase,
  listOfficerCases,
  readOfficerCase,
} from './safeguarding/application/officer-cases.js';
export { readOwnReport } from './safeguarding/application/own-reports.js';
export { reportConcern } from './safeguarding/application/report-concern.js';
export type { SafeguardingCaseAlert } from './safeguarding/application/case-alerts.js';
export type { ReportInput } from './safeguarding/application/own-reports.js';
export type {
  CasePageRequest,
  SafeguardingCaller,
  SafeguardingOutcomeOf,
  SafeguardingWrite,
} from './safeguarding/application/safeguarding-access.js';
export { destroyTicketKeysForErasure } from './helpdesk/application/ticket-erasure.js';
export type { TicketErasure } from './helpdesk/application/ticket-erasure.js';
export {
  addMyTicketMessage,
  listMyTickets,
  readMyTicket,
  withdrawMyTicket,
} from './helpdesk/application/my-tickets.js';
export { openApplicantTicket, openStaffTicket } from './helpdesk/application/open-ticket.js';
export {
  assignTicket,
  closeTicket,
  handOverCase,
  referTicket,
} from './helpdesk/application/staff-steps.js';
export {
  addStaffMessage,
  listStaffTickets,
  readStaffTicket,
} from './helpdesk/application/staff-tickets.js';
export type {
  HelpdeskCaller,
  HelpdeskOutcomeOf,
  HelpdeskWrite,
  OpenTicketInput,
  SelfHelpdeskWrite,
  StaffSeat,
  TicketPageRequest,
} from './helpdesk/application/helpdesk-access.js';
// The franchise dashboard's ticket counts (Milestone 1 task 34).
export { readTicketFigures } from './helpdesk/application/ticket-figures.js';
export type { TicketFigures } from './helpdesk/application/ticket-figures.js';
export {
  HELPDESK_QUEUE,
  TICKET_KEY_SWEEP,
  helpdeskJobSet,
  routeWaitingSensitiveCases,
} from './helpdesk/helpdesk-jobs.js';
