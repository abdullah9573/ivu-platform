import { writeSync } from 'node:fs';
import * as z from 'zod';
import {
  DEFAULT_CONNECTION_TIMEOUT_MS,
  MAX_CONNECTION_TIMEOUT_MS,
  MIN_CONNECTION_TIMEOUT_MS,
} from '../db/clients.js';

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

/** An OpenFGA store or model id (a ULID, upper case). */
const ulid = z.string().regex(/^[0-9A-HJKMNP-TV-Z]{26}$/);

/** An unset optional setting may also be written as `NAME=` (empty). */
function optionalSetting<T extends z.ZodType>(schema: T) {
  return z.preprocess((value) => (value === '' ? undefined : value), schema.optional());
}

/** `true` or `false`, exactly. */
const booleanFlag = z.enum(['true', 'false']).transform((value) => value === 'true');

/**
 * The token endpoint of the OpenFGA callers' client credentials (Milestone 1
 * task 5): a full URL with a path, because the OpenFGA SDK appends
 * `/oauth/token` to a URL without one.
 */
const openFgaTokenUrl = z
  .url({ protocol: /^https?$/ })
  .refine((value) => !/^\/*$/.test(new URL(value).pathname), 'must include the token path')
  .default('http://localhost:8180/realms/ivu/protocol/openid-connect/token');

/** A Keycloak client ID, as OpenFGA's access control names the caller (FGA-1). */
const openFgaClientId = z.string().regex(/^[a-z][a-z0-9-]{2,63}$/);

/** Bucket names of the local emulator, refused in production. */
export const LOCAL_FILES_BUCKETS: readonly string[] = ['ivu-local-files'];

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
  // Person clients whose tokens may self-register (Milestone 1 task 2,
  // IDN-3): only the applicant client; each must be a person client.
  AUTH_REGISTRATION_CLIENT_IDS: csvList(z.string().min(1)).default(['ivu-applicant']),
  // Self-registration (POST /v1/registrations). Off unless set: public
  // registration stays closed until the edge CAPTCHA and the registration
  // rate limit are live (owner decision 2026-12-18; Milestone 1 task 12), so
  // production refuses `true` for now. Local development may turn it on.
  SELF_REGISTRATION_ENABLED: booleanFlag.default(false),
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
  OPENFGA_API_URL: z.url({ protocol: /^https?$/ }).default('http://localhost:8090'),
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
  // Valkey (ElastiCache in AWS). Each process logs in as its own ACL user
  // (threat model VK-1): the API as `api` (keys ivu:api:* only, the signed
  // auth-context cache), the worker as `worker` (BullMQ keys only).
  VALKEY_HOST: z.union([z.ipv4(), z.ipv6(), z.hostname()]).default('127.0.0.1'),
  VALKEY_PORT: z.coerce.number().int().min(1).max(65535).default(6379),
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
  AWS_ENDPOINT_URL: z.url({ protocol: /^https?$/ }).optional(),
  // The private, versioned S3 bucket of uploaded documents (Milestone 1
  // task 6; docker/aws-emulator creates `ivu-local-files`). Object keys are
  // always built by the server under the tenant's prefix.
  FILES_BUCKET: z
    .string()
    .regex(/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/)
    .default('ivu-local-files'),
});

function refineBase(config: z.infer<typeof baseSchema>, ctx: z.RefinementCtx): void {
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
  if (
    config.AUTH_REGISTRATION_CLIENT_IDS.some((id) => !config.AUTH_PERSON_CLIENT_IDS.includes(id))
  ) {
    ctx.addIssue({
      code: 'custom',
      path: ['AUTH_REGISTRATION_CLIENT_IDS'],
      message: 'every registration client must be one of AUTH_PERSON_CLIENT_IDS',
    });
  }
  // TODO(M1-12): allow it in production once the WAF CAPTCHA and the
  // registration rate limit protect the registration path.
  if (config.NODE_ENV === 'production' && config.SELF_REGISTRATION_ENABLED) {
    ctx.addIssue({
      code: 'custom',
      path: ['SELF_REGISTRATION_ENABLED'],
      message:
        'must stay false in production until the edge CAPTCHA and registration rate limit are live',
    });
  }
  // The emulator endpoint (path-style, fixed test credentials) is never a
  // production setting: AWS clients there use the region's own endpoints.
  if (config.NODE_ENV === 'production' && config.AWS_ENDPOINT_URL !== undefined) {
    ctx.addIssue({
      code: 'custom',
      path: ['AWS_ENDPOINT_URL'],
      message: 'is for the local AWS emulator only; unset it in production',
    });
  }
  // Bucket names are global: production must name its own bucket, never
  // fall back to the local emulator's (Milestone 1 task 6).
  if (config.NODE_ENV === 'production' && LOCAL_FILES_BUCKETS.includes(config.FILES_BUCKET)) {
    ctx.addIssue({
      code: 'custom',
      path: ['FILES_BUCKET'],
      message: 'must name the production files bucket, not the local one',
    });
  }
  if (
    LOCAL_ACCOUNTING_EXPORT_PROVIDERS.includes(config.ACCOUNTING_EXPORT_PROVIDER) &&
    config.NODE_ENV !== 'development' &&
    config.NODE_ENV !== 'test'
  ) {
    ctx.addIssue({
      code: 'custom',
      path: ['ACCOUNTING_EXPORT_PROVIDER'],
      message: 'csv-fake is the accounting export stand-in for development and test only',
    });
  }
  if (
    LOCAL_ESIGNATURE_PROVIDERS.includes(config.ESIGNATURE_PROVIDER) &&
    config.NODE_ENV !== 'development' &&
    config.NODE_ENV !== 'test'
  ) {
    ctx.addIssue({
      code: 'custom',
      path: ['ESIGNATURE_PROVIDER'],
      message: 'local-fake is the e-signature stand-in for development and test only',
    });
  }
  if (
    LOCAL_PAYMENT_PROVIDERS.includes(config.PAYMENT_PROVIDER) &&
    config.NODE_ENV !== 'development' &&
    config.NODE_ENV !== 'test'
  ) {
    ctx.addIssue({
      code: 'custom',
      path: ['PAYMENT_PROVIDER'],
      message: 'fake is the payment provider stand-in for development and test only',
    });
  }
  if (config.PAYMENT_PROVIDER !== 'none' && config.PAYMENT_WEBHOOK_SECRET === undefined) {
    ctx.addIssue({
      code: 'custom',
      path: ['PAYMENT_WEBHOOK_SECRET'],
      message: 'is required when PAYMENT_PROVIDER is set',
    });
  }
  for (const origin of config.CORS_ALLOWED_ORIGINS ?? []) {
    const problem = corsOriginProblem(origin, config.NODE_ENV);
    if (problem !== undefined) {
      // The message names the rule, never the value (a value is not a
      // secret here, but the rule is the same for every setting).
      ctx.addIssue({ code: 'custom', path: ['CORS_ALLOWED_ORIGINS'], message: problem });
    }
  }
}

/**
 * True for a host only a developer's own machine (or nothing) serves:
 * localhost and *.localhost, 127.0.0.0/8, 0.0.0.0, the IPv6 loopback and
 * unspecified addresses, and IPv4-mapped loopback (task 14 review N1).
 */
export function isLoopbackHost(hostname: string): boolean {
  // A fully qualified name may end in one dot (`localhost.`): the same host (R2-N1).
  const host = hostname.toLowerCase().replace(/\.$/, '');
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host) || host === '0.0.0.0') return true;
  if (host === '[::1]' || host === '[::]') return true;
  // URL keeps IPv4-mapped and IPv4-compatible addresses in hex form:
  // [::ffff:7f00:1] and [::7f00:1] (R2-N1).
  return /^\[::(?:ffff:)?(?:7f[0-9a-f]{2}:[0-9a-f]{1,4}|127\.\d{1,3}\.\d{1,3}\.\d{1,3}|0:0)\]$/.test(
    host,
  );
}

/**
 * Why a CORS origin is not allowed, or undefined when it is (owner decision
 * 2026-12-19): an exact `scheme://host[:port]` with nothing after it, http
 * or https; never `*` or `null`; production allows only https and no
 * loopback host.
 */
export function corsOriginProblem(origin: string, nodeEnv: string): string | undefined {
  const url = URL.parse(origin);
  if (url === null || (url.protocol !== 'http:' && url.protocol !== 'https:')) {
    return 'each origin must be an http or https origin';
  }
  // Host names and IP literals only: never a wildcard or other pattern.
  if (!/^(?:[a-z0-9-]+(?:\.[a-z0-9-]+)*|\[[0-9a-f:.]+\])$/.test(url.hostname)) {
    return 'each origin must name one host: no wildcard or pattern';
  }
  if (url.origin !== origin) {
    return 'each origin must be exactly scheme://host[:port], lower case, without a path or a trailing slash';
  }
  if (nodeEnv === 'production' && url.protocol !== 'https:') {
    return 'each origin must use https in production';
  }
  if (nodeEnv === 'production' && isLoopbackHost(url.hostname)) {
    return 'a localhost origin is not allowed in production';
  }
  return undefined;
}

export const configSchema = baseSchema.superRefine(refineBase);

export type AppConfig = Readonly<z.infer<typeof configSchema>>;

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
  DOMAIN_EVENTS_QUEUE_URL: z.url({ protocol: /^https?$/ }),
  DOMAIN_EVENTS_DLQ_URL: z.url({ protocol: /^https?$/ }),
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
  EMAIL_LOCAL_SINK_URL: z.url({ protocol: /^https?$/ }).default('http://localhost:8025'),
  // The malware scanner of uploaded files (Milestone 1 task 6): `guardduty`
  // reads the scan result GuardDuty Malware Protection for S3 tags on each
  // object version, or `local-fake`, the local stand-in, which is refused
  // unless NODE_ENV is development or test (Milestone 1 rule "fakes never
  // reach production").
  MALWARE_SCANNER: z.enum(['guardduty', 'local-fake']).default('local-fake'),
});

/** Malware scanners that are local stand-ins, never allowed in production. */
export const LOCAL_MALWARE_SCANNERS: readonly string[] = ['local-fake'];
/** Accounting export providers that are stand-ins, never allowed in production (task 17). */
export const LOCAL_ACCOUNTING_EXPORT_PROVIDERS: readonly string[] = ['csv-fake'];

/** E-signature providers that are stand-ins, never allowed in production (task 20). */
export const LOCAL_ESIGNATURE_PROVIDERS: readonly string[] = ['local-fake'];

/** Payment providers that are stand-ins, never allowed in production (task 31). */
export const LOCAL_PAYMENT_PROVIDERS: readonly string[] = ['fake'];

/** Email providers that are local stand-ins, never allowed in production. */
export const LOCAL_EMAIL_PROVIDERS: readonly string[] = ['local-sink'];

/**
 * Reserved names that can never be a real sender (RFC 2606, RFC 6761): the
 * example second-level domains and the .example, .test, .invalid and
 * .localhost top-level domains (review N3/DN2).
 */
const RESERVED_EMAIL_DOMAIN =
  /@(?:[^@]*\.)?(?:example\.(?:com|org|net)|example|test|invalid|localhost)\.?$/i;

/** The cluster code a development worker uses when none is set. */
export const DEVELOPMENT_AUDIT_CLUSTER_CODE = 'cell-local';

export const workerConfigSchema = workerSchema.superRefine((config, ctx) => {
  refineBase(config, ctx);
  if (config.NODE_ENV !== 'development' && config.AUDIT_CLUSTER_CODE === undefined) {
    ctx.addIssue({
      code: 'custom',
      path: ['AUDIT_CLUSTER_CODE'],
      message: 'must be set outside development',
    });
  }
  // The local mail sink is a stand-in: it starts only when the validated
  // config says development or test (Milestone 1 rule "fakes never reach
  // production", task 7).
  if (
    LOCAL_EMAIL_PROVIDERS.includes(config.EMAIL_PROVIDER) &&
    config.NODE_ENV !== 'development' &&
    config.NODE_ENV !== 'test'
  ) {
    ctx.addIssue({
      code: 'custom',
      path: ['EMAIL_PROVIDER'],
      message: 'local-sink is the local mail sink for development and test only; set ses',
    });
  }
  // The fake malware scanner passes every file without the EICAR marker: it
  // starts only when the validated config says development or test
  // (Milestone 1 rule "fakes never reach production", task 6).
  if (
    LOCAL_MALWARE_SCANNERS.includes(config.MALWARE_SCANNER) &&
    config.NODE_ENV !== 'development' &&
    config.NODE_ENV !== 'test'
  ) {
    ctx.addIssue({
      code: 'custom',
      path: ['MALWARE_SCANNER'],
      message:
        'local-fake is the local malware scanner for development and test only; set guardduty',
    });
  }
  if (config.NODE_ENV !== 'production') return;
  if (RESERVED_EMAIL_DOMAIN.test(config.EMAIL_FROM_ADDRESS)) {
    ctx.addIssue({
      code: 'custom',
      path: ['EMAIL_FROM_ADDRESS'],
      message: 'must be a real sender address in production, not a reserved example or test domain',
    });
  }
  // Passwords and job data must not cross the network in clear text; the
  // base rule already refuses DATABASE_SSL=off in production.
  if (!config.VALKEY_TLS) {
    ctx.addIssue({ code: 'custom', path: ['VALKEY_TLS'], message: 'must be true in production' });
  }
  if (URL.parse(config.OPENFGA_API_URL)?.protocol !== 'https:') {
    ctx.addIssue({
      code: 'custom',
      path: ['OPENFGA_API_URL'],
      message: 'must use https in production',
    });
  }
  if (URL.parse(config.OPENFGA_TOKEN_URL)?.protocol !== 'https:') {
    ctx.addIssue({
      code: 'custom',
      path: ['OPENFGA_TOKEN_URL'],
      message: 'must use https in production',
    });
  }
});

export type WorkerConfig = Readonly<z.infer<typeof workerConfigSchema>>;

/** True when the worker's database connections use TLS (unset: on in production). */
export function workerDatabaseTls(config: WorkerConfig): boolean {
  return (config.DATABASE_SSL ?? (config.NODE_ENV === 'production' ? 'on' : 'off')) === 'on';
}

/** Parses the worker's environment; throws ConfigError on any problem. */
export function parseWorkerConfig(env: Readonly<Record<string, string | undefined>>): WorkerConfig {
  return Object.freeze(parseWith(workerConfigSchema, env));
}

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

// The OpenFGA tuple sync (worker) and the model deployment (CI) have their
// own clients, never held by the API (threat model FGA-1); OpenFGA's
// access control lets the API's client only read (Milestone 1 task 5).
const openFgaTargetSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']),
  OPENFGA_API_URL: z.url({ protocol: /^https?$/ }).default('http://localhost:8090'),
  OPENFGA_STORE_ID: ulid,
  OPENFGA_TIMEOUT_MS: z.coerce.number().int().min(100).max(60_000).default(10_000),
  OPENFGA_TOKEN_URL: openFgaTokenUrl,
  OPENFGA_TOKEN_AUDIENCE: z.string().min(1).default('openfga'),
});

/** Settings of the OpenFGA tuple sync outside the worker process (tools, tests). */
export const authzSyncConfigSchema = openFgaTargetSchema.extend({
  OPENFGA_AUTHORIZATION_MODEL_ID: ulid,
  OPENFGA_SYNC_CLIENT_ID: openFgaClientId.default('ivu-openfga-sync'),
  OPENFGA_SYNC_CLIENT_SECRET: z.string().min(16),
});

/** Validated tuple-sync settings. */
export type AuthzSyncConfig = Readonly<z.infer<typeof authzSyncConfigSchema>>;

/** The sync worker's OpenFGA settings; the message never holds the key. */
export function parseAuthzSyncConfig(
  env: Readonly<Record<string, string | undefined>>,
): AuthzSyncConfig {
  return Object.freeze(requireHttpsInProduction(parseWith(authzSyncConfigSchema, env)));
}

/** Settings of the model deployment command (CI only, FGA-2). */
export const authzDeployConfigSchema = openFgaTargetSchema.extend({
  // The deploy client (OpenFGA role `model_writer`, Milestone 1 task 5).
  OPENFGA_DEPLOY_CLIENT_ID: openFgaClientId.default('ivu-openfga-deploy'),
  OPENFGA_DEPLOY_CLIENT_SECRET: z.string().min(16),
});

/** Validated model-deployment settings. */
export type AuthzDeployConfig = Readonly<z.infer<typeof authzDeployConfigSchema>>;

/** The model deployment's settings (run by CI only, FGA-2). */
export function parseAuthzDeployConfig(
  env: Readonly<Record<string, string | undefined>>,
): AuthzDeployConfig {
  return Object.freeze(requireHttpsInProduction(parseWith(authzDeployConfigSchema, env)));
}

/**
 * Settings of the access-control bootstrap (`authz:bootstrap`, Milestone 1
 * task 5, FGA-1): run by an operator against the bootstrap server (the
 * OpenFGA datastore served with access control off), signed in as the
 * deploy client. Unset store and model ids are created and printed.
 */
export const authzBootstrapConfigSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']),
  // The bootstrap server, never the normal one (access control is off there).
  OPENFGA_BOOTSTRAP_API_URL: z.url({ protocol: /^https?$/ }).default('http://localhost:8092'),
  OPENFGA_TIMEOUT_MS: z.coerce.number().int().min(100).max(60_000).default(10_000),
  OPENFGA_TOKEN_URL: openFgaTokenUrl,
  OPENFGA_TOKEN_AUDIENCE: z.string().min(1).default('openfga'),
  OPENFGA_DEPLOY_CLIENT_ID: openFgaClientId.default('ivu-openfga-deploy'),
  OPENFGA_DEPLOY_CLIENT_SECRET: z.string().min(16),
  OPENFGA_ACCESS_CONTROL_STORE_ID: optionalSetting(ulid),
  OPENFGA_ACCESS_CONTROL_MODEL_ID: optionalSetting(ulid),
  OPENFGA_STORE_ID: optionalSetting(ulid),
  // The clients to grant: their roles are fixed by accessControlGrants().
  OPENFGA_API_CLIENT_ID: openFgaClientId.default('ivu-openfga-api'),
  OPENFGA_SYNC_CLIENT_ID: openFgaClientId.default('ivu-openfga-sync'),
});

/** Validated access-control bootstrap settings. */
export type AuthzBootstrapConfig = Readonly<z.infer<typeof authzBootstrapConfigSchema>>;

/** The access-control bootstrap's settings; the message never holds the secret. */
export function parseAuthzBootstrapConfig(
  env: Readonly<Record<string, string | undefined>>,
): AuthzBootstrapConfig {
  const config = parseWith(authzBootstrapConfigSchema, env);
  if (config.NODE_ENV === 'production') {
    for (const name of ['OPENFGA_BOOTSTRAP_API_URL', 'OPENFGA_TOKEN_URL'] as const) {
      if (URL.parse(config[name])?.protocol !== 'https:') {
        throw new ConfigError([name], `  - ${name}: must use https in production`);
      }
    }
  }
  return Object.freeze(config);
}

function requireHttpsInProduction<
  T extends { NODE_ENV: string; OPENFGA_API_URL: string; OPENFGA_TOKEN_URL: string },
>(config: T): T {
  if (config.NODE_ENV !== 'production') return config;
  // The client secret and the bearer tokens must not travel in clear text.
  for (const name of ['OPENFGA_API_URL', 'OPENFGA_TOKEN_URL'] as const) {
    if (URL.parse(config[name])?.protocol !== 'https:') {
      throw new ConfigError([name], `  - ${name}: must use https in production`);
    }
  }
  return config;
}

// The identity jobs (MFA enrolment, login-policy sync, offboarding; tasks
// 12 and 14) have their own settings, read only by the worker process,
// never by the API: the Keycloak client `ivu-api-identity-admin` holds
// realm-management `manage-users`, so its secret must stay out of the API
// process (decision log 2026-12-17). Locally the worker reads it from its
// own git-ignored file `/.env.identity-jobs` (placeholder
// `identity-jobs.env.example`), so the API never sees it (task 14).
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

// The reference-data sync (src/platform/refdata/cli.ts, Milestone 1 task 1)
// has its own setting, like the migrator: it logs in as app_refdata_sync,
// the only role that writes kind R tables (database design D2), so the API
// and the worker never hold it. Locally it lives in /.env.refdata-sync
// (example: /refdata-sync.env.example).
export const refdataSyncConfigSchema = z.object({
  // Decides whether the fake test rows of refdata/fixtures/ may be applied:
  // only in development or test (fix round 1, D2).
  NODE_ENV: z.enum(['development', 'test', 'production']),
  REFDATA_SYNC_DATABASE_URL: z
    .url({ protocol: /^postgres(?:ql)?$/ })
    .refine((value) => URL.parse(value)?.username === 'app_refdata_sync', {
      message: 'must log in as app_refdata_sync',
    }),
});

/** Validated settings of the reference-data sync command. */
export type RefdataSyncConfig = Readonly<z.infer<typeof refdataSyncConfigSchema>>;

/** The reference-data sync's settings; the message never holds the URL. */
export function parseRefdataSyncConfig(
  env: Readonly<Record<string, string | undefined>>,
): RefdataSyncConfig {
  return Object.freeze(parseWith(refdataSyncConfigSchema, env));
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
  warn: (text: string) => unknown = (text) => writeSync(2, text),
): void {
  if (env[REFDATA_SYNC_VARIABLE] === undefined) return;
  if (env.NODE_ENV === 'production') {
    throw new ConfigError(
      [REFDATA_SYNC_VARIABLE],
      `  - ${REFDATA_SYNC_VARIABLE}: must not be set for the API or the worker in production; only refdata:apply uses it (D2)`,
    );
  }
  delete env[REFDATA_SYNC_VARIABLE];
  warn(
    `Warning: ${REFDATA_SYNC_VARIABLE} was set and has been removed; keep it in /.env.refdata-sync, read only by refdata:apply.\n`,
  );
}

const IDENTITY_JOB_SECRET = 'IDENTITY_JOBS_KEYCLOAK_ADMIN_SECRET';

/**
 * The identity job secret (Keycloak `manage-users`) must never reach the
 * API process (decision log 2026-12-17); only the worker reads it (task 14).
 * Outside production it is removed with a warning; in production the API
 * refuses to start.
 */
export function removeIdentityJobSecret(
  env: Record<string, string | undefined>,
  warn: (text: string) => unknown = (text) => writeSync(2, text),
): void {
  if (env[IDENTITY_JOB_SECRET] === undefined) return;
  if (env.NODE_ENV === 'production') {
    throw new ConfigError(
      [IDENTITY_JOB_SECRET],
      `  - ${IDENTITY_JOB_SECRET}: must not be set for the API in production; only the worker's identity jobs read it`,
    );
  }
  delete env[IDENTITY_JOB_SECRET];
  warn(
    `Warning: ${IDENTITY_JOB_SECRET} was set for the API and has been removed; only the worker's identity jobs read it (keep it in /.env.identity-jobs).\n`,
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
  warn: (text: string) => unknown = (text) => writeSync(2, text),
): void {
  const present = AUTHZ_FOREIGN_KEYS.filter((name) => env[name] !== undefined);
  if (present.length === 0) return;
  if (env.NODE_ENV === 'production') {
    throw new ConfigError(
      present,
      present
        .map((name) => `  - ${name}: must not be set for the API in production (FGA-1)`)
        .join('\n'),
    );
  }
  for (const name of present) delete env[name];
  warn(
    `Warning: ${present.join(', ')} was set for the API and has been removed; only the OpenFGA sync worker and the deploy command read it.\n`,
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
  warn: (text: string) => unknown = (text) => writeSync(2, text),
): void {
  const present = WORKER_FOREIGN_KEYS.filter((name) => env[name] !== undefined);
  if (present.length === 0) return;
  if (env.NODE_ENV === 'production') {
    throw new ConfigError(
      present,
      present
        .map((name) => `  - ${name}: must not be set for the worker in production (FGA-1, VK-1)`)
        .join('\n'),
    );
  }
  for (const name of present) delete env[name];
  warn(`Warning: ${present.join(', ')} was set for the worker and has been removed.\n`);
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
