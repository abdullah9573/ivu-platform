import type { IncomingMessage } from 'node:http';

// Route pattern (`/users/:id`) of each in-flight request, keyed by the raw
// Node request that pino-http sees. A WeakMap, so entries go with the request.
const routes = new WeakMap<IncomingMessage, string>();

export function rememberRoutePattern(raw: IncomingMessage, pattern: string | undefined): void {
  if (pattern !== undefined) routes.set(raw, pattern);
}

/** The matched route pattern, or undefined for unknown routes (404). */
export function routePatternOf(raw: IncomingMessage): string | undefined {
  return routes.get(raw);
}
