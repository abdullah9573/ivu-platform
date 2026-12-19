import { authorizeGlobalScope, type GlobalScopeAuthorization } from '../db/context/global-scope.js';
import type { CallerAccess } from './caller-access.js';
import { permissionDefinition } from './guard/permission-registry.js';

// The all-tenant scope decision (database design D3, "When scope_all may be
// set"; task 8 review SEC-1; Milestone 0 tasks 12 and 13). platform/authz
// is the only production caller of authorizeGlobalScope() (ESLint), and it
// feeds it grants it loaded itself (loadCallerAccess) and the route flag it
// read itself from the permission registry, never values from the client
// or the token. The policy guard calls this and writes the audit event D3
// asks for each time all-tenant scope is used.

/** Inputs of the decision. */
export interface GlobalScopeDecisionInput {
  /** From loadCallerAccess(); never built from request data. */
  readonly access: CallerAccess;
  /** The route's declared permission; its registry entry gives D3 rule 1. */
  readonly permission: string;
  readonly now: Date;
}

/**
 * Applies the D3 rules to the caller's server-loaded grants. Returns an
 * authorization for withTransactionContext() on the app_api_hq pool, or
 * null: the caller then runs on app_api with `access.tenantIds`. An unknown
 * permission never gets all-tenant scope.
 */
export function decideGlobalScope(
  input: GlobalScopeDecisionInput,
): GlobalScopeAuthorization | null {
  return authorizeGlobalScope({
    routeRequiresGlobalScope: permissionDefinition(input.permission)?.requiresGlobalScope === true,
    permission: input.permission,
    grants: input.access.grants,
    now: input.now,
  });
}
