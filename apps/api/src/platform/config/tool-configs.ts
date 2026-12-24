import * as z from 'zod';
import { ConfigError, parseWith, requireHttpsUrls } from './config-error.js';
import { databaseUrlFor, httpUrl, nodeEnv } from './setting-types.js';

// Settings of the processes other than the API: the worker's identity jobs,
// the migration CLI and the reference-data sync. Each has its own schema,
// so no other process ever reads these secrets.

/** The identity job secret (Keycloak `manage-users`), read only by the worker. */
export const IDENTITY_JOB_SECRET = 'IDENTITY_JOBS_KEYCLOAK_ADMIN_SECRET';

// The identity jobs (MFA enrolment, login-policy sync, offboarding; tasks
// 12 and 14) have their own settings, read only by the worker process,
// never by the API: the Keycloak client `ivu-api-identity-admin` holds
// realm-management `manage-users`, so its secret must stay out of the API
// process (decision log 2026-12-17). Locally the worker reads it from its
// own git-ignored file `/.env.identity-jobs` (placeholder
// `identity-jobs.env.example`), so the API never sees it (task 14).
/** Settings of the worker's identity jobs. */
export const identityJobConfigSchema = z.object({
  NODE_ENV: nodeEnv,
  // The realm key set URL; the admin API base and realm are derived from it.
  AUTH_JWKS_URI: httpUrl().default(
    'http://localhost:8180/realms/ivu/protocol/openid-connect/certs',
  ),
  IDENTITY_JOBS_KEYCLOAK_ADMIN_CLIENT_ID: z.string().min(1).default('ivu-api-identity-admin'),
  IDENTITY_JOBS_KEYCLOAK_ADMIN_SECRET: z.string().min(16),
});

/** Validated identity job settings. */
export type IdentityJobConfig = Readonly<z.infer<typeof identityJobConfigSchema>>;

/** Parses the identity job settings; the message never holds the secret. */
export function parseIdentityJobConfig(
  env: Readonly<Record<string, string | undefined>>,
): IdentityJobConfig {
  return Object.freeze(
    requireHttpsUrls(parseWith(identityJobConfigSchema, env), ['AUTH_JWKS_URI']),
  );
}

/**
 * The worker's identity job settings (task 14): parsed when the secret is
 * set; refused when it is missing in production, because without the jobs
 * a new MFA-role holder is never enrolled and an offboarded person's
 * Keycloak sessions stay open. Outside production a missing secret only
 * turns the identity jobs off (the worker logs a warning). The secret is
 * removed from `env` once read, so nothing else in the process sees it.
 */
export function workerIdentityJobConfig(
  env: Record<string, string | undefined>,
): IdentityJobConfig | undefined {
  if (env[IDENTITY_JOB_SECRET] === undefined) {
    if (env.NODE_ENV === 'production') {
      throw new ConfigError(
        [IDENTITY_JOB_SECRET],
        `  - ${IDENTITY_JOB_SECRET}: missing (the worker's identity jobs need it in production)`,
      );
    }
    return undefined;
  }
  const config = parseIdentityJobConfig(env);
  delete env[IDENTITY_JOB_SECRET];
  return config;
}

// The migration CLI (src/platform/db/migrations/cli.ts) has its own settings,
// separate from the API's: the API never reads the migrator credentials, and
// the migrator URL must log in as app_migrator (database design D17).
/** Settings of the migration CLI. */
export const migratorConfigSchema = z.object({
  MIGRATOR_DATABASE_URL: databaseUrlFor('app_migrator'),
});

/** Validated migration CLI settings. */
export type MigratorConfig = Readonly<z.infer<typeof migratorConfigSchema>>;

/** Parses the migration CLI's settings; the message never holds the URL. */
export function parseMigratorConfig(
  env: Readonly<Record<string, string | undefined>>,
): MigratorConfig {
  return Object.freeze(parseWith(migratorConfigSchema, env));
}

// The reference-data sync (src/platform/refdata/cli.ts, Milestone 1 task 1)
// has its own setting, like the migrator: it logs in as app_refdata_sync,
// the only role that writes kind R tables (database design D2), so the API
// and the worker never hold it. Locally it lives in /.env.refdata-sync
// (example: /refdata-sync.env.example).
/** Settings of the reference-data sync command. */
export const refdataSyncConfigSchema = z.object({
  // Decides whether the fake test rows of refdata/fixtures/ may be applied:
  // only in development or test (fix round 1, D2).
  NODE_ENV: nodeEnv,
  REFDATA_SYNC_DATABASE_URL: databaseUrlFor('app_refdata_sync'),
});

/** Validated settings of the reference-data sync command. */
export type RefdataSyncConfig = Readonly<z.infer<typeof refdataSyncConfigSchema>>;

/** The reference-data sync's settings; the message never holds the URL. */
export function parseRefdataSyncConfig(
  env: Readonly<Record<string, string | undefined>>,
): RefdataSyncConfig {
  return Object.freeze(parseWith(refdataSyncConfigSchema, env));
}
