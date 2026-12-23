import { RequestMethod, type INestApplicationContext } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants.js';
import { DiscoveryService, MetadataScanner, Reflector } from '@nestjs/core';
import { FirstSignInMetadata, RouteAudienceMetadata } from '../../auth/auth.decorators.js';
import { PermissionRuleMetadata } from './permission-rules.js';
import { permissionDefinition } from './permission-registry.js';

// The CI route check (SEC-02; Milestone 0 task 13): every HTTP route of the
// application must carry an explicit rule. The app-level test
// (src/route-rules.spec.ts) builds the whole AppModule and fails on any
// route this reports. The guard denies such a route at run time too; this
// check stops it before it ships.

/** One HTTP route and the rule problem found on it, if any. */
export interface RouteRuleFinding {
  readonly controller: string;
  readonly handler: string;
  readonly method: string;
  readonly path: string;
  readonly problem:
    | 'no_rule'
    | 'unknown_permission'
    | 'public_with_rule'
    | 'rule_kind_mismatch'
    | 'global_route_without_hq_object'
    | 'first_sign_in_not_allowed';
}

/**
 * The only handler that may admit a first sign-in (Milestone 1 task 37b (f)):
 * GET /v1/me, which handles a registrant without a person itself. Any other
 * handler would receive a caller without a person or a caller context.
 */
export const FIRST_SIGN_IN_HANDLERS: readonly string[] = ['MeController.me GET me'];

/** The path of a controller class (`@Controller('me')`), normalised without slashes. */
function controllerPath(controllerClass: object): string {
  const path = Reflect.getMetadata(PATH_METADATA, controllerClass) as string | string[] | undefined;
  return (Array.isArray(path) ? path.join(',') : (path ?? '')).replace(/^\/+|\/+$/g, '');
}

/** One route that passed, for the test's coverage count. */
export interface RouteRuleSummary {
  readonly routes: number;
  readonly findings: readonly RouteRuleFinding[];
}

/** Scans every controller in the application for routes without a valid rule. */
export function checkRouteRules(app: INestApplicationContext): RouteRuleSummary {
  const discovery = app.get(DiscoveryService);
  const scanner = app.get(MetadataScanner);
  const reflector = app.get(Reflector);
  const findings: RouteRuleFinding[] = [];
  let routes = 0;
  for (const wrapper of discovery.getControllers()) {
    const instance = wrapper.instance as object | undefined;
    if (instance === undefined || instance === null) continue;
    const controllerClass = instance.constructor;
    const prototype = Object.getPrototypeOf(instance) as object;
    for (const name of scanner.getAllMethodNames(prototype)) {
      const handler = (prototype as Record<string, unknown>)[name] as object;
      const path = Reflect.getMetadata(PATH_METADATA, handler) as string | undefined;
      const method = Reflect.getMetadata(METHOD_METADATA, handler) as RequestMethod | undefined;
      if (path === undefined || method === undefined) continue;
      routes += 1;
      const targets = [handler, controllerClass];
      const audience = reflector.getAllAndOverride(RouteAudienceMetadata, targets as never);
      const rule = reflector.getAllAndOverride(PermissionRuleMetadata, targets as never);
      const base = {
        controller: controllerClass.name,
        handler: name,
        method: RequestMethod[method],
        path,
      };
      const firstSignIn =
        reflector.getAllAndOverride(FirstSignInMetadata, targets as never) === true;
      if (
        firstSignIn &&
        // Class, handler, method and controller path, so a look-alike class
        // elsewhere does not pass (domain review of task 37b).
        (!FIRST_SIGN_IN_HANDLERS.includes(
          `${controllerClass.name}.${name} ${RequestMethod[method]} ${controllerPath(controllerClass)}`,
        ) ||
          (audience ?? 'person') !== 'person' ||
          rule?.kind !== 'self' ||
          permissionDefinition(rule.permission)?.registration === true)
      ) {
        findings.push({ ...base, problem: 'first_sign_in_not_allowed' });
        continue;
      }
      if (audience === 'public') {
        // A public route has no caller to check; a rule there would be a lie.
        if (rule !== undefined) findings.push({ ...base, problem: 'public_with_rule' });
      } else if (rule === undefined) {
        findings.push({ ...base, problem: 'no_rule' });
      } else {
        const definition = permissionDefinition(rule.permission);
        if (definition === undefined) {
          findings.push({ ...base, problem: 'unknown_permission' });
        } else if (
          // The guard refuses these at run time; CI refuses them first
          // (task 13 review D-N1): a self rule only with a self code, a
          // permission rule never with one, and service rules only on
          // service routes (and only there).
          (rule.kind === 'self') !== definition.self ||
          (rule.kind === 'service') !== (audience === 'service') ||
          // The registration rule only on the registration route, and only
          // that rule there (Milestone 1 task 2).
          (definition.registration === true) !== (audience === 'registration')
        ) {
          findings.push({ ...base, problem: 'rule_kind_mismatch' });
        } else if (
          // A route that may run with all-tenant scope checks the fixed HQ
          // object, never an id from the request (task 13 review, lead
          // decision).
          rule.kind === 'permission' &&
          definition.requiresGlobalScope &&
          !('hq' in rule.object && rule.object.hq === true)
        ) {
          findings.push({ ...base, problem: 'global_route_without_hq_object' });
        }
      }
    }
  }
  return { routes, findings };
}
