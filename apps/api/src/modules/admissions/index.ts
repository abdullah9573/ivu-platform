// Public entry point of the admissions module (Milestone 1 task 23): franchise
// leads with their consent, the duplicate-lead check and the HQ dispute
// queue (OPS-02). Applications, eligibility and offers come with tasks 24
// to 27. Other code imports it only through this file (ADR-009).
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
} from './leads/application/leads.js';
export type { LeadCaller, LeadOutcome, LeadWrite } from './leads/application/leads.js';
export { decideLeadDispute, listLeadDisputes } from './leads/application/lead-disputes.js';
export type { DisputeOutcome } from './leads/application/lead-disputes.js';
