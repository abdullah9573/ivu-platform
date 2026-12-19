import { FastifyAdapter } from '@nestjs/platform-fastify';
import type { IncomingMessage } from 'node:http';
import { AsyncResource } from 'node:async_hooks';
import { DEFAULT_BODY_LIMIT_BYTES, declaredBodyLimit } from './body-limit.js';
import { rememberRoutePattern } from './request-route.js';
import { runWithCorrelationId } from '../context/correlation-context.js';
import {
  CLIENT_REQUEST_ID_HEADER,
  CORRELATION_ID_HEADER,
  createUuidV7,
  parseClientRequestId,
} from './correlation-id.js';

/**
 * The one Fastify adapter for the API (main.ts and tests that need HTTP
 * behaviour). It gives every request a correlation ID (NFR-10):
 * - Fastify's request.id is always a new server UUIDv7 (owner decision
 *   2026-12-17), so pino-http logs it as req.id and the tracing request hook
 *   copies it; it is returned in the x-request-id response header;
 * - a valid incoming x-request-id is kept only as clientRequestId and echoed
 *   in x-client-request-id; an invalid one is dropped (clientRequestIdRejected);
 * - the rest of the request runs inside the correlation context, so every log
 *   line carries correlationId (and the client fields);
 * - every route has a body limit: DEFAULT_BODY_LIMIT_BYTES, or the one it
 *   declares with @BodyLimit() (threat model API-4; task 14).
 */
// Keyed by the raw Node request; entries go away with the request.
const requestScopes = new WeakMap<IncomingMessage, AsyncResource>();

export function createFastifyAdapter(): FastifyAdapter {
  const adapter = new FastifyAdapter({
    // Never derived from the request: callers cannot choose our ID.
    genReqId: () => createUuidV7(),
    requestIdHeader: false,
    // Nest's own logger (nestjs-pino) logs requests; Fastify's stays off.
    logger: false,
    // A body over the limit is refused with 413 while it is read (API-4).
    bodyLimit: DEFAULT_BODY_LIMIT_BYTES,
  });

  // Added before Nest registers its routes, so it sees every one of them.
  adapter.getInstance().addHook('onRoute', (routeOptions) => {
    const limit = declaredBodyLimit(routeOptions.config);
    if (limit !== undefined) routeOptions.bodyLimit = limit;
  });

  // Registered on the instance before Nest adds its middleware, so it runs
  // first for every request, including unknown routes (404).
  adapter.getInstance().addHook('onRequest', (request, reply, done) => {
    const { clientRequestId, rejected } = parseClientRequestId(
      request.headers[CORRELATION_ID_HEADER],
    );
    void reply.header(CORRELATION_ID_HEADER, request.id);
    if (clientRequestId !== undefined) void reply.header(CLIENT_REQUEST_ID_HEADER, clientRequestId);
    rememberRoutePattern(request.raw, request.routeOptions.url);
    runWithCorrelationId(
      request.id,
      () => {
        // Body parsing runs later in other async contexts and would lose the
        // correlation context. Capture it here and re-enter it before
        // validation and the handler (the @fastify/request-context pattern).
        requestScopes.set(request.raw, new AsyncResource('ivu-request-context'));
        done();
      },
      { clientRequestId, clientRequestIdRejected: rejected },
    );
  });
  adapter.getInstance().addHook('preValidation', (request, _reply, done) => {
    const scope = requestScopes.get(request.raw);
    if (scope === undefined) done();
    else scope.runInAsyncScope(done);
  });

  return adapter;
}
