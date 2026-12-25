import 'reflect-metadata';
import { ConsoleLogger, Logger, type LogLevel } from '@nestjs/common';
import { createRemoteJWKSet } from 'jose';
import { createGatewayApp } from './app.js';
import { CallScopeVerifier } from './auth/call-scope-verifier.js';
import { ServiceTokenVerifier } from './auth/service-token-verifier.js';
import { GatewayConfigError, loadGatewayConfig, type GatewayConfig } from './config/config.js';
import { ModelGateway } from './model-calls/application/model-gateway.js';
import { TenantQuota } from './model-calls/domain/tenant-quota.js';
import { createModelProviders } from './providers/model-providers.js';
import { PostgresAgentRegistry } from './infrastructure/postgres-agent-registry.js';
import { createGatewayPool, PostgresRunStore } from './infrastructure/postgres-run-store.js';
import { createPayloadS3Client, S3PayloadStore } from './infrastructure/s3-payload-store.js';
import { ValkeyConnection } from './infrastructure/valkey-connection.js';
import { ValkeyIdempotencyStore } from './infrastructure/valkey-idempotency-store.js';
import { ValkeyQuotaCounter } from './infrastructure/valkey-quota-counter.js';
import { ValkeyScopeReplayGuard } from './infrastructure/valkey-scope-replay-guard.js';

// Starts the AI gateway (Milestone 2 task 17): `node dist/main.js`. Fails
// fast on any invalid setting; the fake model provider never starts in
// production (config.ts and createModelProviders both refuse it).

function readConfig(): GatewayConfig {
  try {
    return loadGatewayConfig();
  } catch (error) {
    const message = error instanceof GatewayConfigError ? error.message : 'invalid settings';
    process.stderr.write(`ai-gateway: ${message}\n`);
    process.exit(1);
  }
}

function createVerifier(config: GatewayConfig): ServiceTokenVerifier {
  return new ServiceTokenVerifier({
    issuer: config.AUTH_ISSUER,
    audience: config.AI_GATEWAY_AUDIENCE,
    callerClientIds: config.AI_GATEWAY_CALLER_CLIENT_IDS,
    algorithms: config.AUTH_ALGORITHMS,
    clockToleranceSeconds: config.AUTH_CLOCK_TOLERANCE_SECONDS,
    maxTokenAgeSeconds: config.AUTH_MAX_TOKEN_AGE_SECONDS,
    keySet: createRemoteJWKSet(new URL(config.AUTH_JWKS_URI), {
      timeoutDuration: 5_000,
      cooldownDuration: 30_000,
      cacheMaxAge: 10 * 60_000,
    }),
  });
}

function createGateway(config: GatewayConfig, logger: Logger) {
  const pool = createGatewayPool(config);
  const runs = new PostgresRunStore(pool);
  const valkey = new ValkeyConnection(config);
  const gateway = new ModelGateway({
    registry: new PostgresAgentRegistry(pool),
    providers: createModelProviders(config),
    quota: new TenantQuota(new ValkeyQuotaCounter(valkey), {
      callsPerMinute: config.AI_QUOTA_CALLS_PER_MINUTE,
      tokensPerDay: config.AI_QUOTA_TOKENS_PER_DAY,
    }),
    idempotency: new ValkeyIdempotencyStore(valkey),
    payloads: new S3PayloadStore(createPayloadS3Client(config), config.AI_PAYLOAD_BUCKET),
    runs,
    providerPolicy: {
      timeoutMs: config.AI_PROVIDER_TIMEOUT_MS,
      maxAttempts: config.AI_PROVIDER_MAX_ATTEMPTS,
    },
    warn: (message) => logger.warn(message),
  });
  return {
    gateway,
    replays: new ValkeyScopeReplayGuard(valkey),
    close: () => Promise.all([runs.close(), valkey.close()]),
  };
}

/** The Nest log levels each LOG_LEVEL turns on. */
const LOG_LEVELS: Readonly<Record<GatewayConfig['LOG_LEVEL'], readonly LogLevel[]>> = {
  error: ['fatal', 'error'],
  warn: ['fatal', 'error', 'warn'],
  log: ['fatal', 'error', 'warn', 'log'],
  debug: ['fatal', 'error', 'warn', 'log', 'debug'],
  verbose: ['fatal', 'error', 'warn', 'log', 'debug', 'verbose'],
};

async function bootstrap(): Promise<void> {
  const config = readConfig();
  const consoleLogger = new ConsoleLogger({
    json: config.NODE_ENV === 'production',
    logLevels: [...LOG_LEVELS[config.LOG_LEVEL]],
  });
  Logger.overrideLogger(consoleLogger);
  const logger = new Logger('Bootstrap');
  const { gateway, replays, close } = createGateway(config, new Logger('ModelGateway'));
  const app = await createGatewayApp({
    gateway,
    verifier: createVerifier(config),
    scopes: new CallScopeVerifier({
      keys: config.AI_CALL_SCOPE_JWKS,
      clockToleranceSeconds: config.AUTH_CLOCK_TOLERANCE_SECONDS,
    }),
    replays,
    onShutdown: close,
  });
  app.useLogger(consoleLogger);
  app.enableShutdownHooks();
  await app.listen(config.PORT, config.HOST);
  logger.log(`AI gateway listening on http://${config.HOST}:${config.PORT}`);
}

await bootstrap();
