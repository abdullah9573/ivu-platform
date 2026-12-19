import { getCorrelationId } from '../../context/correlation-context.js';
import { HQ_TENANT_ID } from '../hq-tenant.js';

// When a caller may run with all-tenant scope (database design D3, "When
// scope_all may be set"; threat model TOP-6). withTransactionContext()
// accepts `scopeAll: true` only with an authorization issued here, on the
// app_api_hq pool; the database adds its own wall (app.scope_all() is false
// in any session that is not app_api_hq).
//
// The grants come from core.role_grants and the role catalog, loaded by
// platform/authz loadCallerAccess() (task 12); the route flag from the
// permission registry (task 13): platform/authz loads both itself and is
// the only production caller (an ESLint rule keeps every other module from
// importing this file's functions). The qualifying grant's role must hold
// the route's permission (task 13 review B1). The audit event that D3 asks
// for each time (`core.global_scope.used`) is written by the policy guard
// before the scope is used (task 13).
//
// An authorization is short-lived and bound to one request: it is valid for
// GLOBAL_SCOPE_MAX_AGE_MS after the decision and only under the correlation
// id it was issued for (review SEC-1, SF-3).

/** How long an authorization stays usable after the decision. */
export const GLOBAL_SCOPE_MAX_AGE_MS = 30_000;

/** One role grant of the caller, as loaded on the server (never from the client). */
export interface GlobalScopeGrant {
  readonly id: string;
  readonly tenantId: string;
  readonly scopeObjectId: string | null;
  readonly kind: 'standard' | 'delegation' | 'break_glass';
  readonly status: 'requested' | 'approved' | 'rejected' | 'revoked';
  readonly revokedAt: Date | null;
  readonly validFrom: Date;
  readonly validTo: Date | null;
  readonly role: {
    readonly code: string;
    readonly inheritsDown: boolean;
    readonly allowsGlobalScope: boolean;
    /** The role's current permission codes (core.role_permissions), loaded with the grant. */
    readonly permissions: readonly string[];
  };
}

export interface GlobalScopeRequest {
  /** The route's permission is marked `requires_global_scope` in code (rule 1). */
  readonly routeRequiresGlobalScope: boolean;
  /**
   * The route's declared permission: the qualifying grant's own role must
   * hold it, so all-tenant scope never comes from a grant that does not
   * permit this route (task 13 review B1).
   */
  readonly permission: string;
  readonly grants: readonly GlobalScopeGrant[];
  /** Injected clock. */
  readonly now: Date;
}

export interface GlobalScopeAuthorization {
  /** The grant that allows all-tenant scope, for the audit event. */
  readonly grantId: string;
  readonly roleCode: string;
  /** Decision time in epoch milliseconds: a number, so the frozen object cannot change it. */
  readonly decidedAtMs: number;
  /** The request or job it was issued for; null outside one. */
  readonly correlationId: string | null;
}

/** Roles that never get all-tenant scope, whatever their flags say (rule 3). */
const NEVER_GLOBAL_ROLES: readonly string[] = ['platform_admin'];

// Only objects created by authorizeGlobalScope() count, so a hand-built or
// copied object cannot switch on all-tenant scope.
const issued = new WeakSet<object>();

function qualifies(grant: GlobalScopeGrant, permission: string, now: Date): boolean {
  return (
    grant.role.permissions.includes(permission) &&
    grant.tenantId === HQ_TENANT_ID &&
    grant.scopeObjectId === null &&
    grant.status === 'approved' &&
    grant.revokedAt === null &&
    grant.validFrom.getTime() <= now.getTime() &&
    (grant.validTo === null || grant.validTo.getTime() > now.getTime()) &&
    grant.kind !== 'break_glass' &&
    grant.role.inheritsDown &&
    grant.role.allowsGlobalScope &&
    !NEVER_GLOBAL_ROLES.includes(grant.role.code)
  );
}

/**
 * Applies the three D3 rules. Returns an authorization for
 * withTransactionContext(), or null: the caller then runs on `app_api` with
 * an explicit tenant array.
 */
export function authorizeGlobalScope(request: GlobalScopeRequest): GlobalScopeAuthorization | null {
  if (!request.routeRequiresGlobalScope) return null;
  const grant = request.grants.find((candidate) =>
    qualifies(candidate, request.permission, request.now),
  );
  if (grant === undefined) return null;
  const authorization: GlobalScopeAuthorization = Object.freeze({
    grantId: grant.id,
    roleCode: grant.role.code,
    decidedAtMs: request.now.getTime(),
    correlationId: getCorrelationId() ?? null,
  });
  issued.add(authorization);
  return authorization;
}

/** True only for an authorization that authorizeGlobalScope() returned. */
export function isGlobalScopeAuthorization(value: unknown): value is GlobalScopeAuthorization {
  return typeof value === 'object' && value !== null && issued.has(value);
}
