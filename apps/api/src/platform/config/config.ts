import { writeSync } from 'node:fs';
import * as z from 'zod';
import {
  DEFAULT_CONNECTION_TIMEOUT_MS,
  MAX_CONNECTION_TIMEOUT_MS,
  MIN_CONNECTION_TIMEOUT_MS,
} from '../db/clients.js';
import { ConfigError, parseWith } from './config-error.js';
import { corsOriginProblem } from './cors-origins.js';
import {
  removeAuthzForeignKeys,
  removeIdentityJobSecret,
  removeMigratorSecret,
  removeRefdataSyncSecret,
} from './foreign-secrets.js';
import {
  booleanFlag,
  csvList,
  hostSetting,
  httpUrl,
  nodeEnv,
  openFgaClientId,
  openFgaTokenUrl,
  optionalSetting,
  portSetting,
  ulid,
} from './setting-types.js';

// Every environment variable the API and the worker processes read is
// declared here, once, except the worker's identity-job settings, which
// live with the command-line tools' settings in tool-configs.ts (the OpenFGA
// tools' in authz-configs.ts). Each one must also be listed in /.env.example
// and in /turbo.json (apps/api/AGENTS.md). This file is the public entry
// point of the settings: it re-exports the rest of platform/config.
export { ConfigError } from './config-error.js';
export { corsOriginProblem, isLoopbackHost } from './cors-origins.js';
export {
  removeAuthzForeignKeys,
  removeIdentityJobSecret,
  removeMigratorSecret,
  removeRefdataSyncSecret,
  removeWorkerForeignKeys,
} from './foreign-secrets.js';
export {
  apiAuthzSettings,
  apiCacheSettings,
  apiDatabaseSettings,
  apiHqDatabaseSettings,
  auditReaderDatabaseSettings,
} from './api-settings.js';
export type {
  ApiAuthzSettings,
  ApiCacheSettings,
  ApiDatabaseSettings,
  ApiHqDatabaseSettings,
  AuditReaderDatabaseSettings,
  OpenFgaClientCredentials,
} from './api-settings.js';
export {
  authzBootstrapConfigSchema,
  authzDeployConfigSchema,
  authzSyncConfigSchema,
  parseAuthzBootstrapConfig,
  parseAuthzDeployConfig,
  parseAuthzSyncConfig,
} from './authz-configs.js';
export type { AuthzBootstrapConfig, AuthzDeployConfig, AuthzSyncConfig } from './authz-configs.js';
export {
  identityJobConfigSchema,
  migratorConfigSchema,
  parseIdentityJobConfig,
  parseMigratorConfig,
  parseRefdataSyncConfig,
  refdataSyncConfigSchema,
  workerIdentityJobConfig,
} from './tool-configs.js';

/**
 * The settings that open a public path the edge must protect first (CAPTCHA
 * and a per-source rate rule, Milestone 1 task 12): each is refused in
 * production until then (owner decision 2026-12-18; task 33).
 */
export const EDGE_GATED_FLAGS = ['SELF_REGISTRATION_ENABLED', 'PUBLIC_INQUIRIES_ENABLED'] as const;
export type { IdentityJobConfig, MigratorConfig, RefdataSyncConfig } from './tool-configs.js';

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

/** Bucket names of the local emulator, refused in production. */
export const LOCAL_FILES_BUCKETS: readonly string[] = ['ivu-local-files'];

/** Malware scanners that are local stand-ins, never allowed in production. */
export const LOCAL_MALWARE_SCANNERS: readonly string[] = ['local-fake'];
/** Accounting export providers that are stand-ins, never allowed in production (task 17). */
export const LOCAL_ACCOUNTING_EXPORT_PROVIDERS: readonly string[] = ['csv-fake'];

/** E-signature providers that are stand-ins, never allowed in production (task 20). */
export const LOCAL_ESIGNATURE_PROVIDERS: readonly string[] = ['local-fake'];

/** Payment providers that are stand-ins, never allowed in production (task 31). */
export const LOCAL_PAYMENT_PROVIDERS: readonly string[] = ['fake'];

/** Video providers that are local stand-ins, never allowed in production (Milestone 2 task 26). */
export const LOCAL_VIDEO_PROVIDERS: readonly string[] = ['local-fake'];

/** Email providers that are local stand-ins, never allowed in production. */
export const LOCAL_EMAIL_PROVIDERS: readonly string[] = ['local-sink'];

const baseSchema = z.object({
  // Required: picks safe behaviour (JSON logs in production, readable logs in
  // development). There is no default, so a forgotten setting stops startup.
  NODE_ENV: nodeEnv,
  // Local default is the loopback address; containers set 0.0.0.0.
  HOST: hostSetting().default('127.0.0.1'),
  PORT: portSetting().default(3000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  // OpenTelemetry: standard variable names, read only through this schema.
  OTEL_SERVICE_NAME: z.string().min(1).default('ivu-api'),
  // 'none' turns tracing off (the local default); 'otlp' sends spans to a
  // collector; 'console' prints them (debugging only).
  OTEL_TRACES_EXPORTER: z.enum(['none', 'otlp', 'console']).default('none'),
  OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: httpUrl().default('http://localhost:4318/v1/traces'),
  // Sign-in (Keycloak, platform/auth). Defaults match the local realm in
  // docker/keycloak/realm-ivu.json. Production must set https URLs.
  // Exact `iss` value the tokens must carry.
  AUTH_ISSUER: httpUrl().default('http://localhost:8180/realms/ivu'),
  // Where the signing keys are fetched. May differ from the issuer host when
  // the API reaches Keycloak on an internal address.
  AUTH_JWKS_URI: httpUrl().default(
    'http://localhost:8180/realms/ivu/protocol/openid-connect/certs',
  ),
  // Audience of person tokens (web clients) and of service tokens (workers).
  AUTH_PERSON_AUDIENCE: z.string().min(1).default('ivu-api'),
  AUTH_SERVICE_AUDIENCE: z.string().min(1).default('ivu-api-service'),
  // Client IDs (`azp`) allowed for each kind of token, comma-separated.
  AUTH_PERSON_CLIENT_IDS: csvList(z.string().min(1)).default(['ivu-applicant', 'ivu-staff']),
  AUTH_SERVICE_CLIENT_IDS: csvList(z.string().min(1)).default(['ivu-worker']),
  // Person clients whose tokens may self-register (Milestone 1 task 2,
  // IDN-3): only the applicant client; each must be a person client.
  AUTH_REGISTRATION_CLIENT_IDS: csvList(z.string().min(1)).default(['ivu-applicant']),
  // Self-registration (POST /v1/registrations). Off unless set: public
  // registration stays closed until the edge CAPTCHA and the registration
  // rate limit are live (owner decision 2026-12-18; Milestone 1 task 12), so
  // production refuses `true` for now. Local development may turn it on.
  SELF_REGISTRATION_ENABLED: booleanFlag.default(false),
  // The public website inquiry route (POST /v1/inquiries, Milestone 1 task
  // 33). Off unless set, and refused in production until the edge CAPTCHA
  // and the per-source rate rule protect it, as self-registration.
  PUBLIC_INQUIRIES_ENABLED: booleanFlag.default(false),
  // Settings that choose an outside company end in _PROVIDER, _SCANNER or
  // _EXPORTER, are enums, and list their local fakes in a LOCAL_* list. Where
  // a setting can be off, the off value is `none`; a setting without `none`
  // (EMAIL_PROVIDER, MALWARE_SCANNER) must use a real provider in production.
  // The subprocessor register test (SEC-11, Milestone 1 task 49,
  // docs/security/subprocessors.md) finds them by that name.
  // Accounting exports (FINF-06; Milestone 1 task 17, Decisions 17 of the
  // milestone list): `none` until finance chooses the accounting system
  // (before Phase 2 settlements), or `csv-fake`, the in-memory CSV stand-in,
  // which is refused unless NODE_ENV is development or test (Milestone 1
  // rule "fakes never reach production").
  ACCOUNTING_EXPORT_PROVIDER: z.enum(['none', 'csv-fake']).default('none'),
  // Signed evidence of franchise agreements (FMS-06; Milestone 1 task 20,
  // Q-19): `none` until the owner chooses an e-signature provider (signing
  // then answers 503), or `local-fake`, which records an uploaded signed PDF
  // and is refused unless NODE_ENV is development or test (Milestone 1 rule
  // "fakes never reach production").
  ESIGNATURE_PROVIDER: z.enum(['none', 'local-fake']).default('none'),
  // Hosted checkout and signed payment webhooks (CMS-FIN-02, FINF-04;
  // Milestone 1 task 31, Q-7): `none` until the owner chooses a provider
  // (checkout then answers 503 and every webhook is refused), or `fake`, the
  // local stand-in, which is refused unless NODE_ENV is development or test
  // (Milestone 1 rule "fakes never reach production").
  PAYMENT_PROVIDER: z.enum(['none', 'fake']).default('none'),
  // The provider's webhook signing secret (HMAC-SHA256); required when
  // PAYMENT_PROVIDER is not `none`. From the secret store in AWS; locally a
  // placeholder in /.env. Never logged.
  PAYMENT_WEBHOOK_SECRET: optionalSetting(z.string().min(32).max(512)),
  // Video on demand (LMS-CLASS-02; Milestone 2 task 26): `none` until the
  // Mux adapter comes with the cloud work (wave 7; playback then answers
  // 503), or `local-fake`, which signs local playback URLs and is refused
  // unless NODE_ENV is development or test (rule "fakes never reach
  // production").
  VIDEO_PROVIDER: z.enum(['none', 'local-fake']).default('none'),
  // The key that signs playback URLs (HMAC-SHA256); required when
  // VIDEO_PROVIDER is not `none`. From the secret store in AWS; locally a
  // placeholder in /.env. Never logged.
  VIDEO_SIGNING_SECRET: optionalSetting(z.string().min(32).max(512)),
  // How long a signed playback URL lives (short-lived, LMS-CLASS-02).
  VIDEO_PLAYBACK_TTL_SECONDS: z.coerce.number().int().min(60).max(900).default(300),
  // How old a signed webhook may be (replay window, with the provider event
  // id kept once per account as the second wall; threat model INT-1).
  PAYMENT_WEBHOOK_TOLERANCE_SECONDS: z.coerce.number().int().min(30).max(900).default(300),
  // Webhook requests per provider and minute, counted before the account
  // lookup (INT-1, AUD-7); over it the answer is 429 and the provider retries.
  PAYMENT_WEBHOOK_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().min(1).max(100_000).default(600),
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
  DATABASE_HOST: hostSetting().default('127.0.0.1'),
  DATABASE_PORT: portSetting().default(5432),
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
  // The API's second login, app_api_hq (D17, D3): the only pool that may run
  // with all-tenant scope, used only by routes whose permission is marked
  // requires_global_scope (task 14: POST /v1/tenants). Required to start
  // (apiHqDatabaseSettings).
  DATABASE_API_HQ_PASSWORD: z.string().min(1).optional(),
  // The API's audit read login, app_audit_reader (D12, D17): only the
  // affected-tenant query of the security auditor uses it (Milestone 1
  // task 48, TEN-07). Optional: without it that one route answers 503 and
  // everything else runs (fail closed, decision log 2026-12-22).
  DATABASE_AUDIT_READER_PASSWORD: z.string().min(1).optional(),
  DATABASE_POOL_MAX: z.coerce.number().int().min(1).max(100).default(10),
  // How long a query waits for a pool connection, in milliseconds: a free
  // connection when the pool is full, or a new one being opened. The 5000
  // default keeps requests failing fast when the database is stuck or busy;
  // the slice tests set their own value (decision log 2026-12-21). Bounds
  // and default come from the pool settings.
  DATABASE_CONNECTION_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .min(MIN_CONNECTION_TIMEOUT_MS)
    .max(MAX_CONNECTION_TIMEOUT_MS)
    .default(DEFAULT_CONNECTION_TIMEOUT_MS),
  // Browser origins allowed to call the API with CORS (owner decision
  // 2026-12-19; threat model API-8): exact origins only, comma-separated
  // (`http://localhost:3100` locally). Unset means no origin is allowed.
  // Never `*`, `null`, a pattern or a path; production refuses http and
  // localhost origins.
  CORS_ALLOWED_ORIGINS: optionalSetting(csvList(z.string().min(1))),
  // Rate limits (threat model API-2, API-4, API-7, AUD-7): requests per
  // minute per signed-in principal (checked before the policy guard, so a
  // flood of denied requests is throttled before its audit writes) and per
  // tenant the request acts on.
  RATE_LIMIT_PRINCIPAL_PER_MINUTE: z.coerce.number().int().min(10).max(100_000).default(300),
  RATE_LIMIT_TENANT_PER_MINUTE: z.coerce.number().int().min(10).max(1_000_000).default(3_000),
  // OpenFGA for the policy guard (platform/authz; task 13). The API holds
  // only its own client secret (threat model FGA-1); store, model and
  // secret are required to start (apiAuthzSettings) and optional here so
  // tools that only parse settings do not need them.
  OPENFGA_API_URL: httpUrl().default('http://localhost:8090'),
  OPENFGA_STORE_ID: optionalSetting(ulid),
  // The reviewed model's id, deployed by CI (threat model FGA-2).
  OPENFGA_AUTHORIZATION_MODEL_ID: optionalSetting(ulid),
  // OpenFGA's per-method access control (Milestone 1 task 5, FGA-1): every
  // caller signs in with its own Keycloak client credentials at this token
  // endpoint, for tokens of the audience OpenFGA requires. Shared by the
  // API, the worker and the deploy command; each has its own client.
  OPENFGA_TOKEN_URL: openFgaTokenUrl,
  OPENFGA_TOKEN_AUDIENCE: z.string().min(1).default('openfga'),
  // The API's client (OpenFGA role `reader`: Check and ListObjects).
  OPENFGA_API_CLIENT_ID: openFgaClientId.default('ivu-openfga-api'),
  OPENFGA_API_CLIENT_SECRET: optionalSetting(z.string().min(16)),
  // A slower OpenFGA answer counts as a failure: the request gets 503 (FGA-6).
  OPENFGA_TIMEOUT_MS: z.coerce.number().int().min(100).max(10_000).default(2_000),
  // ListObjects result cap (FGA-6): at most the OpenFGA server's own cap
  // (OPENFGA_LIST_OBJECTS_MAX_RESULTS 500 in docker/openfga/compose.yaml).
  OPENFGA_LIST_OBJECTS_MAX_RESULTS: z.coerce.number().int().min(1).max(500).default(500),
  // HMAC key of the cached auth context, API only (threat model VK-1): at
  // least 32 characters of random text, used as UTF-8 bytes.
  AUTHZ_CONTEXT_SIGNING_KEY: optionalSetting(z.string().min(32)),
  // The private Ed25519 JWK (JSON) that signs the per-request scope of AI
  // gateway calls (Milestone 2 task 18a; platform/ai-scope). Unset means
  // no model call can be made. Checked when the signer is built.
  AI_CALL_SCOPE_SIGNING_JWK: optionalSetting(z.string().min(20).max(2000)),
  // Valkey (ElastiCache in AWS). Each process logs in as its own ACL user
  // (threat model VK-1): the API as `api` (keys ivu:api:* only, the signed
  // auth-context cache), the worker as `worker` (BullMQ keys only).
  VALKEY_HOST: hostSetting().default('127.0.0.1'),
  VALKEY_PORT: portSetting().default(6379),
  // TLS to ElastiCache; production requires it.
  VALKEY_TLS: booleanFlag.default(false),
  VALKEY_API_USERNAME: z
    .string()
    .regex(/^[a-z][a-z0-9_-]{0,31}$/)
    .default('api'),
  // Required to start the API (apiCacheSettings).
  VALKEY_API_PASSWORD: optionalSetting(z.string().min(1)),
  // AWS (S3 for files in the API and the worker; SNS, SQS and SES in the
  // worker). In AWS the task role gives the credentials.
  AWS_REGION: z
    .string()
    .regex(/^[a-z]{2}(?:-[a-z]+)+-\d$/)
    .default('us-east-1'),
  // Only for the local AWS emulator (docker/aws-emulator); refused in production.
  AWS_ENDPOINT_URL: httpUrl().optional(),
  // The private, versioned S3 bucket of uploaded documents (Milestone 1
  // task 6; docker/aws-emulator creates `ivu-local-files`). Object keys are
  // always built by the server under the tenant's prefix.
  FILES_BUCKET: z
    .string()
    .regex(/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/)
    .default('ivu-local-files'),
});

type BaseConfig = z.infer<typeof baseSchema>;

/** Adds one custom issue on `path`; the message names the rule, never the value. */
function issue(ctx: z.RefinementCtx, path: string, message: string): void {
  ctx.addIssue({ code: 'custom', path: [path], message });
}

/** A local stand-in starts only when the validated config says development or test. */
function refuseLocal(
  ctx: z.RefinementCtx,
  nodeEnvValue: string,
  value: string,
  locals: readonly string[],
  path: string,
  message: string,
): void {
  if (locals.includes(value) && nodeEnvValue !== 'development' && nodeEnvValue !== 'test') {
    issue(ctx, path, message);
  }
}

function refineTransport(config: BaseConfig, ctx: z.RefinementCtx): void {
  // Spans can hold route names, IDs and error messages: encrypt them in
  // transit outside the task (security review, 2026-12-17).
  const endpoint = URL.parse(config.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT);
  if (
    endpoint !== null &&
    config.NODE_ENV === 'production' &&
    endpoint.protocol === 'http:' &&
    !OTLP_PLAINTEXT_HOSTS.includes(endpoint.hostname)
  ) {
    issue(
      ctx,
      'OTEL_EXPORTER_OTLP_TRACES_ENDPOINT',
      `must use https in production unless the host is one of: ${OTLP_PLAINTEXT_HOSTS.join(', ')}`,
    );
  }
  // Signing keys and the issuer must never travel over plain http in
  // production: a forged key set would let anyone sign tokens.
  if (config.NODE_ENV === 'production') {
    for (const name of ['AUTH_ISSUER', 'AUTH_JWKS_URI'] as const) {
      if (URL.parse(config[name])?.protocol !== 'https:') {
        issue(ctx, name, 'must use https in production');
      }
    }
  }
  // Database traffic holds personal data: never in clear text in production.
  if (config.NODE_ENV === 'production' && config.DATABASE_SSL === 'off') {
    issue(ctx, 'DATABASE_SSL', 'must be on in production');
  }
}

function refineSignIn(config: BaseConfig, ctx: z.RefinementCtx): void {
  // Person and service tokens are told apart by audience and client ID, so
  // the two sets must not overlap (threat model IDN-9).
  if (config.AUTH_PERSON_AUDIENCE === config.AUTH_SERVICE_AUDIENCE) {
    issue(ctx, 'AUTH_SERVICE_AUDIENCE', 'must differ from AUTH_PERSON_AUDIENCE');
  }
  if (config.AUTH_PERSON_CLIENT_IDS.some((id) => config.AUTH_SERVICE_CLIENT_IDS.includes(id))) {
    issue(ctx, 'AUTH_SERVICE_CLIENT_IDS', 'must not share a client ID with AUTH_PERSON_CLIENT_IDS');
  }
  if (
    config.AUTH_REGISTRATION_CLIENT_IDS.some((id) => !config.AUTH_PERSON_CLIENT_IDS.includes(id))
  ) {
    issue(
      ctx,
      'AUTH_REGISTRATION_CLIENT_IDS',
      'every registration client must be one of AUTH_PERSON_CLIENT_IDS',
    );
  }
  // TODO(M1-12): allow them in production once the WAF CAPTCHA and the
  // per-source rate rule protect these public paths (platform/http
  // public-path-gate.ts).
  if (config.NODE_ENV === 'production') {
    for (const flag of EDGE_GATED_FLAGS) {
      if (config[flag]) {
        issue(
          ctx,
          flag,
          'must stay false in production until the edge CAPTCHA and the rate limit are live',
        );
      }
    }
  }
}

function refineStorage(config: BaseConfig, ctx: z.RefinementCtx): void {
  // The emulator endpoint (path-style, fixed test credentials) is never a
  // production setting: AWS clients there use the region's own endpoints.
  if (config.NODE_ENV === 'production' && config.AWS_ENDPOINT_URL !== undefined) {
    issue(ctx, 'AWS_ENDPOINT_URL', 'is for the local AWS emulator only; unset it in production');
  }
  // Bucket names are global: production must name its own bucket, never
  // fall back to the local emulator's (Milestone 1 task 6).
  if (config.NODE_ENV === 'production' && LOCAL_FILES_BUCKETS.includes(config.FILES_BUCKET)) {
    issue(ctx, 'FILES_BUCKET', 'must name the production files bucket, not the local one');
  }
}

function refineProviders(config: BaseConfig, ctx: z.RefinementCtx): void {
  const env = config.NODE_ENV;
  refuseLocal(
    ctx,
    env,
    config.ACCOUNTING_EXPORT_PROVIDER,
    LOCAL_ACCOUNTING_EXPORT_PROVIDERS,
    'ACCOUNTING_EXPORT_PROVIDER',
    'csv-fake is the accounting export stand-in for development and test only',
  );
  refuseLocal(
    ctx,
    env,
    config.ESIGNATURE_PROVIDER,
    LOCAL_ESIGNATURE_PROVIDERS,
    'ESIGNATURE_PROVIDER',
    'local-fake is the e-signature stand-in for development and test only',
  );
  refuseLocal(
    ctx,
    env,
    config.PAYMENT_PROVIDER,
    LOCAL_PAYMENT_PROVIDERS,
    'PAYMENT_PROVIDER',
    'fake is the payment provider stand-in for development and test only',
  );
  if (config.PAYMENT_PROVIDER !== 'none' && config.PAYMENT_WEBHOOK_SECRET === undefined) {
    issue(ctx, 'PAYMENT_WEBHOOK_SECRET', 'is required when PAYMENT_PROVIDER is set');
  }
  refuseLocal(
    ctx,
    env,
    config.VIDEO_PROVIDER,
    LOCAL_VIDEO_PROVIDERS,
    'VIDEO_PROVIDER',
    'local-fake is the video provider stand-in for development and test only',
  );
  if (config.VIDEO_PROVIDER !== 'none' && config.VIDEO_SIGNING_SECRET === undefined) {
    issue(ctx, 'VIDEO_SIGNING_SECRET', 'is required when VIDEO_PROVIDER is set');
  }
}

function refineBase(config: BaseConfig, ctx: z.RefinementCtx): void {
  refineTransport(config, ctx);
  refineSignIn(config, ctx);
  refineStorage(config, ctx);
  refineProviders(config, ctx);
  for (const origin of config.CORS_ALLOWED_ORIGINS ?? []) {
    const problem = corsOriginProblem(origin, config.NODE_ENV);
    // The message names the rule, never the value (a value is not a
    // secret here, but the rule is the same for every setting).
    if (problem !== undefined) issue(ctx, 'CORS_ALLOWED_ORIGINS', problem);
  }
}

/** The API's settings schema. */
export const configSchema = baseSchema.superRefine(refineBase);

/** The API's validated settings. */
export type AppConfig = Readonly<z.infer<typeof configSchema>>;

/** Parses the API's environment; throws ConfigError on any problem. */
export function parseConfig(env: Readonly<Record<string, string | undefined>>): AppConfig {
  return Object.freeze(parseWith(configSchema, env));
}

// The worker process (src/worker.ts) reads these on top of the shared ones.
// The API never reads them: it has no use for the worker's database or
// Valkey passwords (least privilege, D17).
const workerSchema = baseSchema.extend({
  // PostgreSQL: host, port, name and TLS (DATABASE_SSL on/off) are the
  // shared settings of the base schema; one login role per pool (D17, D21),
  // each with its own password.
  DATABASE_WORKER_PASSWORD: z.string().min(1),
  DATABASE_OUTBOX_RELAY_PASSWORD: z.string().min(1),
  // The audit sealer login (app_audit_sealer). Used in development only until
  // the KMS signer exists (Milestone 1 task 13); without it the worker does
  // not seal.
  DATABASE_AUDIT_SEALER_PASSWORD: z.string().min(1).optional(),
  // This database cluster's code on every audit seal (D12). Required outside
  // development, where a wrong default would mislabel real seals (R2 nit).
  AUDIT_CLUSTER_CODE: z
    .string()
    .regex(/^[a-z0-9][a-z0-9-]{0,31}$/)
    .optional(),
  // Valkey (BullMQ), as the worker's own ACL user (threat model VK-1); host,
  // port and VALKEY_TLS are the shared settings of the base schema.
  VALKEY_WORKER_USERNAME: z
    .string()
    .regex(/^[a-z][a-z0-9_-]{0,31}$/)
    .default('worker'),
  VALKEY_WORKER_PASSWORD: z.string().min(1),
  // SNS for domain events (the outbox relay, D13); AWS_REGION and
  // AWS_ENDPOINT_URL are shared settings of the base schema.
  DOMAIN_EVENTS_TOPIC_ARN: z.string().regex(/^arn:aws:sns:[a-z0-9-]+:\d{12}:[A-Za-z0-9_-]{1,256}$/),
  // The SQS queue the domain-event consumer reads, and its dead-letter queue
  // (docker/aws-emulator; task 13 starts the consumer with the OpenFGA sync).
  DOMAIN_EVENTS_QUEUE_URL: httpUrl(),
  DOMAIN_EVENTS_DLQ_URL: httpUrl(),
  // The OpenFGA tuple sync (task 13): the store, the pinned model and the
  // sync worker's own client (threat model FGA-1; OpenFGA roles `reader`
  // and `writer`, Milestone 1 task 5); never the API's client secret.
  OPENFGA_STORE_ID: ulid,
  OPENFGA_AUTHORIZATION_MODEL_ID: ulid,
  OPENFGA_SYNC_CLIENT_ID: openFgaClientId.default('ivu-openfga-sync'),
  OPENFGA_SYNC_CLIENT_SECRET: z.string().min(16),
  OPENFGA_SYNC_TIMEOUT_MS: z.coerce.number().int().min(100).max(60_000).default(10_000),
  // Email notifications (Milestone 1 task 7): `ses` (Amazon SES in AWS,
  // AWS_REGION) or `local-sink`, the local mail sink (docker/mailpit), which
  // is refused unless NODE_ENV is development or test (Milestone 1 rule
  // "fakes never reach production").
  EMAIL_PROVIDER: z.enum(['ses', 'local-sink']).default('local-sink'),
  // The sender address. Production refuses the reserved example domains.
  EMAIL_FROM_ADDRESS: z.email().max(254).default('notifications@example.com'),
  // The local mail sink's HTTP API (Mailpit's send API); used only with
  // EMAIL_PROVIDER=local-sink.
  EMAIL_LOCAL_SINK_URL: httpUrl().default('http://localhost:8025'),
  // The malware scanner of uploaded files (Milestone 1 task 6): `guardduty`
  // reads the scan result GuardDuty Malware Protection for S3 tags on each
  // object version, or `local-fake`, the local stand-in, which is refused
  // unless NODE_ENV is development or test (Milestone 1 rule "fakes never
  // reach production").
  MALWARE_SCANNER: z.enum(['guardduty', 'local-fake']).default('local-fake'),
});

type WorkerSettings = z.infer<typeof workerSchema>;

/**
 * Reserved names that can never be a real sender (RFC 2606, RFC 6761): the
 * example second-level domains and the .example, .test, .invalid and
 * .localhost top-level domains (review N3/DN2).
 */
const RESERVED_EMAIL_DOMAIN =
  /@(?:[^@]*\.)?(?:example\.(?:com|org|net)|example|test|invalid|localhost)\.?$/i;

/** The cluster code a development worker uses when none is set. */
export const DEVELOPMENT_AUDIT_CLUSTER_CODE = 'cell-local';

function refineWorkerProduction(config: WorkerSettings, ctx: z.RefinementCtx): void {
  if (config.NODE_ENV !== 'production') return;
  if (RESERVED_EMAIL_DOMAIN.test(config.EMAIL_FROM_ADDRESS)) {
    issue(
      ctx,
      'EMAIL_FROM_ADDRESS',
      'must be a real sender address in production, not a reserved example or test domain',
    );
  }
  // Passwords and job data must not cross the network in clear text; the
  // base rule already refuses DATABASE_SSL=off in production.
  if (!config.VALKEY_TLS) issue(ctx, 'VALKEY_TLS', 'must be true in production');
  for (const name of ['OPENFGA_API_URL', 'OPENFGA_TOKEN_URL'] as const) {
    if (URL.parse(config[name])?.protocol !== 'https:') {
      issue(ctx, name, 'must use https in production');
    }
  }
}

/** The worker's settings schema: the shared settings and the worker's own. */
export const workerConfigSchema = workerSchema.superRefine((config, ctx) => {
  refineBase(config, ctx);
  if (config.NODE_ENV !== 'development' && config.AUDIT_CLUSTER_CODE === undefined) {
    issue(ctx, 'AUDIT_CLUSTER_CODE', 'must be set outside development');
  }
  // The local mail sink and the fake malware scanner (which passes every
  // file without the EICAR marker) are stand-ins: they start only when the
  // validated config says development or test (Milestone 1 rule "fakes
  // never reach production", tasks 6 and 7).
  refuseLocal(
    ctx,
    config.NODE_ENV,
    config.EMAIL_PROVIDER,
    LOCAL_EMAIL_PROVIDERS,
    'EMAIL_PROVIDER',
    'local-sink is the local mail sink for development and test only; set ses',
  );
  refuseLocal(
    ctx,
    config.NODE_ENV,
    config.MALWARE_SCANNER,
    LOCAL_MALWARE_SCANNERS,
    'MALWARE_SCANNER',
    'local-fake is the local malware scanner for development and test only; set guardduty',
  );
  refineWorkerProduction(config, ctx);
});

/** The worker's validated settings. */
export type WorkerConfig = Readonly<z.infer<typeof workerConfigSchema>>;

/** True when the worker's database connections use TLS (unset: on in production). */
export function workerDatabaseTls(config: WorkerConfig): boolean {
  return (config.DATABASE_SSL ?? (config.NODE_ENV === 'production' ? 'on' : 'off')) === 'on';
}

/** Parses the worker's environment; throws ConfigError on any problem. */
export function parseWorkerConfig(env: Readonly<Record<string, string | undefined>>): WorkerConfig {
  return Object.freeze(parseWith(workerConfigSchema, env));
}

let loaded: AppConfig | undefined;

/**
 * Parses process.env once and returns the same object afterwards. The tracing
 * preload and main.ts share it, because both run in one module graph.
 */
export function loadConfig(): AppConfig {
  if (loaded === undefined) {
    removeMigratorSecret(process.env);
    removeRefdataSyncSecret(process.env);
    removeIdentityJobSecret(process.env);
    removeAuthzForeignKeys(process.env);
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
