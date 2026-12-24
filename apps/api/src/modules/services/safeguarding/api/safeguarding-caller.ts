import type {
  IdempotencyRequest,
  Principal,
  RequestAuthorization,
} from '../../../../platform/index.js';
import type { SafeguardingCaller } from '../application/safeguarding-access.js';

/** Thrown when a route runs without what the guards must have set (a wiring bug, 500). */
class GuardResultMissingError extends Error {
  override readonly name = 'GuardResultMissingError';
}

/** The caller as the policy guard established it (scope from server-side membership only). */
export function safeguardingCaller(
  principal: Principal | undefined,
  authorization: RequestAuthorization | undefined,
): SafeguardingCaller {
  if (principal?.kind !== 'person') throw new GuardResultMissingError('no person principal');
  const access = authorization?.access;
  if (access === undefined) throw new GuardResultMissingError('no caller context');
  return { personId: principal.personId, tenantIds: access.tenantIds };
}

/** The interceptor's idempotency request of a route marked @Idempotent(). */
export function idempotencyOf(request: IdempotencyRequest | undefined): IdempotencyRequest {
  if (request === undefined) throw new GuardResultMissingError('no idempotency request');
  return request;
}
