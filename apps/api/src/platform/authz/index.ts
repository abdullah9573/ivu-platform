// Public entry point of platform/authz (ADR-009; Milestone 0 tasks 12 and
// 13): the caller's server-side access, the all-tenant scope decision, the
// OpenFGA model and clients, the tuple sync and drift check, the signed
// auth-context cache and the deny-by-default policy guard with its route
// rules. Modules use the decorators and never call OpenFGA themselves.
export { loadCallerAccess, CallerAccessError } from './caller-access.js';
export type { CallerAccess, CallerMembership } from './caller-access.js';
export { decideGlobalScope } from './global-scope-decision.js';
export type { GlobalScopeDecisionInput } from './global-scope-decision.js';
export {
  AUTHORIZATION_MODEL,
  AUTHORIZATION_MODEL_DIGEST,
  OBJECT_SCOPE_TYPES,
  modelDigest,
} from './model/authorization-model.js';
export type { CheckObjectType, ObjectScopeType } from './model/authorization-model.js';
export {
  AuthorizationUnavailableError,
  OpenFgaChecker,
  OpenFgaTupleStore,
  UnreviewedModelError,
} from './openfga/openfga-clients.js';
export { deployAuthorizationModel } from './openfga/openfga-bootstrap.js';
export type { DeployedModel } from './openfga/openfga-bootstrap.js';
export type {
  AuthorizationChecker,
  ListQuery,
  ListResult,
  OpenFgaSettings,
  PermissionQuery,
} from './openfga/openfga-clients.js';
export { AuthzTupleSync, AuthzSyncInputError } from './sync/authz-tuple-sync.js';
export type {
  AuthzSyncAlert,
  AuthzTupleSyncOptions,
  DriftRunResult,
  SyncResult,
  TupleStore,
} from './sync/authz-tuple-sync.js';
export { AuthContextCache, MAX_CONTEXT_TTL_MS } from './context/auth-context-cache.js';
export type { AuthContextCacheOptions, ContextRejection } from './context/auth-context-cache.js';
export { AuthzModule } from './authz.module.js';
export type { AuthzModuleOptions } from './authz.module.js';
export {
  CurrentAuthorization,
  HQ_TENANT_OBJECT,
  RequirePermission,
  SelfPermission,
  ServicePermission,
} from './guard/permission-rules.js';
export type {
  ObjectSelector,
  PermissionRule,
  RequestAuthorization,
} from './guard/permission-rules.js';
export { PERMISSION_REGISTRY, SERVICE_PERMISSIONS } from './guard/permission-registry.js';
export type { PermissionCode, PermissionDefinition } from './guard/permission-registry.js';
export { checkRouteRules } from './guard/route-rules.js';
export { AuthzAuditWriter } from './guard/authz-audit.js';
export type {
  AuthzAuditSink,
  DeniedCheck,
  DenialReason,
  GlobalScopeUse,
} from './guard/authz-audit.js';
export type { AuthContextLoader } from './guard/policy.guard.js';
export type { RouteRuleFinding, RouteRuleSummary } from './guard/route-rules.js';
