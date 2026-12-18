// Database roles (docs/architecture/02-database-design.md D17). The login
// roles are created by the migration
// db/migrations/roles/20261217000100_login_roles.pre.sql; this list must match
// it (the integration tests compare the two).

/** One login role and one pool per service (D17, D21). */
export const LOGIN_ROLES = [
  'app_api',
  'app_api_hq',
  'app_worker',
  'app_ai_gateway',
  'app_ai_tutor',
  'app_ai_grader',
  'app_scoring',
  'app_ai_ingest',
  'app_outbox_relay',
  'app_audit_sealer',
  'app_audit_reader',
  'app_reporting',
  'app_consistency',
  'app_refdata_sync',
] as const;

export type LoginRole = (typeof LOGIN_ROLES)[number];

/** Owns the tables and runs migrations only. Never used at runtime (D17). */
export const MIGRATOR_ROLE = 'app_migrator';

/** Logins an application process must never use. */
export const FORBIDDEN_RUNTIME_ROLES: readonly string[] = [MIGRATOR_ROLE, 'postgres', 'rdsadmin'];

/**
 * Server-side limits set on each login role by the roles migration
 * (`ALTER ROLE ... SET`). The idle-in-transaction and transaction timeouts
 * stop a stuck or long transaction from holding the xid8 horizon that the
 * audit sealer and the outbox relays read (threat model PG-11).
 */
export const LOGIN_ROLE_SETTINGS: Readonly<
  Record<
    LoginRole,
    { statementTimeout: string; transactionTimeout: string; idleInTransactionTimeout: string }
  >
> = {
  app_api: { statementTimeout: '15s', transactionTimeout: '60s', idleInTransactionTimeout: '60s' },
  app_api_hq: {
    statementTimeout: '15s',
    transactionTimeout: '60s',
    idleInTransactionTimeout: '60s',
  },
  app_worker: {
    statementTimeout: '60s',
    transactionTimeout: '300s',
    idleInTransactionTimeout: '60s',
  },
  app_ai_gateway: {
    statementTimeout: '15s',
    transactionTimeout: '60s',
    idleInTransactionTimeout: '60s',
  },
  app_ai_tutor: {
    statementTimeout: '15s',
    transactionTimeout: '60s',
    idleInTransactionTimeout: '60s',
  },
  app_ai_grader: {
    statementTimeout: '60s',
    transactionTimeout: '300s',
    idleInTransactionTimeout: '60s',
  },
  app_scoring: {
    statementTimeout: '60s',
    transactionTimeout: '300s',
    idleInTransactionTimeout: '60s',
  },
  app_ai_ingest: {
    statementTimeout: '60s',
    transactionTimeout: '300s',
    idleInTransactionTimeout: '60s',
  },
  app_outbox_relay: {
    statementTimeout: '60s',
    transactionTimeout: '300s',
    idleInTransactionTimeout: '60s',
  },
  app_audit_sealer: {
    statementTimeout: '60s',
    transactionTimeout: '300s',
    idleInTransactionTimeout: '60s',
  },
  app_audit_reader: {
    statementTimeout: '60s',
    transactionTimeout: '300s',
    idleInTransactionTimeout: '60s',
  },
  app_reporting: {
    statementTimeout: '300s',
    transactionTimeout: '900s',
    idleInTransactionTimeout: '60s',
  },
  app_consistency: {
    statementTimeout: '300s',
    transactionTimeout: '900s',
    idleInTransactionTimeout: '60s',
  },
  app_refdata_sync: {
    statementTimeout: '300s',
    transactionTimeout: '900s',
    idleInTransactionTimeout: '60s',
  },
};

export function isLoginRole(value: string): value is LoginRole {
  return (LOGIN_ROLES as readonly string[]).includes(value);
}

/**
 * Built-in `pg_*` roles that an `app_*` or `fn_*` role may hold, directly or
 * through another role. Empty: every built-in role reads, writes, signals or
 * monitors past RLS or past the role's own sessions, and PostgreSQL adds new
 * ones in new versions. Adding one needs a recorded decision.
 */
export const ALLOWED_BUILTIN_ROLES: readonly string[] = [];
