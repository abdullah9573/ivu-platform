import { BadRequestException, UnsupportedMediaTypeException } from '@nestjs/common';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { ApiValidationPipe } from './api-contract.js';
import { acceptsFormBody, acceptsRawBody } from './body-limit.js';
import { corsOptions } from './cors.js';
import { ProblemExceptionFilter } from './problem-filter.js';

// The HTTP conventions of the API process (Milestone 0 task 14), applied in
// one place so main.ts and the HTTP tests build the same application:
//
// - every route is under /v1 except the health probe (architecture: URL
//   versioning; a breaking change gets /v2);
// - CORS for the web app's exact origins (cors.ts, owner decision 2026-12-19);
// - one error shape for every error (problem-filter.ts, threat model API-5);
// - Zod validation of every body, query and path (api-contract.ts, API-4);
// - body parsers without a limit of their own, so each route's limit
//   (body-limit.ts) is the one Fastify applies, and form bodies only on the
//   routes that declare them (the Keycloak back-channel logout route);
// - JSON parsed with Fastify's own safe parser, except on routes that
//   declare a raw body (signed payment webhooks, Milestone 1 task 31): they
//   get the exact bytes, so the signature is checked before any parsing.

/** The path prefix of every API route. */
export const API_PREFIX = 'v1';
/** Controller paths served without the prefix: the liveness probe. */
export const API_PREFIX_EXCLUDE: readonly string[] = ['health'];

/** Settings of the HTTP layer, from the validated config. */
export interface ApiAppSettings {
  /** CORS_ALLOWED_ORIGINS: exact origins, already validated. */
  readonly corsAllowedOrigins: readonly string[];
}

/** Applies the HTTP conventions; call before app.init() or app.listen(). */
export function configureApiApp(
  app: NestFastifyApplication,
  settings: ApiAppSettings,
): NestFastifyApplication {
  app.setGlobalPrefix(API_PREFIX, { exclude: [...API_PREFIX_EXCLUDE] });
  app.enableCors(corsOptions(settings.corsAllowedOrigins));
  app.useGlobalFilters(new ProblemExceptionFilter());
  app.useGlobalPipes(new ApiValidationPipe());
  // No bodyLimit here: a parser's own limit would override the route's.
  const instance = app.getHttpAdapter().getInstance();
  const jsonParser = instance.getDefaultJsonParser('error', 'error');
  app.useBodyParser('application/json', {}, (request, body, done) => {
    if (acceptsRawBody(request.routeOptions.config)) {
      done(null, body);
      return;
    }
    // The API serves HTTP/1.1 only (createFastifyAdapter), so the request is
    // the same one the default parser is typed for.
    jsonParser(request as Parameters<typeof jsonParser>[0], body.toString('utf8'), done);
  });
  app.useBodyParser('application/x-www-form-urlencoded', {}, (request, body, done) => {
    if (!acceptsFormBody(request.routeOptions.config)) {
      done(new UnsupportedMediaTypeException({ code: 'unsupported_media_type' }), undefined);
      return;
    }
    const params = new URLSearchParams(body.toString('utf8'));
    const result = Object.create(null) as Record<string, string>;
    for (const key of new Set(params.keys())) {
      const values = params.getAll(key);
      // A field sent twice is ambiguous; refuse it instead of picking one.
      // Prototype keys are refused as in JSON bodies (onProtoPoisoning).
      if (values.length !== 1 || key === '__proto__' || key === 'constructor') {
        done(new BadRequestException({ code: 'bad_request' }), undefined);
        return;
      }
      result[key] = values[0]!;
    }
    done(null, result);
  });
  return app;
}
