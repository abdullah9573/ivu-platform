import {
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
  type CanActivate,
  type ExecutionContext,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import {
  FirstSignInMetadata,
  RouteAudienceMetadata,
  type AuthenticatedRequest,
} from '../../auth/auth.decorators.js';
import type { PersonPrincipal, Principal } from '../../auth/principal.js';
import { HQ_TENANT_ID } from '../../db/hq-tenant.js';
import type { CallerAccess } from '../caller-access.js';
import { decideGlobalScope } from '../global-scope-decision.js';
import {
  AuthorizationUnavailableError,
  type AuthorizationChecker,
} from '../openfga/openfga-clients.js';
import type { AuthzAuditSink, DenialReason } from './authz-audit.js';
import {
  PermissionRuleMetadata,
  type AuthorizedRequest,
  type ObjectSelector,
  type PermissionRule,
} from './permission-rules.js';
import { SERVICE_PERMISSIONS, permissionDefinition } from './permission-registry.js';

// The deny-by-default policy guard (SEC-02, TEN-05, FMS-09; data model 4.3
// layers 1 and 2; threat model FGA-4, FGA-5, FGA-6, TOP-1, TOP-2;
// Milestone 0 task 13). Registered globally after the sign-in guard:
//
// 1. Public routes (@PublicRoute) need no caller and pass; every other
//    route must declare exactly one rule, or it is refused.
// 2. The caller's context (memberships, grants, tenant scope) comes from
//    the signed cache or the database, never from the request (TEN-01).
// 3. A permission rule asks OpenFGA, with the pinned model and a context
//    built from server values only. OpenFGA down or slow means 503, never
//    an allow (FGA-6).
// 4. A refusal is audited (FGA-5). An object outside the caller's tenant
//    scope answers 404, so its existence is never confirmed; 403 only for
//    an object the caller can see but may not act on (decided 2026-12-17).
// 5. On a requires_global_scope permission (D3 rule 1), on a route whose
//    object is the fixed HQ tenant (HQ_TENANT_OBJECT), the guard itself
//    decides all-tenant scope from the loaded grants (the qualifying
//    grant's role must hold the permission) and audits its use.

/** Injection token of the OpenFGA checker (AuthorizationChecker). */
export const AUTHORIZATION_CHECKER = Symbol('AUTHORIZATION_CHECKER');
/** Injection token of the caller-context loader (AuthContextLoader). */
export const AUTH_CONTEXT_LOADER = Symbol('AUTH_CONTEXT_LOADER');
/** Injection token of the guard's audit sink (AuthzAuditSink). */
export const AUTHZ_AUDIT = Symbol('AUTHZ_AUDIT');
/** Injection token of the guard's clock. */
export const AUTHZ_CLOCK = Symbol('AUTHZ_CLOCK');

/** Loads the caller's context (AuthContextCache in the app). */
export interface AuthContextLoader {
  load(principal: PersonPrincipal): Promise<CallerAccess>;
}

interface HttpRequest extends AuthenticatedRequest, AuthorizedRequest {
  readonly params?: Record<string, unknown>;
  readonly body?: unknown;
  readonly query?: Record<string, unknown>;
  readonly routeOptions?: { readonly url?: string };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Global permission guard: every route has an explicit rule, or it is refused. */
@Injectable()
export class PolicyGuard implements CanActivate {
  private readonly logger = new Logger('Authz');

  constructor(
    private readonly reflector: Reflector,
    @Inject(AUTHORIZATION_CHECKER) private readonly checker: AuthorizationChecker,
    @Inject(AUTH_CONTEXT_LOADER) private readonly contexts: AuthContextLoader,
    @Inject(AUTHZ_AUDIT) private readonly audit: AuthzAuditSink,
    @Inject(AUTHZ_CLOCK) private readonly now: () => Date,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const targets = [context.getHandler(), context.getClass()];
    const audience = this.reflector.getAllAndOverride(RouteAudienceMetadata, targets) ?? 'person';
    if (audience === 'public') return true;

    const request = context.switchToHttp().getRequest<HttpRequest>();
    if (audience === 'registration') {
      return this.registration(
        request,
        this.reflector.getAllAndOverride(PermissionRuleMetadata, targets),
      );
    }
    const principal = request.principal;
    if (principal === undefined && request.registrant !== undefined) {
      return this.firstSignIn(
        request,
        this.reflector.getAllAndOverride(PermissionRuleMetadata, targets),
        this.reflector.getAllAndOverride(FirstSignInMetadata, targets) === true,
      );
    }
    // The sign-in guard runs first; no principal here means it did not, so
    // refuse rather than guess (fail closed).
    if (principal === undefined) throw new ForbiddenException();

    const rule = this.reflector.getAllAndOverride(PermissionRuleMetadata, targets);
    const route = request.routeOptions?.url;
    if (rule === undefined) {
      this.logger.error({ route }, 'Route has no permission rule; refused (deny by default)');
      return this.deny(principal, 'none', 'no_rule', route);
    }
    const definition = permissionDefinition(rule.permission);
    if (definition === undefined) return this.deny(principal, rule.permission, 'no_rule', route);

    switch (rule.kind) {
      case 'service':
        return this.service(request, principal, rule, route);
      case 'self':
        if (principal.kind !== 'person' || !definition.self || definition.registration === true) {
          return this.deny(principal, rule.permission, 'wrong_principal', route);
        }
        request.authorization = {
          permission: rule.permission,
          access: await this.loadContext(principal),
        };
        return true;
      case 'permission':
        if (principal.kind !== 'person' || definition.self) {
          return this.deny(principal, rule.permission, 'wrong_principal', route);
        }
        return this.person(request, principal, rule, definition.requiresGlobalScope, route);
    }
  }

  /**
   * The registration route (Milestone 1 task 2): the sign-in guard verified
   * a registration client's token and set the registrant; the route must
   * declare the registration self rule. There is no person yet, so there is
   * no caller context to load and no person to audit a refusal under: a
   * misconfigured route is refused and logged (fail closed).
   */
  private registration(request: HttpRequest, rule: PermissionRule | undefined): true {
    const definition = rule === undefined ? undefined : permissionDefinition(rule.permission);
    if (
      rule?.kind !== 'self' ||
      definition?.registration !== true ||
      request.registrant === undefined
    ) {
      this.logger.error(
        { route: request.routeOptions?.url },
        'Registration route without the registration rule or registrant; refused',
      );
      throw new ForbiddenException();
    }
    request.authorization = { permission: rule.permission };
    return true;
  }

  /**
   * The first sign-in of an applicant without an account (Milestone 1 task
   * 37b (f)): the sign-in guard set a registrant on a @FirstSignInRoute().
   * Only a self rule that is not the registration rule passes, and there is
   * no caller context (no person yet): the route reads nothing of anyone
   * and decides itself. Anything else is refused and logged (fail closed).
   */
  private firstSignIn(
    request: HttpRequest,
    rule: PermissionRule | undefined,
    marked: boolean,
  ): true {
    const definition = rule === undefined ? undefined : permissionDefinition(rule.permission);
    if (
      !marked ||
      rule?.kind !== 'self' ||
      definition?.self !== true ||
      definition.registration === true
    ) {
      this.logger.error(
        { route: request.routeOptions?.url },
        'Registrant on a route that is not a first-sign-in self route; refused',
      );
      throw new ForbiddenException();
    }
    request.authorization = { permission: rule.permission };
    return true;
  }

  private async person(
    request: HttpRequest,
    principal: PersonPrincipal,
    rule: Extract<PermissionRule, { kind: 'permission' }>,
    requiresGlobalScope: boolean,
    route: string | undefined,
  ): Promise<true> {
    const objectId = selectObjectId(request, rule.object);
    const object = { type: rule.object.type, id: objectId ?? '' };
    // A malformed ID cannot name an object the caller may see: 404 (no hint).
    if (objectId === undefined) {
      return this.deny(principal, rule.permission, 'invalid_object', route, object, false);
    }
    const access = await this.loadContext(principal);
    const now = this.now();

    const liveGrantIds = liveGrantIdsFor(access, rule.permission);
    let allowed: boolean;
    try {
      allowed =
        liveGrantIds.length > 0 &&
        (await this.checker.check({
          personId: principal.personId,
          permission: rule.permission,
          object,
          liveGrantIds,
          now,
        }));
    } catch (error) {
      if (error instanceof AuthorizationUnavailableError) {
        this.logger.error({ err: error, route }, 'OpenFGA unavailable; request refused (503)');
        throw new ServiceUnavailableException();
      }
      throw error;
    }
    const visible = object.type === 'tenant' && access.tenantIds.includes(object.id);
    if (!allowed)
      return this.deny(principal, rule.permission, 'not_permitted', route, object, visible);

    if (!requiresGlobalScope) {
      request.authorization = { permission: rule.permission, access };
      return true;
    }
    // All-tenant scope only for a check on the HQ tenant itself, through a
    // grant whose role holds this permission (D3; task 13 review B1).
    // The route must name the fixed HQ object (HQ_TENANT_OBJECT), as the CI
    // route check requires; an HQ id taken from the request never counts
    // (review R3-D3).
    const globalScope =
      'hq' in rule.object && rule.object.hq === true && object.id === HQ_TENANT_ID
        ? decideGlobalScope({ access, permission: rule.permission, now })
        : null;
    if (globalScope === null) {
      return this.deny(principal, rule.permission, 'no_global_scope', route, object, visible);
    }
    // D3: audited each time; if the event cannot be written, the scope is
    // not used (the error surfaces as a 500 and nothing runs).
    await this.audit.globalScopeUsed({
      principal,
      permission: rule.permission,
      grantId: globalScope.grantId,
      ...(route !== undefined ? { route } : {}),
      occurredAt: now,
    });
    request.authorization = { permission: rule.permission, access, globalScope };
    return true;
  }

  private async service(
    request: HttpRequest,
    principal: Principal,
    rule: PermissionRule,
    route: string | undefined,
  ): Promise<true> {
    if (principal.kind !== 'service') {
      return this.deny(principal, rule.permission, 'wrong_principal', route);
    }
    const allowed = SERVICE_PERMISSIONS[principal.clientId] ?? [];
    if (!allowed.includes(rule.permission)) {
      return this.deny(principal, rule.permission, 'service_not_permitted', route);
    }
    request.authorization = { permission: rule.permission };
    return true;
  }

  private async loadContext(principal: PersonPrincipal): Promise<CallerAccess> {
    try {
      return await this.contexts.load(principal);
    } catch (error) {
      this.logger.error({ err: error }, 'Caller context unavailable; request refused (503)');
      throw new ServiceUnavailableException();
    }
  }

  private async deny(
    principal: Principal,
    permission: string,
    reason: DenialReason,
    route: string | undefined,
    object?: { readonly type: ObjectSelector['type']; readonly id: string },
    visible = true,
  ): Promise<never> {
    this.logger.warn({ reason, permission, route }, 'Request refused by the policy guard');
    await this.audit.denied({
      principal,
      permission,
      reason,
      ...(object !== undefined ? { object } : {}),
      ...(route !== undefined ? { route } : {}),
      occurredAt: this.now(),
    });
    // Outside the caller's scope: 404, so the object's existence is never
    // confirmed (data model 4.3).
    if (object !== undefined && !visible) throw new NotFoundException();
    throw new ForbiddenException();
  }
}

/**
 * The caller's grants that may count for a permission: only those whose
 * current role (loaded from the database with the context) holds it, so a
 * permission removed from a role stops within the context lifetime, before
 * any tuple sync (task 13 review S1, D16).
 */
export function liveGrantIdsFor(access: CallerAccess, permission: string): string[] {
  return access.grants
    .filter((grant) => grant.role.permissions.includes(permission))
    .map((grant) => grant.id);
}

/** The object ID from the declared place, only if it is a lower-case UUID. */
export function selectObjectId(
  request: { params?: unknown; body?: unknown; query?: unknown },
  selector: ObjectSelector,
): string | undefined {
  // The fixed HQ object is resolved here, never read from the request.
  if ('hq' in selector) return selector.hq === true ? HQ_TENANT_ID : undefined;
  const source =
    selector.from === 'param'
      ? request.params
      : selector.from === 'body'
        ? request.body
        : request.query;
  if (source === null || typeof source !== 'object') return undefined;
  if (!Object.hasOwn(source, selector.name)) return undefined;
  const value = (source as Record<string, unknown>)[selector.name];
  return typeof value === 'string' && UUID.test(value) ? value : undefined;
}
