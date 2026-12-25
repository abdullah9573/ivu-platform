import { writeSync } from 'node:fs';
import { ConfigError } from './config-error.js';
import { IDENTITY_JOB_SECRET } from './tool-configs.js';

// Secrets a process must never hold (least privilege, D17, FGA-1, VK-1):
// outside production each is removed from the environment with a warning
// before anything else reads it; in production the process refuses to
// start instead.

/** Writes a warning to stderr, synchronously so it is never lost. */
type Warn = (text: string) => unknown;

const stderr: Warn = (text) => writeSync(2, text);

/**
 * Removes every one of `names` that is set: in production it throws a
 * ConfigError with `refusal` for each instead; otherwise it deletes them
 * and warns once with `warning`.
 */
function removeForeign(
  env: Record<string, string | undefined>,
  names: readonly string[],
  refusal: string,
  warning: (present: readonly string[]) => string,
  warn: Warn,
): void {
  const present = names.filter((name) => env[name] !== undefined);
  if (present.length === 0) return;
  if (env.NODE_ENV === 'production') {
    throw new ConfigError(present, present.map((name) => `  - ${name}: ${refusal}`).join('\n'));
  }
  for (const name of present) delete env[name];
  warn(warning(present));
}

const MIGRATOR_VARIABLE = 'MIGRATOR_DATABASE_URL';

/**
 * The migrator credentials (`/.env.migrator`) are for the migration command
 * only (D17: app_migrator is never used at runtime). If they reach the API's
 * environment anyway, they are removed before anything else reads it, with a
 * warning; in production the API refuses to start instead.
 */
export function removeMigratorSecret(
  env: Record<string, string | undefined>,
  warn: Warn = stderr,
): void {
  removeForeign(
    env,
    [MIGRATOR_VARIABLE],
    'must not be set for the API in production; only the migration command uses it (D17)',
    () =>
      `Warning: ${MIGRATOR_VARIABLE} was set for the API and has been removed; keep it in /.env.migrator, read only by db:migrate.\n`,
    warn,
  );
}

const REFDATA_SYNC_VARIABLE = 'REFDATA_SYNC_DATABASE_URL';

/**
 * The reference-data sync credentials (`/.env.refdata-sync`) are for the
 * sync command only: app_refdata_sync writes kind R tables (D2), which no
 * runtime process may do. If they reach the API's or the worker's
 * environment, they are removed with a warning; in production the process
 * refuses to start instead (Milestone 1 task 1).
 */
export function removeRefdataSyncSecret(
  env: Record<string, string | undefined>,
  warn: Warn = stderr,
): void {
  removeForeign(
    env,
    [REFDATA_SYNC_VARIABLE],
    'must not be set for the API or the worker in production; only refdata:apply uses it (D2)',
    () =>
      `Warning: ${REFDATA_SYNC_VARIABLE} was set and has been removed; keep it in /.env.refdata-sync, read only by refdata:apply.\n`,
    warn,
  );
}

/**
 * The identity job secret (Keycloak `manage-users`) must never reach the
 * API process (decision log 2026-12-17); only the worker reads it (task 14).
 * Outside production it is removed with a warning; in production the API
 * refuses to start.
 */
export function removeIdentityJobSecret(
  env: Record<string, string | undefined>,
  warn: Warn = stderr,
): void {
  removeForeign(
    env,
    [IDENTITY_JOB_SECRET],
    "must not be set for the API in production; only the worker's identity jobs read it",
    () =>
      `Warning: ${IDENTITY_JOB_SECRET} was set for the API and has been removed; only the worker's identity jobs read it (keep it in /.env.identity-jobs).\n`,
    warn,
  );
}

/**
 * OpenFGA secrets that only the sync worker and the deploy command hold
 * (FGA-1), and the retired preshared keys of Milestone 0 (task 5 replaced
 * them with client credentials; no process reads them any more).
 */
const AUTHZ_FOREIGN_KEYS = [
  'OPENFGA_SYNC_CLIENT_SECRET',
  'OPENFGA_DEPLOY_CLIENT_SECRET',
  'OPENFGA_API_KEY',
  'OPENFGA_SYNC_KEY',
  'OPENFGA_DEPLOY_KEY',
] as const;

/**
 * The tuple-sync and model-deploy secrets can write to OpenFGA, so they
 * must never reach the API process (threat model FGA-1). Outside production
 * they are removed with a warning; in production the API refuses to start.
 */
export function removeAuthzForeignKeys(
  env: Record<string, string | undefined>,
  warn: Warn = stderr,
): void {
  removeForeign(
    env,
    AUTHZ_FOREIGN_KEYS,
    'must not be set for the API in production (FGA-1)',
    (present) =>
      `Warning: ${present.join(', ')} was set for the API and has been removed; only the OpenFGA sync worker and the deploy command read it.\n`,
    warn,
  );
}

/** Secrets of the API that the worker never holds (FGA-1, VK-1). */
const WORKER_FOREIGN_KEYS = [
  'OPENFGA_API_CLIENT_SECRET',
  'OPENFGA_DEPLOY_CLIENT_SECRET',
  // Retired preshared keys of Milestone 0 (Milestone 1 task 5).
  'OPENFGA_API_KEY',
  'OPENFGA_SYNC_KEY',
  'OPENFGA_DEPLOY_KEY',
  'AUTHZ_CONTEXT_SIGNING_KEY',
  // The AI call scope signing key (Milestone 2 task 18a): no worker code
  // calls the gateway yet; a worker caller gets its own key and key id.
  'AI_CALL_SCOPE_SIGNING_JWK',
  // The API's database logins (task 14 review S2): the worker has its own
  // and must never act as app_api or, with all-tenant scope, app_api_hq.
  'DATABASE_API_PASSWORD',
  'DATABASE_API_HQ_PASSWORD',
  // The API's audit read login (Milestone 1 task 48): the worker never reads the audit log.
  'DATABASE_AUDIT_READER_PASSWORD',
] as const;

/**
 * The API's OpenFGA key, cache-signing key and database passwords, and the
 * model-deploy key, must never reach the worker process: with the signing key the worker could
 * forge cached auth contexts (VK-1). Outside production they are removed
 * with a warning; in production the worker refuses to start.
 */
export function removeWorkerForeignKeys(
  env: Record<string, string | undefined>,
  warn: Warn = stderr,
): void {
  removeForeign(
    env,
    WORKER_FOREIGN_KEYS,
    'must not be set for the worker in production (FGA-1, VK-1)',
    (present) => `Warning: ${present.join(', ')} was set for the worker and has been removed.\n`,
    warn,
  );
}
