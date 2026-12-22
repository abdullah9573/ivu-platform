import { RouteConfig } from '@nestjs/platform-fastify';

// Request body limits per route (threat model API-4; Milestone 0 task 14).
// Every route gets the server-wide default (16 KiB, far above any body the
// API accepts today); a route that needs a different limit declares it with
// @BodyLimit(). The Fastify `onRoute` hook in createFastifyAdapter() copies
// the value from the route config onto the route, and the API's body
// parsers carry no limit of their own (configureApiApp), so the route limit
// is the one Fastify applies: a larger body is refused with 413 before it is
// parsed, before sign-in and before any handler runs.

/** The server-wide body limit (bytes) of a route without @BodyLimit(). */
export const DEFAULT_BODY_LIMIT_BYTES = 16 * 1024;

/** Route config keys read by the adapter's hooks (Fastify route `config`). */
export interface IvuRouteConfig {
  /** Largest accepted body in bytes. */
  readonly ivuBodyLimit?: number;
  /**
   * The route accepts `application/x-www-form-urlencoded` bodies. Only the
   * Keycloak back-channel logout route does (OpenID Connect Back-Channel
   * Logout 1.0); every other route refuses them with 415.
   */
  readonly ivuFormBody?: boolean;
  /**
   * The route receives its JSON body as the raw bytes (a Buffer), unparsed:
   * a signed payment webhook verifies its signature over exactly these
   * bytes before anything parses them (Milestone 1 task 31, INT-1).
   */
  readonly ivuRawBody?: boolean;
}

/** Thrown when a limit is not a positive whole number of bytes up to 1 MiB. */
export class BodyLimitError extends Error {
  override readonly name = 'BodyLimitError';
}

/**
 * Sets the route's body limit in bytes (1 to 1 MiB), and whether it accepts
 * form bodies. One decorator per route: Nest keeps one route config.
 */
export function BodyLimit(
  bytes: number,
  options: { readonly formBody?: true; readonly rawBody?: true } = {},
): MethodDecorator {
  if (!Number.isInteger(bytes) || bytes < 1 || bytes > 1024 * 1024) {
    throw new BodyLimitError('a body limit is 1 to 1048576 bytes');
  }
  const config: IvuRouteConfig = {
    ivuBodyLimit: bytes,
    ...(options.formBody === true ? { ivuFormBody: true } : {}),
    ...(options.rawBody === true ? { ivuRawBody: true } : {}),
  };
  return RouteConfig(config);
}

/** The body limit a route declared, if any (read in the onRoute hook). */
export function declaredBodyLimit(config: unknown): number | undefined {
  if (typeof config !== 'object' || config === null) return undefined;
  const value = (config as IvuRouteConfig).ivuBodyLimit;
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined;
}

/** True when the route declared that it accepts form bodies. */
export function acceptsFormBody(config: unknown): boolean {
  return (
    typeof config === 'object' && config !== null && (config as IvuRouteConfig).ivuFormBody === true
  );
}

/** True when the route takes its JSON body as raw bytes (signed webhooks). */
export function acceptsRawBody(config: unknown): boolean {
  return (
    typeof config === 'object' && config !== null && (config as IvuRouteConfig).ivuRawBody === true
  );
}
