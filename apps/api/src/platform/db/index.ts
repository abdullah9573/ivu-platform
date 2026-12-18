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
} from './context/transaction-context.js';
export { LOGIN_ROLES, MIGRATOR_ROLE, isLoginRole } from './roles.js';
export type { LoginRole } from './roles.js';
export { runDatabaseChecks, findChildPartitionGrants } from './checks/database-checks.js';
export type { CheckFinding } from './checks/database-checks.js';
