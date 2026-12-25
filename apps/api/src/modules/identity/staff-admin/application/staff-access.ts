import {
  ConflictException,
  ForbiddenException,
  HttpException,
  NotFoundException,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import {
  KeyStoreError,
  executeIdempotent,
  type ContextTransaction,
  type Database,
  type IdempotencyRequest,
  type IdempotentOutcome,
  type Principal,
  type RequestAuthorization,
  type TransactionContext,
} from '../../../../platform/index.js';

// Shared pieces of the staff administration routes, used by the features'
// application functions and controllers (Milestone 1 task 3;
// data model 4.3; threat model API-2, API-5, PG-8). The caller and their
// tenant scope come only from the guards (the verified principal and the
// server-loaded context, TEN-01); a database refusal becomes a fixed code
// and never echoes the database message, which may name values.

/** Thrown when a route runs without what the guards must have set (a wiring bug, 500). */
export class GuardResultMissingError extends Error {
  override readonly name = 'GuardResultMissingError';
}

/** The signed-in staff member and their server-side scope. */
export interface StaffCaller {
  readonly personId: string;
  readonly tenantIds: readonly string[];
}

/** The caller as the policy guard established it. */
export function staffCaller(
  principal: Principal | undefined,
  authorization: RequestAuthorization | undefined,
): StaffCaller {
  if (principal?.kind !== 'person') throw new GuardResultMissingError('no person principal');
  const access = authorization?.access;
  if (access === undefined) throw new GuardResultMissingError('no caller context');
  return { personId: principal.personId, tenantIds: access.tenantIds };
}

/**
 * The transaction context of a staff route: the caller's own scope, never
 * all-tenant scope (no staff route is D3 rule 1). The database functions
 * check the caller's permission on the target tenant themselves.
 */
export function staffContext(caller: StaffCaller): TransactionContext {
  return { tenantIds: caller.tenantIds, personId: caller.personId, scopeAll: false };
}

/** Database refusals with their HTTP status; the code becomes `identity.<suffix>`. */
const REFUSALS: Readonly<Record<string, 403 | 404 | 409 | 422>> = {
  'core.permission_denied': 403,
  'core.grant_not_allowed': 403,
  'core.target_protected': 403,
  'core.person_out_of_scope': 403,
  'core.offboard_other_tenants': 403,
  'core.offboard_learner': 403,
  'core.grant_self_approval': 403,
  'core.grant_approver_is_requester': 403,
  'core.grant_conflict': 403,
  // Two-person removal of HQ privileged holders (Milestone 1 task 4).
  'core.removal_self': 403,
  'core.removal_actor_under_removal': 403,
  'core.removal_approver_is_target': 403,
  'core.removal_approver_is_requester': 403,
  'core.removal_approver_not_allowed': 403,
  'core.removal_approver_conflict': 403,
  'core.removal_not_found': 404,
  'core.removal_already_requested': 409,
  'core.removal_not_pending': 409,
  'core.removal_expired': 409,
  'core.removal_requester_busy': 409,
  'core.removal_cooling_down': 409,
  'core.removal_requester_not_allowed': 409,
  'core.removal_takeover_limit': 409,
  'core.removal_suspension_not_pending': 409,
  'core.removal_target_not_privileged': 422,
  // HQ emergency access review and bulk-export limits (Milestone 1 task 57).
  'core.review_by_grantee': 403,
  'core.review_by_approver': 403,
  'core.export_approver_is_requester': 403,
  'core.review_not_found': 404,
  'core.export_not_found': 404,
  'core.review_not_pending': 409,
  'core.export_not_pending': 409,
  'core.export_not_approved': 409,
  'core.export_expired': 409,
  'core.export_rate_limited': 409,
  'core.export_bulk_open': 409,
  'core.export_no_auditor': 409,
  'core.review_outcome_invalid': 422,
  'core.review_finding_required': 422,
  'core.review_finding_unexpected': 422,
  'core.export_kind_unknown': 422,
  'core.export_size_invalid': 422,
  'core.export_too_large': 422,
  'core.export_scope_invalid': 422,
  'core.export_larger_than_approved': 422,
  // The guard already answered 404 outside the scope; inside it, the
  // object does not exist in this tenant.
  'core.tenant_out_of_scope': 404,
  'core.membership_not_found': 404,
  'core.invitation_not_pending': 409,
  // The daily invitation limit (Milestone 2 task 3), as core.export_rate_limited.
  'core.invitation_rate_limited': 409,
  'core.setup_link_not_eligible': 409,
  'core.grant_not_pending': 409,
  'core.grant_not_active': 409,
  'core.grant_membership_inactive': 409,
  'core.role_not_grantable': 422,
  'core.role_scope_mismatch': 422,
  'core.role_object_scope': 422,
  'core.reason_invalid': 422,
  'core.grant_too_long': 422,
  'core.grant_backdated': 422,
  'core.break_glass_too_wide': 422,
  'core.break_glass_future': 422,
  'core.grant_role_retired': 422,
};

/** SQLSTATE classes of a refused request without a known code: refusal, bad value, constraint. */
function fallbackStatus(sqlState: string): 403 | 422 | undefined {
  if (sqlState === '42501') return 403;
  if (sqlState === '22023' || sqlState.startsWith('23') || sqlState === 'P0001') return 422;
  return undefined;
}

function databaseFailure(error: unknown): { code: string; prefix: string | undefined } | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current instanceof Error; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) {
      const prefix = /^(core\.[a-z_]+):/.exec(current.message)?.[1];
      return { code, prefix };
    }
    current = current.cause;
  }
  return undefined;
}

function exception(status: 403 | 404 | 409 | 422, code: string): HttpException {
  switch (status) {
    case 403:
      return new ForbiddenException({ code });
    case 404:
      return new NotFoundException();
    case 409:
      return new ConflictException({ code });
    case 422:
      return new UnprocessableEntityException({ code });
  }
}

/**
 * Turns a refusal by the identity functions, or a key store that is not
 * configured, into a fixed problem; anything else is returned unchanged.
 */
export function identityProblem(error: unknown): unknown {
  if (error instanceof HttpException) return error;
  if (error instanceof KeyStoreError) {
    // Production before the KMS store (Milestone 1 task 14): fail closed.
    if (error.message.startsWith('keystore.not_configured')) {
      return new ServiceUnavailableException({ code: 'identity.key_store_unavailable' });
    }
    return new UnprocessableEntityException({ code: 'identity.personal_data_invalid' });
  }
  const failure = databaseFailure(error);
  if (failure === undefined) return error;
  const known = failure.prefix === undefined ? undefined : REFUSALS[failure.prefix];
  if (known !== undefined) {
    return exception(known, `identity.${failure.prefix!.slice('core.'.length)}`);
  }
  const status = fallbackStatus(failure.code);
  return status === undefined ? error : exception(status, 'identity.request_refused');
}

/** Runs `work` and maps its identity refusals (identityProblem). */
export async function refusalsMapped<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw identityProblem(error);
  }
}

/** Epoch milliseconds (as the queries read times) to ISO 8601. */
export function iso(milliseconds: number): string {
  return new Date(milliseconds).toISOString();
}

/** Like iso(), for a nullable time. */
export function isoOrNull(milliseconds: number | null): string | null {
  return milliseconds === null ? null : iso(milliseconds);
}

/** What a staff write needs from the request, all from the server side. */
export interface StaffWriteRequest {
  readonly caller: StaffCaller;
  /** The tenant of the route, already checked by the policy guard. */
  readonly tenantId: string;
  /** The idempotency key, route and request hash (the interceptor). */
  readonly idempotency: IdempotencyRequest;
}

/**
 * Runs one state-changing staff action at most once per key (SRS §19, D13):
 * the key belongs to the caller on the route's tenant, and the work runs in
 * the caller's own scope on the app_api writer. `work` returns the id of
 * the resource it made or changed; it has no effect outside the
 * transaction (the worker jobs start from outbox events).
 */
export function staffWrite<T>(
  db: Database,
  request: StaffWriteRequest,
  result: { readonly statusCode: 200 | 201; readonly resourceType: string },
  work: (tx: ContextTransaction) => Promise<{ readonly id: string; readonly value: T }>,
): Promise<IdempotentOutcome<T>> {
  return refusalsMapped(() =>
    executeIdempotent(
      db,
      staffContext(request.caller),
      { ...request.idempotency, tenantId: request.tenantId, principalId: request.caller.personId },
      async (tx) => {
        const { id, value } = await work(tx);
        return { result: { ...result, resourceId: id }, value };
      },
    ),
  );
}

/** The resource id a first run or a replay names. */
export function resourceIdOf(outcome: IdempotentOutcome<unknown>): string {
  const id = outcome.result.resourceId;
  if (id === null || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id)) {
    throw new Error('identity.result_invalid');
  }
  return id;
}

/** The write request of a staff route, from what the guards and the interceptor set. */
export function writeRequest(
  principal: Principal | undefined,
  authorization: RequestAuthorization | undefined,
  tenantId: string,
  idempotency: IdempotencyRequest | undefined,
): StaffWriteRequest {
  if (idempotency === undefined) throw new GuardResultMissingError('no idempotency request');
  return { caller: staffCaller(principal, authorization), tenantId, idempotency };
}

/** The `core.<code>` prefix of a database refusal, drizzle-wrapped or not. */
export function refusalCode(error: unknown): string | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current instanceof Error; depth += 1) {
    const match = /^(core\.[a-z_]+):/.exec(current.message);
    if (match !== null) return match[1];
    current = current.cause;
  }
  return undefined;
}
