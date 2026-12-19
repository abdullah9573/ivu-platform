import { authorizeGlobalScope, type GlobalScopeAuthorization } from '../db/context/global-scope.js';
import type { CallerAccess } from './caller-access.js';

// The all-tenant scope decision (database design D3, "When scope_all may be
// set"; task 8 review SEC-1; Milestone 0 tasks 12 and 13). platform/authz is
// the only production caller of authorizeGlobalScope() (ESLint), and it
// feeds it grants it loaded itself (loadCallerAccess), never grants from the
// client or the token.
//
// Division of work: task 12 loads the grants (here). Task 13 reads the
// route's `requires_global_scope` flag from the permission registry, calls
// this from the policy guard and writes the audit event D3 asks for each
// time all-tenant scope is used.

/** Inputs of the decision. */
export interface GlobalScopeDecisionInput {
  /** From loadCallerAccess(); never built from request data. */
  readonly access: CallerAccess;
  /**
   * The route's permission is marked `requires_global_scope` (D3 rule 1).
   * TODO(M0-13): read it from the permission registry instead of the caller.
   */
  readonly routeRequiresGlobalScope: boolean;
  readonly now: Date;
}

/**
 * Applies the D3 rules to the caller's server-loaded grants. Returns an
 * authorization for withTransactionContext() on the app_api_hq pool, or
 * null: the caller then runs on app_api with `access.tenantIds`.
 */
export function decideGlobalScope(
  input: GlobalScopeDecisionInput,
): GlobalScopeAuthorization | null {
  return authorizeGlobalScope({
    routeRequiresGlobalScope: input.routeRequiresGlobalScope,
    grants: input.access.grants,
    now: input.now,
  });
}
