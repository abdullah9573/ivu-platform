import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { CLIENT_REQUEST_ID_HEADER, CORRELATION_ID_HEADER } from './correlation-id.js';

// CORS for the web app (owner decision 2026-12-19, decision log; threat
// model API-8; CONTRIBUTING.md section 4; Milestone 0 task 14). The browser
// calls the API directly. The rule:
//
// - an exact list of allowed origins per environment, from validated
//   config (CORS_ALLOWED_ORIGINS); never `*`, a reflected Origin, a pattern
//   or `null`: the origin is answered only when it equals a listed string;
// - bearer tokens only: no cookies, `Access-Control-Allow-Credentials` is
//   never sent;
// - fixed allowed request headers and methods, and fixed exposed headers
//   (the correlation IDs, the idempotency replay flag, Retry-After and
//   WWW-Authenticate);
// - `Access-Control-Max-Age` 600 s;
// - `Vary: Origin` on every response, so a cache never serves one origin's
//   answer to another;
// - a disallowed origin gets no CORS header at all, and its preflight is
//   answered 404 (no route), so the browser blocks the call.
//
// Nest's enableCors() registers @fastify/cors (shipped with
// @nestjs/platform-fastify; no dependency of our own) in the adapter's
// first request hook, before sign-in and for unknown routes too. The origin
// is decided by a function, not a list: @fastify/cors writes the exposed
// headers for any origin when given a list, and answers a disallowed
// preflight with allow-methods and allow-headers; a function returning
// false makes it skip every CORS header.

/** Request headers a browser may send (the preflight's allow list). */
export const CORS_ALLOWED_HEADERS: readonly string[] = [
  'Authorization',
  'Content-Type',
  'Idempotency-Key',
  CORRELATION_ID_HEADER,
];

/**
 * Response headers the browser may read: IDs, flags and the sign-in
 * challenge, never anything sensitive. `WWW-Authenticate` carries the RFC
 * 9470 step-up challenge of a 401 (`acr_values`, `max_age`); without it a
 * browser reads null and signs the person out instead of asking for a
 * fresh sign-in (Milestone 1 task 37b (b)). It holds only fixed text from
 * the sign-in guard: the realm, the error code and the required level.
 */
export const CORS_EXPOSED_HEADERS: readonly string[] = [
  CORRELATION_ID_HEADER,
  CLIENT_REQUEST_ID_HEADER,
  'Idempotency-Replayed',
  'Retry-After',
  'WWW-Authenticate',
];

/** Methods the API serves to browsers. */
export const CORS_ALLOWED_METHODS: readonly string[] = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];

/** How long a browser may cache a preflight answer (at most 600 s by the rule). */
export const CORS_MAX_AGE_SECONDS = 600;

type CorsOptions = NonNullable<Parameters<NestFastifyApplication['enableCors']>[0]>;

/**
 * The @fastify/cors options for an exact origin list. The list is validated
 * at startup (corsOriginProblem in platform/config); this function trusts
 * only exact string equality.
 */
export function corsOptions(allowedOrigins: readonly string[]): CorsOptions {
  const allowed = new Set(allowedOrigins);
  return {
    // Called with the request's Origin header. `false` means "no CORS headers".
    origin: (
      origin: string | undefined,
      callback: (error: Error | null, value: string | false) => void,
    ) => {
      callback(null, origin !== undefined && allowed.has(origin) ? origin : false);
    },
    credentials: false,
    methods: [...CORS_ALLOWED_METHODS],
    allowedHeaders: [...CORS_ALLOWED_HEADERS],
    exposedHeaders: [...CORS_EXPOSED_HEADERS],
    maxAge: CORS_MAX_AGE_SECONDS,
    preflight: true,
    strictPreflight: true,
    preflightContinue: false,
    optionsSuccessStatus: 204,
    hook: 'onRequest',
  } as CorsOptions;
}
