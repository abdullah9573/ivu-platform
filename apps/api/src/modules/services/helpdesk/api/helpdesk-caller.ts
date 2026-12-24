import type {
  IdempotencyRequest,
  Principal,
  RequestAuthorization,
} from '../../../../platform/index.js';
import type { HelpdeskCaller } from '../application/helpdesk-access.js';

/** Thrown when a route runs without what the guards must have set (a wiring bug, 500). */
class GuardResultMissingError extends Error {
  override readonly name = 'GuardResultMissingError';
}

/** The caller as the policy guard established it (scope from server-side membership only). */
export function helpdeskCaller(
  principal: Principal | undefined,
  authorization: RequestAuthorization | undefined,
): HelpdeskCaller {
  if (principal?.kind !== 'person') throw new GuardResultMissingError('no person principal');
  const access = authorization?.access;
  if (access === undefined) throw new GuardResultMissingError('no caller context');
  return { personId: principal.personId, tenantIds: access.tenantIds };
}

/** The signed-in person of a self route. */
export function selfPerson(
  principal: Principal | undefined,
): Extract<Principal, { kind: 'person' }> {
  if (principal?.kind !== 'person') throw new GuardResultMissingError('no person principal');
  return principal;
}

/** The interceptor's idempotency request of a route marked @Idempotent(). */
export function helpdeskIdempotency(request: IdempotencyRequest | undefined): IdempotencyRequest {
  if (request === undefined) throw new GuardResultMissingError('no idempotency request');
  return request;
}

/** A text body: up to 4000 characters (up to 16 KiB of UTF-8) and a few codes. */
export const TEXT_BODY_LIMIT_BYTES = 20 * 1024;
/** IDs and codes only. */
export const SMALL_BODY_BYTES = 512;
