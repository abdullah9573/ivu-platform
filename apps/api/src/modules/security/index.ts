// Public entry point of the security module (Milestone 1 task 48): incident
// response support, starting with the affected-tenant query over the audit
// log (TEN-07). Other code imports it only through this file (ADR-009).
export { SecurityModule } from './security.module.js';
export type { SecurityModuleOptions } from './security.module.js';
export { AUDIT_READER_DATABASE } from './incidents/api/incidents-tokens.js';
export { findAffectedTenants } from './incidents/application/affected-tenants.js';
export type {
  AffectedTenantsDatabases,
  AffectedTenantsResult,
  IncidentCaller,
} from './incidents/application/affected-tenants.js';
export {
  INCIDENT_QUERY_PERMISSION,
  IncidentQueryError,
  MAX_INCIDENT_WINDOW_DAYS,
  checkIncidentWindow,
  incidentAuditScope,
} from './incidents/domain/incident-query.js';
export type {
  IncidentAuditScope,
  IncidentQueryErrorCode,
} from './incidents/domain/incident-query.js';
