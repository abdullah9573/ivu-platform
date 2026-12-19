import { writeSync } from 'node:fs';
import * as z from 'zod';

// Every environment variable the API reads is declared here, once. Each one
// must also be listed in /.env.example and in /turbo.json (apps/api/AGENTS.md).
/**
 * Hosts that may receive spans over plain http in production: loopback (an
 * ECS sidecar shares the task's network namespace, so it is reached on
 * localhost) and the Compose/ECS sidecar named `otel-collector`.
 */
export const OTLP_PLAINTEXT_HOSTS: readonly string[] = [
  'localhost',
  '127.0.0.1',
  '[::1]',
  'otel-collector',
];

/** A comma-separated list: items are trimmed, empty items are refused. */
function csvList<T extends z.ZodType<string, string>>(item: T) {
  return z
    .string()
    .transform((value) => value.split(',').map((part) => part.trim()))
    .pipe(z.array(item).min(1));
}

const baseSchema = z.object({
  // Required: picks safe behaviour (JSON logs in production, readable logs in
  // development). There is no default, so a forgotten setting stops startup.
  NODE_ENV: z.enum(['development', 'test', 'production']),
  // Local default is the loopback address; containers set 0.0.0.0.
  HOST: z.union([z.ipv4(), z.ipv6(), z.hostname()]).default('127.0.0.1'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  // OpenTelemetry: standard variable names, read only through this schema.
  OTEL_SERVICE_NAME: z.string().min(1).default('ivu-api'),
  // 'none' turns tracing off (the local default); 'otlp' sends spans to a
  // collector; 'console' prints them (debugging only).
  OTEL_TRACES_EXPORTER: z.enum(['none', 'otlp', 'console']).default('none'),
  OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: z
    .url({ protocol: /^https?$/ })
    .default('http://localhost:4318/v1/traces'),
  // Sign-in (Keycloak, platform/auth). Defaults match the local realm in
  // docker/keycloak/realm-ivu.json. Production must set https URLs.
  // Exact `iss` value the tokens must carry.
  AUTH_ISSUER: z.url({ protocol: /^https?$/ }).default('http://localhost:8180/realms/ivu'),
  // Where the signing keys are fetched. May differ from the issuer host when
  // the API reaches Keycloak on an internal address.
  AUTH_JWKS_URI: z
    .url({ protocol: /^https?$/ })
    .default('http://localhost:8180/realms/ivu/protocol/openid-connect/certs'),
  // Audience of person tokens (web clients) and of service tokens (workers).
  AUTH_PERSON_AUDIENCE: z.string().min(1).default('ivu-api'),
  AUTH_SERVICE_AUDIENCE: z.string().min(1).default('ivu-api-service'),
  // Client IDs (`azp`) allowed for each kind of token, comma-separated.
  AUTH_PERSON_CLIENT_IDS: csvList(z.string().min(1)).default(['ivu-applicant', 'ivu-staff']),
  AUTH_SERVICE_CLIENT_IDS: csvList(z.string().min(1)).default(['ivu-worker']),
  // Allowed signature algorithms: asymmetric only, never HS* or none.
  AUTH_ALGORITHMS: csvList(z.enum(['RS256', 'PS256', 'ES256', 'EdDSA'])).default(['RS256']),
  // Small clock skew allowed on exp, nbf and iat.
  AUTH_CLOCK_TOLERANCE_SECONDS: z.coerce.number().int().min(0).max(60).default(10),
  // Oldest accepted token, by iat: access tokens live 5 minutes (03 4.2).
  AUTH_MAX_TOKEN_AGE_SECONDS: z.coerce.number().int().min(60).max(900).default(300),
  // A privileged approval needs a sign-in no older than this (step-up).
  AUTH_STEP_UP_MAX_AGE_SECONDS: z.coerce.number().int().min(30).max(900).default(300),
  // PostgreSQL for the API's `app_api` login (database design D17, D21;
  // task 12: the sign-in guard reads accounts on every request). The user is
  // always app_api (one login role per pool); only its password is a setting.
  DATABASE_HOST: z.union([z.ipv4(), z.ipv6(), z.hostname()]).default('127.0.0.1'),
  DATABASE_PORT: z.coerce.number().int().min(1).max(65535).default(5432),
  DATABASE_NAME: z
    .string()
    .regex(/^[a-z][a-z0-9_]{0,62}$/)
    .default('ivu'),
  // TLS to the database: `on` (certificate verified) or `off` (local
  // containers only). Unset means on in production and off elsewhere.
  DATABASE_SSL: z.enum(['on', 'off']).optional(),
  // Required to start the API (apiDatabaseSettings); optional here so tools
  // that only parse settings do not need it.
  DATABASE_API_PASSWORD: z.string().min(1).optional(),
  DATABASE_POOL_MAX: z.coerce.number().int().min(1).max(100).default(10),
});

export const configSchema = baseSchema.superRefine((config, ctx) => {
  // Spans can hold route names, IDs and error messages: encrypt them in
  // transit outside the task (security review, 2026-12-17).
  const endpoint = URL.parse(config.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT);
  if (
    endpoint !== null &&
    config.NODE_ENV === 'production' &&
    endpoint.protocol === 'http:' &&
    !OTLP_PLAINTEXT_HOSTS.includes(endpoint.hostname)
  ) {
    ctx.addIssue({
      code: 'custom',
      path: ['OTEL_EXPORTER_OTLP_TRACES_ENDPOINT'],
      message: `must use https in production unless the host is one of: ${OTLP_PLAINTEXT_HOSTS.join(', ')}`,
    });
  }
  // Signing keys and the issuer must never travel over plain http in
  // production: a forged key set would let anyone sign tokens.
  if (config.NODE_ENV === 'production') {
    for (const name of ['AUTH_ISSUER', 'AUTH_JWKS_URI'] as const) {
      if (URL.parse(config[name])?.protocol !== 'https:') {
        ctx.addIssue({ code: 'custom', path: [name], message: 'must use https in production' });
      }
    }
  }
  // Database traffic holds personal data: never in clear text in production.
  if (config.NODE_ENV === 'production' && config.DATABASE_SSL === 'off') {
    ctx.addIssue({ code: 'custom', path: ['DATABASE_SSL'], message: 'must be on in production' });
  }
  // Person and service tokens are told apart by audience and client ID, so
  // the two sets must not overlap (threat model IDN-9).
  if (config.AUTH_PERSON_AUDIENCE === config.AUTH_SERVICE_AUDIENCE) {
    ctx.addIssue({
      code: 'custom',
      path: ['AUTH_SERVICE_AUDIENCE'],
      message: 'must differ from AUTH_PERSON_AUDIENCE',
    });
  }
  if (config.AUTH_PERSON_CLIENT_IDS.some((id) => config.AUTH_SERVICE_CLIENT_IDS.includes(id))) {
    ctx.addIssue({
      code: 'custom',
      path: ['AUTH_SERVICE_CLIENT_IDS'],
      message: 'must not share a client ID with AUTH_PERSON_CLIENT_IDS',
    });
  }
});

export type AppConfig = Readonly<z.infer<typeof configSchema>>;

/**
 * Thrown when the environment is invalid. The message names each bad variable
 * and the rule it broke, never the value: a value may be a secret.
 */
export class ConfigError extends Error {
  override readonly name = 'ConfigError';

  constructor(
    readonly variables: readonly string[],
    detail: string,
  ) {
    super(`Invalid configuration, startup stopped:\n${detail}`);
  }
}

export function parseConfig(env: Readonly<Record<string, string | undefined>>): AppConfig {
  return Object.freeze(parseWith(configSchema, env));
}

/** Connection settings of the API's `app_api` pool, from the validated config. */
export interface ApiDatabaseSettings {
  readonly host: string;
  readonly port: number;
  readonly database: string;
  readonly user: 'app_api';
  readonly password: string;
  readonly ssl: false | { readonly rejectUnauthorized: true };
  readonly max: number;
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
  };
}

// The identity jobs (MFA enrolment, offboarding; task 12) have their own
// settings, read only by the job runner, never by the API: the Keycloak
// client `ivu-api-identity-admin` holds realm-management `manage-users`, so
// its secret must stay out of the API process (decision log 2026-12-17).
// TODO(M0-10): the worker process reads them when it runs the jobs.
export const identityJobConfigSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']),
  // The realm key set URL; the admin API base and realm are derived from it.
  AUTH_JWKS_URI: z
    .url({ protocol: /^https?$/ })
    .default('http://localhost:8180/realms/ivu/protocol/openid-connect/certs'),
  IDENTITY_JOBS_KEYCLOAK_ADMIN_CLIENT_ID: z.string().min(1).default('ivu-api-identity-admin'),
  IDENTITY_JOBS_KEYCLOAK_ADMIN_SECRET: z.string().min(16),
});

export type IdentityJobConfig = Readonly<z.infer<typeof identityJobConfigSchema>>;

/** Parses the identity job settings; the message never holds the secret. */
export function parseIdentityJobConfig(
  env: Readonly<Record<string, string | undefined>>,
): IdentityJobConfig {
  const config = parseWith(identityJobConfigSchema, env);
  if (config.NODE_ENV === 'production' && URL.parse(config.AUTH_JWKS_URI)?.protocol !== 'https:') {
    throw new ConfigError(['AUTH_JWKS_URI'], '  - AUTH_JWKS_URI: must use https in production');
  }
  return Object.freeze(config);
}

// The migration CLI (src/platform/db/migrations/cli.ts) has its own settings,
// separate from the API's: the API never reads the migrator credentials, and
// the migrator URL must log in as app_migrator (database design D17).
export const migratorConfigSchema = z.object({
  MIGRATOR_DATABASE_URL: z
    .url({ protocol: /^postgres(?:ql)?$/ })
    .refine((value) => URL.parse(value)?.username === 'app_migrator', {
      message: 'must log in as app_migrator',
    }),
});

export type MigratorConfig = Readonly<z.infer<typeof migratorConfigSchema>>;

export function parseMigratorConfig(
  env: Readonly<Record<string, string | undefined>>,
): MigratorConfig {
  return Object.freeze(parseWith(migratorConfigSchema, env));
}

function parseWith<Schema extends z.ZodType>(
  schema: Schema,
  env: Readonly<Record<string, string | undefined>>,
): z.infer<Schema> {
  const result = schema.safeParse(env);
  if (!result.success) {
    // Build the message only from the variable name and Zod's message. Zod
    // messages describe the expected type or options, not the input value.
    const problems = result.error.issues
      .map((issue) => ({ name: issue.path.map(String).join('.'), message: issue.message }))
      .sort((a, b) => a.name.localeCompare(b.name));
    const variables = [...new Set(problems.map((problem) => problem.name))];
    const detail = problems
      .map((problem) => `  - ${problem.name}: ${describe(problem.message, env[problem.name])}`)
      .join('\n');
    throw new ConfigError(variables, detail);
  }
  return result.data;
}

function describe(message: string, value: string | undefined): string {
  return value === undefined ? `missing (${message})` : message;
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
  warn: (text: string) => unknown = (text) => writeSync(2, text),
): void {
  if (env[MIGRATOR_VARIABLE] === undefined) return;
  if (env.NODE_ENV === 'production') {
    throw new ConfigError(
      [MIGRATOR_VARIABLE],
      `  - ${MIGRATOR_VARIABLE}: must not be set for the API in production; only the migration command uses it (D17)`,
    );
  }
  delete env[MIGRATOR_VARIABLE];
  warn(
    `Warning: ${MIGRATOR_VARIABLE} was set for the API and has been removed; keep it in /.env.migrator, read only by db:migrate.\n`,
  );
}

const IDENTITY_JOB_SECRET = 'IDENTITY_JOBS_KEYCLOAK_ADMIN_SECRET';

/**
 * The identity job secret (Keycloak `manage-users`) must never reach the
 * API process (decision log 2026-12-17). Outside production it is removed
 * with a warning; in production the API refuses to start.
 */
export function removeIdentityJobSecret(
  env: Record<string, string | undefined>,
  warn: (text: string) => unknown = (text) => writeSync(2, text),
): void {
  if (env[IDENTITY_JOB_SECRET] === undefined) return;
  if (env.NODE_ENV === 'production') {
    throw new ConfigError(
      [IDENTITY_JOB_SECRET],
      `  - ${IDENTITY_JOB_SECRET}: must not be set for the API in production; only the identity jobs use it`,
    );
  }
  delete env[IDENTITY_JOB_SECRET];
  warn(
    `Warning: ${IDENTITY_JOB_SECRET} was set for the API and has been removed; only the identity jobs read it.\n`,
  );
}

let loaded: AppConfig | undefined;

/**
 * Parses process.env once and returns the same object afterwards. The tracing
 * preload and main.ts share it, because both run in one module graph.
 */
export function loadConfig(): AppConfig {
  if (loaded === undefined) {
    removeMigratorSecret(process.env);
    removeIdentityJobSecret(process.env);
    loaded = parseConfig(process.env);
  }
  return loaded;
}

/**
 * Fail fast: prints a ConfigError and ends the process with exit code 1.
 * The write is synchronous so the message is never lost on exit. Any other
 * error is re-thrown unchanged.
 */
export function exitOnConfigError(
  error: unknown,
  write: (text: string) => unknown = (text) => writeSync(2, text),
): never {
  if (!(error instanceof ConfigError)) throw error;
  write(`${error.message}\n`);
  process.exit(1);
}
