// The CMS settings (Milestone 1 task 33): every environment variable the
// CMS reads is declared here once, read on first use and checked, so a
// missing value stops it instead of running half configured. Values come
// from the git-ignored .env locally and from Secrets Manager on AWS (task
// 11); none has a usable default for production.

/** The settings the CMS process needs. */
export interface CmsSettings {
  /** The CMS's own database, as its runtime login (never the migrator). */
  readonly databaseUrl: string;
  /** Payload's secret (its own signing of internal tokens), at least 32 characters. */
  readonly payloadSecret: string;
  /** The key of the CMS's own session cookie (HS256), at least 32 characters. */
  readonly sessionSecret: string;
  /** The public address of the CMS admin host (change 12: its own host). */
  readonly serverUrl: string;
  /** The Keycloak realm issuer the staff sign in through. */
  readonly keycloakIssuer: string;
  /** The Keycloak client of the staff (a public client with PKCE). */
  readonly keycloakClientId: string;
  /** The IVU API, asked with the staff member's own token for their permissions. */
  readonly apiBaseUrl: string;
}

function required(env: NodeJS.ProcessEnv, name: string, minLength = 1): string {
  const value = env[name];
  if (value === undefined || value.length < minLength) {
    throw new Error(`cms.config_invalid: ${name} must be set (at least ${minLength} characters)`);
  }
  return value;
}

function url(env: NodeJS.ProcessEnv, name: string): string {
  const value = required(env, name);
  const parsed = new URL(value);
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`cms.config_invalid: ${name} must be an http(s) URL`);
  }
  return value.replace(/\/$/, '');
}

/**
 * Placeholders for `next build` only (Next sets NEXT_PHASE): the build
 * compiles the admin and never connects or signs anything, and CI builds
 * without secrets. The running server reads the real values (the build
 * phase is never the server's), so these never serve a request.
 */
const BUILD_PLACEHOLDERS: CmsSettings = {
  databaseUrl: 'postgres://build-only.invalid/cms',
  payloadSecret: 'build-only-placeholder-never-used-at-run-time',
  sessionSecret: 'build-only-placeholder-never-used-at-run-time',
  serverUrl: 'http://build-only.invalid',
  keycloakIssuer: 'http://build-only.invalid/realms/ivu',
  keycloakClientId: 'build-only',
  apiBaseUrl: 'http://build-only.invalid',
};

/** Reads and checks the CMS settings. */
export function readCmsSettings(env: NodeJS.ProcessEnv = process.env): CmsSettings {
  if (env.NEXT_PHASE === 'phase-production-build') return BUILD_PLACEHOLDERS;
  return {
    databaseUrl: required(env, 'CMS_DATABASE_URL'),
    payloadSecret: required(env, 'CMS_PAYLOAD_SECRET', 32),
    sessionSecret: required(env, 'CMS_SESSION_SECRET', 32),
    serverUrl: url(env, 'CMS_SERVER_URL'),
    keycloakIssuer: url(env, 'CMS_KEYCLOAK_ISSUER'),
    keycloakClientId: required(env, 'CMS_KEYCLOAK_CLIENT_ID'),
    apiBaseUrl: url(env, 'CMS_API_BASE_URL'),
  };
}
