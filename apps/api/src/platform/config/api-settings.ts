import { requireHttpsInProduction } from './authz-configs.js';
import type { AppConfig } from './config.js';
import { ConfigError } from './config-error.js';

// The API's connection settings, from the validated config: its database
// pools, the policy guard's OpenFGA client and its Valkey cache. Each
// throws a ConfigError (startup stops) rather than let requests through
// without the service it needs.

/** Connection settings of the API's `app_api` pool, from the validated config. */
export interface ApiDatabaseSettings {
  readonly host: string;
  readonly port: number;
  readonly database: string;
  readonly user: 'app_api';
  readonly password: string;
  readonly ssl: false | { readonly rejectUnauthorized: true };
  readonly max: number;
  readonly connectionTimeoutMillis: number;
}

/**
 * The `app_api` pool settings. Throws a ConfigError (startup stops) when the
 * password is missing: without the database the sign-in guard cannot read
 * accounts, and it must never fall back to letting requests through.
 */
export function apiDatabaseSettings(config: AppConfig): ApiDatabaseSettings {
  if (config.DATABASE_API_PASSWORD === undefined) {
    throw new ConfigError(
      ['DATABASE_API_PASSWORD'],
      '  - DATABASE_API_PASSWORD: missing (the API reads accounts on every request)',
    );
  }
  const ssl = config.DATABASE_SSL ?? (config.NODE_ENV === 'production' ? 'on' : 'off');
  return {
    host: config.DATABASE_HOST,
    port: config.DATABASE_PORT,
    database: config.DATABASE_NAME,
    user: 'app_api',
    password: config.DATABASE_API_PASSWORD,
    ssl: ssl === 'on' ? { rejectUnauthorized: true } : false,
    max: config.DATABASE_POOL_MAX,
    connectionTimeoutMillis: config.DATABASE_CONNECTION_TIMEOUT_MS,
  };
}

/** Connection settings of the API's `app_api_hq` pool (all-tenant routes, D3). */
export interface ApiHqDatabaseSettings extends Omit<ApiDatabaseSettings, 'user'> {
  readonly user: 'app_api_hq';
}

/**
 * The `app_api_hq` pool settings. Throws a ConfigError (startup stops) when
 * the password is missing: the routes that need all-tenant scope (D3 rule 1)
 * would otherwise fail on every call.
 */
export function apiHqDatabaseSettings(config: AppConfig): ApiHqDatabaseSettings {
  if (config.DATABASE_API_HQ_PASSWORD === undefined) {
    throw new ConfigError(
      ['DATABASE_API_HQ_PASSWORD'],
      '  - DATABASE_API_HQ_PASSWORD: missing (routes with all-tenant scope need the app_api_hq pool)',
    );
  }
  const base = apiDatabaseSettings({
    ...config,
    DATABASE_API_PASSWORD: config.DATABASE_API_HQ_PASSWORD,
  });
  // Few routes use it; a small pool keeps all-tenant sessions rare (D17).
  return { ...base, user: 'app_api_hq', max: Math.min(base.max, 4) };
}

/** Connection settings of the API's `app_audit_reader` pool (audit reads, D12). */
export interface AuditReaderDatabaseSettings extends Omit<ApiDatabaseSettings, 'user'> {
  readonly user: 'app_audit_reader';
}

/**
 * The `app_audit_reader` pool settings, or undefined when the password is
 * not set: the one route that reads the audit log then answers 503
 * (Milestone 1 task 48; decision log 2026-12-22). A small pool: the route
 * is for incident response only (TEN-07).
 */
export function auditReaderDatabaseSettings(
  config: AppConfig,
): AuditReaderDatabaseSettings | undefined {
  if (config.DATABASE_AUDIT_READER_PASSWORD === undefined) return undefined;
  const base = apiDatabaseSettings({
    ...config,
    DATABASE_API_PASSWORD: config.DATABASE_AUDIT_READER_PASSWORD,
  });
  return { ...base, user: 'app_audit_reader', max: Math.min(base.max, 2) };
}

/** One OpenFGA caller's client credentials (Milestone 1 task 5, FGA-1). */
export interface OpenFgaClientCredentials {
  readonly tokenUrl: string;
  readonly audience: string;
  readonly clientId: string;
  readonly clientSecret: string;
}

/** The policy guard's OpenFGA and cache-signing settings. */
export interface ApiAuthzSettings {
  readonly apiUrl: string;
  readonly storeId: string;
  readonly authorizationModelId: string;
  /** The API's own OpenFGA client (role `reader`). */
  readonly credentials: OpenFgaClientCredentials;
  readonly timeoutMs: number;
  readonly listObjectsMaxResults: number;
  readonly contextSigningKey: Buffer;
}

/**
 * The policy guard's settings. Throws a ConfigError (startup stops) when one
 * is missing: without OpenFGA or the signing key every request would be
 * refused, and the guard must never fall back to letting requests through.
 */
export function apiAuthzSettings(config: AppConfig): ApiAuthzSettings {
  const required = [
    'OPENFGA_STORE_ID',
    'OPENFGA_AUTHORIZATION_MODEL_ID',
    'OPENFGA_API_CLIENT_SECRET',
    'AUTHZ_CONTEXT_SIGNING_KEY',
  ] as const;
  const missing = required.filter((name) => config[name] === undefined);
  if (missing.length > 0) {
    throw new ConfigError(
      missing,
      missing.map((name) => `  - ${name}: missing (the policy guard needs it)`).join('\n'),
    );
  }
  // Authorization decisions, the client secret and the tokens must not
  // travel in clear text.
  requireHttpsInProduction(config);
  return {
    apiUrl: config.OPENFGA_API_URL,
    storeId: config.OPENFGA_STORE_ID!,
    authorizationModelId: config.OPENFGA_AUTHORIZATION_MODEL_ID!,
    credentials: {
      tokenUrl: config.OPENFGA_TOKEN_URL,
      audience: config.OPENFGA_TOKEN_AUDIENCE,
      clientId: config.OPENFGA_API_CLIENT_ID,
      clientSecret: config.OPENFGA_API_CLIENT_SECRET!,
    },
    timeoutMs: config.OPENFGA_TIMEOUT_MS,
    listObjectsMaxResults: config.OPENFGA_LIST_OBJECTS_MAX_RESULTS,
    contextSigningKey: Buffer.from(config.AUTHZ_CONTEXT_SIGNING_KEY!, 'utf8'),
  };
}

/** The API's Valkey connection, as the `api` ACL user (VK-1). */
export interface ApiCacheSettings {
  readonly host: string;
  readonly port: number;
  readonly username: string;
  readonly password: string;
  readonly tls: boolean;
}

/**
 * The API's Valkey settings. Throws a ConfigError (startup stops) when the
 * password is missing, or when TLS is off in production: the cache carries
 * the signed auth context.
 */
export function apiCacheSettings(config: AppConfig): ApiCacheSettings {
  if (config.VALKEY_API_PASSWORD === undefined) {
    throw new ConfigError(
      ['VALKEY_API_PASSWORD'],
      '  - VALKEY_API_PASSWORD: missing (the auth-context cache needs it)',
    );
  }
  if (config.NODE_ENV === 'production' && !config.VALKEY_TLS) {
    throw new ConfigError(['VALKEY_TLS'], '  - VALKEY_TLS: must be true in production');
  }
  return {
    host: config.VALKEY_HOST,
    port: config.VALKEY_PORT,
    username: config.VALKEY_API_USERNAME,
    password: config.VALKEY_API_PASSWORD,
    tls: config.VALKEY_TLS,
  };
}
