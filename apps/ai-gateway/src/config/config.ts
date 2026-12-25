import * as z from 'zod';

// Every setting the AI gateway reads (Milestone 2 task 17), declared once
// and checked at startup: nothing starts with an invalid configuration. The
// gateway runs as its own process with its own login role (app_ai_gateway,
// database design D17), its own Valkey user and its own Keycloak audience.

/** Model providers that are stand-ins, never allowed in production ("fakes never reach production"). */
export const LOCAL_MODEL_PROVIDERS: readonly string[] = ['fake'];

/** A comma-separated list: items are trimmed, empty items are refused. */
function csvList<T extends z.ZodType<string, string>>(item: T) {
  return z
    .string()
    .transform((value) => value.split(',').map((part) => part.trim()))
    .pipe(z.array(item).min(1));
}

/** An unset optional setting may also be written as `NAME=` (empty). */
function optionalSetting<T extends z.ZodType>(schema: T) {
  return z.preprocess((value) => (value === '' ? undefined : value), schema.optional());
}

const onOff = z.enum(['on', 'off']).transform((value) => value === 'on');
const trueFalse = z.enum(['true', 'false']).transform((value) => value === 'true');
const host = z.union([z.ipv4(), z.ipv6(), z.hostname()]);
const port = z.coerce.number().int().min(1).max(65535);
const httpUrl = () => z.url({ protocol: /^https?$/ });
const clientId = z.string().regex(/^[a-z][a-z0-9-]{1,63}$/);

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']),
  HOST: host.default('127.0.0.1'),
  PORT: port.default(3300),
  LOG_LEVEL: z.enum(['error', 'warn', 'log', 'debug', 'verbose']).default('log'),

  // Sign-in of the calling services (Keycloak service tokens, SEC-01).
  AUTH_ISSUER: httpUrl(),
  AUTH_JWKS_URI: httpUrl(),
  // The audience only gateway tokens carry, so an API token is refused here.
  AI_GATEWAY_AUDIENCE: z.string().min(3).max(64).default('ivu-ai-gateway'),
  // The service clients that may call the gateway (`azp` of the token).
  AI_GATEWAY_CALLER_CLIENT_IDS: csvList(clientId),
  AUTH_ALGORITHMS: csvList(z.enum(['RS256', 'PS256', 'ES256', 'EdDSA'])).default(['RS256']),
  AUTH_CLOCK_TOLERANCE_SECONDS: z.coerce.number().int().min(0).max(60).default(10),
  AUTH_MAX_TOKEN_AGE_SECONDS: z.coerce.number().int().min(30).max(3600).default(300),
  // The API's public keys for the signed per-request scope (task 18a): a
  // JSON key set of 1 to 3 Ed25519 public keys, each with a kid (more than
  // one only while a key rotates). A private key here is refused.
  AI_CALL_SCOPE_JWKS: z
    .string()
    .max(4000)
    .transform((value, ctx) => {
      try {
        return JSON.parse(value) as unknown;
      } catch {
        ctx.addIssue({ code: 'custom', message: 'must be JSON' });
        return z.NEVER;
      }
    })
    .pipe(
      z.strictObject({
        keys: z
          .array(
            z.strictObject({
              kty: z.literal('OKP'),
              crv: z.literal('Ed25519'),
              x: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
              kid: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/),
              alg: z.literal('EdDSA').optional(),
              use: z.literal('sig').optional(),
            }),
          )
          .min(1)
          .max(3),
      }),
    ),

  // PostgreSQL as app_ai_gateway, the only login it holds (D17).
  DATABASE_HOST: host,
  DATABASE_PORT: port.default(5432),
  DATABASE_NAME: z.string().regex(/^[a-z_][a-z0-9_]{0,62}$/),
  DATABASE_SSL: optionalSetting(onOff),
  DATABASE_AI_GATEWAY_PASSWORD: z.string().min(8).max(512),
  DATABASE_POOL_MAX: z.coerce.number().int().min(1).max(50).default(5),
  DATABASE_CONNECTION_TIMEOUT_MS: z.coerce.number().int().min(100).max(60_000).default(5_000),

  // Valkey for the tenant quotas, as its own ACL user (keys ivu:aigw:* only).
  VALKEY_HOST: host,
  VALKEY_PORT: port.default(6379),
  VALKEY_TLS: trueFalse.default(false),
  VALKEY_AI_GATEWAY_USERNAME: z.string().min(1).max(64).default('ai_gateway'),
  VALKEY_AI_GATEWAY_PASSWORD: z.string().min(8).max(512),

  // S3 for the run payloads (the redacted prompt and the answer).
  AWS_REGION: z.string().regex(/^[a-z]{2}(-[a-z]+)+-\d$/),
  AWS_ENDPOINT_URL: optionalSetting(httpUrl()),
  AI_PAYLOAD_BUCKET: z.string().regex(/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/),

  // The model provider. Only the fake exists until the Bedrock adapter.
  // TODO(M2-66): add `bedrock` with the adapter and the model choice.
  AI_MODEL_PROVIDER: z.enum(['fake']),
  AI_PROVIDER_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(120_000).default(30_000),
  AI_PROVIDER_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(3).default(2),

  // Per-tenant quotas (SRS §18 cost quotas, TEN-08): the same limits for
  // every tenant for now; tokens stand for cost until the real model has a
  // price (TODO(M2-66)).
  AI_QUOTA_CALLS_PER_MINUTE: z.coerce.number().int().min(1).max(100_000).default(60),
  AI_QUOTA_TOKENS_PER_DAY: z.coerce.number().int().min(1_000).max(1_000_000_000).default(500_000),
});

/** The parsed gateway settings. */
export type GatewayConfig = z.infer<typeof schema>;

/** Thrown when a setting is missing or invalid; the message names settings, never values. */
export class GatewayConfigError extends Error {
  override readonly name = 'GatewayConfigError';
}

function productionIssues(config: GatewayConfig): string[] {
  if (config.NODE_ENV !== 'production') return [];
  const issues: string[] = [];
  if (LOCAL_MODEL_PROVIDERS.includes(config.AI_MODEL_PROVIDER)) {
    issues.push('AI_MODEL_PROVIDER: the fake model provider is for development and test only');
  }
  if (config.DATABASE_SSL !== true) issues.push('DATABASE_SSL: must be on in production');
  if (!config.VALKEY_TLS) issues.push('VALKEY_TLS: must be true in production');
  if (config.AWS_ENDPOINT_URL !== undefined) {
    issues.push('AWS_ENDPOINT_URL: the local emulator is not allowed in production');
  }
  if (!config.AUTH_ISSUER.startsWith('https://') || !config.AUTH_JWKS_URI.startsWith('https://')) {
    issues.push('AUTH_ISSUER, AUTH_JWKS_URI: must use https in production');
  }
  return issues;
}

/**
 * Parses and checks the settings. Production refuses every local stand-in:
 * the fake model, plain database and Valkey connections, the AWS emulator.
 */
export function loadGatewayConfig(env: NodeJS.ProcessEnv = process.env): GatewayConfig {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const names = [...new Set(parsed.error.issues.map((issue) => String(issue.path[0])))];
    throw new GatewayConfigError(`invalid settings: ${names.sort().join(', ')}`);
  }
  const issues = productionIssues(parsed.data);
  if (issues.length > 0) throw new GatewayConfigError(issues.join('; '));
  return parsed.data;
}
