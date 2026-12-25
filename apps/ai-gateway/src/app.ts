import { Module, type DynamicModule, type OnApplicationShutdown } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { ServiceAuthGuard } from './auth/service-auth.guard.js';
import { CallScopeVerifier } from './auth/call-scope-verifier.js';
import { SCOPE_REPLAY_GUARD, type ScopeReplayGuard } from './auth/scope-replay-guard.js';
import { ServiceTokenVerifier } from './auth/service-token-verifier.js';
import { HealthController } from './http/health.controller.js';
import { ProblemFilter } from './http/problem.js';
import { ModelCallsController } from './model-calls/api/model-calls.controller.js';
import { ModelGateway } from './model-calls/application/model-gateway.js';
import { createUuidV7, UUID_PATTERN } from './shared/uuidv7.js';

// The gateway's HTTP app (Milestone 2 task 17): two routes, the service
// sign-in guard on the call route, one problem filter, a body limit, and a
// correlation ID on every request. Built here from ready parts, so main.ts
// wires the real adapters and the tests wire fakes.

/** Largest request body: 50 messages of 20,000 characters, with room for JSON. */
export const BODY_LIMIT_BYTES = 1_500_000;

/** The parts the app is built from. */
export interface GatewayAppParts {
  readonly gateway: ModelGateway;
  readonly verifier: ServiceTokenVerifier;
  /** Checks the API's signed per-request scope (task 18a). */
  readonly scopes: CallScopeVerifier;
  /** Accepts each scope token once. */
  readonly replays: ScopeReplayGuard;
  /** Closes the pools and connections when the app shuts down. */
  readonly onShutdown?: () => Promise<unknown>;
}

/** Runs the parts' shutdown hook once, when Nest shuts the app down. */
class ShutdownHook implements OnApplicationShutdown {
  constructor(private readonly close: (() => Promise<unknown>) | undefined) {}

  async onApplicationShutdown(): Promise<void> {
    await this.close?.();
  }
}

@Module({})
class GatewayModule {
  static with(parts: GatewayAppParts): DynamicModule {
    return {
      module: GatewayModule,
      controllers: [HealthController, ModelCallsController],
      providers: [
        { provide: ModelGateway, useValue: parts.gateway },
        { provide: ServiceTokenVerifier, useValue: parts.verifier },
        { provide: CallScopeVerifier, useValue: parts.scopes },
        { provide: SCOPE_REPLAY_GUARD, useValue: parts.replays },
        ServiceAuthGuard,
        { provide: ShutdownHook, useValue: new ShutdownHook(parts.onShutdown) },
      ],
    };
  }
}

/**
 * The Fastify adapter. The correlation ID is a valid UUID the caller sent
 * in `x-request-id` (the API's own request, so a run links back to it) or a
 * new UUIDv7; it is echoed in the response header.
 */
function createAdapter(): FastifyAdapter {
  const adapter = new FastifyAdapter({ logger: false, bodyLimit: BODY_LIMIT_BYTES });
  adapter.getInstance().addHook('onRequest', (request, reply, done) => {
    const header = request.headers['x-request-id'];
    const correlationId =
      typeof header === 'string' && UUID_PATTERN.test(header) ? header : createUuidV7();
    (request as unknown as { correlationId: string }).correlationId = correlationId;
    void reply.header('x-request-id', correlationId);
    done();
  });
  return adapter;
}

/** Creates the app (not yet listening). */
export async function createGatewayApp(
  parts: GatewayAppParts,
  options: { logger?: false } = {},
): Promise<NestFastifyApplication> {
  const app = await NestFactory.create<NestFastifyApplication>(
    GatewayModule.with(parts),
    createAdapter(),
    { ...(options.logger === false ? { logger: false } : {}) },
  );
  app.useGlobalFilters(new ProblemFilter());
  return app;
}
