import { createParamDecorator, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { GlobalScopeAuthorization } from '../../db/context/global-scope.js';
import type { CallerAccess } from '../caller-access.js';
import type { CheckObjectType } from '../model/authorization-model.js';
import type { PermissionCode } from './permission-registry.js';

// Explicit permission rules per route (SEC-02; data model 4.3 layer 2;
// Milestone 0 task 13). Every route declares exactly one rule, or is a
// @PublicRoute() (no caller to check). A route with no rule is refused by
// the policy guard (deny by default) and fails the CI route check
// (route-rules.spec.ts) before it can ship.

/**
 * Where the guard finds the object a route touches: a path parameter, body
 * field or query field holding its ID, or the fixed HQ tenant, resolved on
 * the server (routes that run with all-tenant scope use it, so the HQ id
 * never comes from the request; task 13 review, lead decision).
 */
export type ObjectSelector =
  | {
      readonly type: CheckObjectType;
      readonly from: 'param' | 'body' | 'query';
      readonly name: string;
    }
  | { readonly type: 'tenant'; readonly hq: true };

/** The HQ tenant as a route's object (`@RequirePermission(code, HQ_TENANT_OBJECT)`). */
export const HQ_TENANT_OBJECT = { type: 'tenant', hq: true } as const satisfies ObjectSelector;

/** One route's rule. */
export type PermissionRule =
  | {
      readonly kind: 'permission';
      readonly permission: PermissionCode;
      readonly object: ObjectSelector;
    }
  | { readonly kind: 'self'; readonly permission: PermissionCode }
  | { readonly kind: 'service'; readonly permission: PermissionCode };

/** Route metadata read by the policy guard and the CI route check. */
export const PermissionRuleMetadata = Reflector.createDecorator<PermissionRule>();

/**
 * A person needs `permission` on the object the route touches: OpenFGA
 * decides (role, tenant hierarchy, object scope, time conditions). An
 * object outside the caller's scope answers 404, not 403.
 */
export const RequirePermission = (
  permission: PermissionCode,
  object: ObjectSelector,
): MethodDecorator & ClassDecorator =>
  PermissionRuleMetadata({ kind: 'permission', permission, object });

/** A self rule (for example `core.self.read`): any signed-in, active person. */
export const SelfPermission = (permission: PermissionCode): MethodDecorator & ClassDecorator =>
  PermissionRuleMetadata({ kind: 'self', permission });

/** A service route: the service principal's fixed permission list decides (03 4.1). */
export const ServicePermission = (permission: PermissionCode): MethodDecorator & ClassDecorator =>
  PermissionRuleMetadata({ kind: 'service', permission });

/** What the policy guard established for this request. */
export interface RequestAuthorization {
  readonly permission: PermissionCode;
  /** The caller's server-loaded context (persons only). */
  readonly access?: CallerAccess;
  /** Set only on a requires_global_scope route for a caller who may use it (D3). */
  readonly globalScope?: GlobalScopeAuthorization;
}

/** Request field where the policy guard puts its result. */
export interface AuthorizedRequest {
  authorization?: RequestAuthorization;
}

/** Injects the policy guard's result into a handler parameter. */
export const CurrentAuthorization = createParamDecorator(
  (_data: unknown, context: ExecutionContext): RequestAuthorization | undefined =>
    context.switchToHttp().getRequest<AuthorizedRequest>().authorization,
);
