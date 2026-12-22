import 'reflect-metadata';
import { Controller, Get, Module, Post } from '@nestjs/common';
import { DiscoveryModule } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import {
  FirstSignInRoute,
  PublicRoute,
  RegistrationRoute,
  ServiceRoute,
} from '../../auth/auth.decorators.js';
import { PERMISSION_REGISTRY } from './permission-registry.js';
import {
  HQ_TENANT_OBJECT,
  PermissionRuleMetadata,
  RequirePermission,
  SelfPermission,
  ServicePermission,
} from './permission-rules.js';
import { checkRouteRules } from './route-rules.js';

// The route check itself (SEC-02). The app-level test, src/route-rules.spec.ts,
// runs it over the whole AppModule in CI.

@Controller('sample')
class SampleController {
  @RequirePermission('core.membership.manage', { type: 'tenant', from: 'param', name: 'id' })
  @Get(':id')
  ruled(): void {}

  @SelfPermission('core.self.read')
  @Get('me')
  self(): void {}

  @Post('forgotten')
  forgotten(): void {}

  @PublicRoute()
  @RequirePermission('core.membership.manage', { type: 'tenant', from: 'param', name: 'id' })
  @Get('public/:id')
  confused(): void {}

  @PermissionRuleMetadata({ kind: 'self', permission: 'core.unknown.code' as never })
  @Get('unknown')
  unknown(): void {}

  @SelfPermission('core.membership.manage')
  @Get('self-with-role-code')
  selfWithRoleCode(): void {}

  @RequirePermission('core.self.read', { type: 'tenant', from: 'param', name: 'id' })
  @Get('role-with-self-code/:id')
  roleWithSelfCode(): void {}

  @ServicePermission('core.session.revoke')
  @Post('service-rule-on-person-route')
  serviceOnPersonRoute(): void {}

  @ServiceRoute()
  @RequirePermission('core.membership.manage', { type: 'tenant', from: 'param', name: 'id' })
  @Post('person-rule-on-service-route/:id')
  personOnServiceRoute(): void {}

  @ServiceRoute()
  @ServicePermission('core.session.revoke')
  @Post('service')
  service(): void {}

  @RegistrationRoute()
  @SelfPermission('core.self.register')
  @Post('register')
  register(): void {}

  @RegistrationRoute()
  @SelfPermission('core.self.read')
  @Post('register-with-other-rule')
  registerWithOtherRule(): void {}

  @SelfPermission('core.self.register')
  @Post('registration-rule-on-person-route')
  registrationRuleOnPersonRoute(): void {}

  // Milestone 1 task 37b (f): only MeController.me may admit a first sign-in.
  @FirstSignInRoute()
  @SelfPermission('core.self.read')
  @Get('first-sign-in-elsewhere')
  firstSignInElsewhere(): void {}

  helper(): void {}
}

@Controller('me')
class MeController {
  @FirstSignInRoute()
  @SelfPermission('core.self.read')
  @Get()
  me(): void {}

  @FirstSignInRoute()
  @SelfPermission('core.self.register')
  @Get('registration-rule')
  meWithRegistrationRule(): void {}
}

@PublicRoute()
@Controller('health-like')
class PublicController {
  @Get()
  check(): void {}
}

@Module({
  imports: [DiscoveryModule],
  controllers: [SampleController, PublicController, MeController],
})
class SampleModule {}

describe('route rule check (SEC-02)', () => {
  it('reports every route without a valid explicit rule', async () => {
    const app = await Test.createTestingModule({ imports: [SampleModule] }).compile();

    const summary = checkRouteRules(app);

    expect(summary.routes).toBe(17);
    expect(summary.findings.map((f) => [f.handler, f.method, f.problem])).toEqual([
      ['forgotten', 'POST', 'no_rule'],
      ['confused', 'GET', 'public_with_rule'],
      ['unknown', 'GET', 'unknown_permission'],
      ['selfWithRoleCode', 'GET', 'rule_kind_mismatch'],
      ['roleWithSelfCode', 'GET', 'rule_kind_mismatch'],
      ['serviceOnPersonRoute', 'POST', 'rule_kind_mismatch'],
      ['personOnServiceRoute', 'POST', 'rule_kind_mismatch'],
      // The registration rule only on the registration route, and only it there.
      ['registerWithOtherRule', 'POST', 'rule_kind_mismatch'],
      ['registrationRuleOnPersonRoute', 'POST', 'rule_kind_mismatch'],
      // A first sign-in only on GET /v1/me, with a self rule that is not the registration rule.
      ['firstSignInElsewhere', 'GET', 'first_sign_in_not_allowed'],
      ['meWithRegistrationRule', 'GET', 'first_sign_in_not_allowed'],
    ]);
    await app.close();
  });
});

@Controller('global-sample')
class GlobalController {
  @RequirePermission('sis.record.manage', HQ_TENANT_OBJECT)
  @Get('hq')
  hq(): void {}

  @RequirePermission('sis.record.manage', { type: 'tenant', from: 'param', name: 'id' })
  @Get(':id')
  fromRequest(): void {}
}

@Module({ imports: [DiscoveryModule], controllers: [GlobalController] })
class GlobalModule {}

describe('global-scope routes (task 13 review, lead decision)', () => {
  it('requires the fixed HQ object on a route whose permission may use all-tenant scope', async () => {
    const registry = PERMISSION_REGISTRY as unknown as Record<
      string,
      { requiresGlobalScope: boolean }
    >;
    const original = registry['sis.record.manage']!;
    registry['sis.record.manage'] = { ...original, requiresGlobalScope: true };
    try {
      const app = await Test.createTestingModule({ imports: [GlobalModule] }).compile();

      expect(checkRouteRules(app).findings.map((f) => [f.handler, f.problem])).toEqual([
        ['fromRequest', 'global_route_without_hq_object'],
      ]);
      await app.close();
    } finally {
      registry['sis.record.manage'] = original;
    }
  });
});
