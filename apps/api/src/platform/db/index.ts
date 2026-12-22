// Public entry point of platform/db (ADR-009): database clients, the tenant
// context helper and the role list. Modules use these and never set the
// context themselves (database design D21).
export { createDatabaseClients, DatabaseSettingsError } from './clients.js';
export type {
  Database,
  DatabaseClients,
  DatabaseClientsSettings,
  PoolSettings,
} from './clients.js';
export {
  withTransactionContext,
  TransactionContextError,
  MAX_CONTEXT_TENANT_IDS,
} from './context/transaction-context.js';
export type {
  TransactionContext,
  ContextDatabase,
  ContextTransaction,
  TransactionContextOptions,
} from './context/transaction-context.js';
// authorizeGlobalScope() is not exported: only platform/authz mints
// all-tenant scope (review SEC-1; ESLint enforces it).
export type {
  GlobalScopeAuthorization,
  GlobalScopeGrant,
  GlobalScopeRequest,
} from './context/global-scope.js';
export { HQ_TENANT_ID } from './hq-tenant.js';
export { DatabaseModule, API_DATABASE, API_HQ_DATABASE } from './database.module.js';
export { LOGIN_ROLES, MIGRATOR_ROLE, isLoginRole } from './roles.js';
export type { LoginRole } from './roles.js';
export {
  runDatabaseChecks,
  findChildPartitionGrants,
  findPartitionShortfall,
} from './checks/database-checks.js';
export type { CheckFinding } from './checks/database-checks.js';
// The self-upload and franchise-application lock classes (Milestone 1
// task 19), for modules/files and modules/franchise.
export { FRANCHISE_APPLICATION_LOCK_CLASS, SELF_UPLOAD_LOCK_CLASS } from './advisory-locks.js';
// The session-date lock class (Milestone 1 task 22), for modules/sis.
export { SESSION_DATES_LOCK_CLASS } from './advisory-locks.js';
