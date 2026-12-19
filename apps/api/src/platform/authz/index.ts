// Public entry point of platform/authz (ADR-009): the caller's server-side
// access (memberships, grants, tenant scope) and the all-tenant scope
// decision. The OpenFGA model, the policy guard and the context cache come
// with Milestone 0 task 13.
export { loadCallerAccess, CallerAccessError } from './caller-access.js';
export type { CallerAccess, CallerMembership } from './caller-access.js';
export { decideGlobalScope } from './global-scope-decision.js';
export type { GlobalScopeDecisionInput } from './global-scope-decision.js';
