import 'reflect-metadata';
import { Body, Controller, Get, Module, Post } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import {
  FirstSignInRoute,
  PublicRoute,
  RegistrationRoute,
  ServiceRoute,
} from '../../auth/auth.decorators.js';
import { AuthModule } from '../../auth/auth.module.js';
import type { PersonPrincipal } from '../../auth/principal.js';
import { InMemoryIdentityStore } from '../../auth/testing/in-memory-identity-store.js';
import { TEST_ISSUER, TEST_NOW, TokenFactory } from '../../auth/testing/token-factory.js';
import { parseConfig } from '../../config/config.js';
import { HQ_TENANT_ID } from '../../db/hq-tenant.js';
import { AuthzModule } from '../authz.module.js';
import type { CallerAccess } from '../caller-access.js';
import {
  AuthorizationUnavailableError,
  type AuthorizationChecker,
  type PermissionQuery,
} from '../openfga/openfga-clients.js';
import type { AuthzAuditSink, DeniedCheck, GlobalScopeUse } from './authz-audit.js';
import {
  CurrentAuthorization,
  HQ_TENANT_OBJECT,
  RequirePermission,
  SelfPermission,
  ServicePermission,
  type RequestAuthorization,
} from './permission-rules.js';
import { PERMISSION_REGISTRY } from './permission-registry.js';

// The deny-by-default policy guard behind the real sign-in guard (SEC-02;
// threat model FGA-4, FGA-5, FGA-6, TOP-1, TOP-2). OpenFGA is faked here
// (an outside service); the model itself is tested against a real OpenFGA
// in authorization-model.int.spec.ts.

const PERSON = '01900000-0000-7000-8000-0000000000a1';
const OWN_TENANT = '01900000-0000-7000-8000-0000000000b1';
const CHILD_TENANT = '01900000-0000-7000-8000-0000000000b2';
const FOREIGN_TENANT = '01900000-0000-7000-8000-0000000000b9';
const GRANT = '01900000-0000-7000-8000-0000000000c1';
const OTHER_GRANT = '01900000-0000-7000-8000-0000000000c2';

@Controller('probe')
class ProbeController {
  @RequirePermission('core.membership.manage', { type: 'tenant', from: 'param', name: 'tenantId' })
  @Get('tenants/:tenantId/members')
  members(@CurrentAuthorization() authorization: RequestAuthorization): object {
    return { permission: authorization.permission, tenants: authorization.access?.tenantIds };
  }

  @RequirePermission('core.membership.manage', { type: 'tenant', from: 'body', name: 'parentId' })
  @Post('tenants')
  create(@Body() body: unknown): object {
    return { body };
  }

  @SelfPermission('core.self.read')
  @Get('me')
  me(@CurrentAuthorization() authorization: RequestAuthorization): object {
    return { personId: authorization.access?.personId };
  }

  @Get('forgotten')
  forgotten(): object {
    return { reached: true };
  }

  @RegistrationRoute()
  @SelfPermission('core.self.register')
  @Post('register')
  register(@CurrentAuthorization() authorization: RequestAuthorization): object {
    return { permission: authorization.permission, hasAccess: authorization.access !== undefined };
  }

  // Milestone 1 task 37b (f): the first sign-in on GET /v1/me.
  @FirstSignInRoute()
  @SelfPermission('core.self.read')
  @Get('first-sign-in')
  firstSignIn(@CurrentAuthorization() authorization: RequestAuthorization): object {
    return { permission: authorization.permission, hasAccess: authorization.access !== undefined };
  }

  // Misconfigured on purpose: the registration rule on a first-sign-in route.
  @FirstSignInRoute()
  @SelfPermission('core.self.register')
  @Get('first-sign-in-registration-rule')
  firstSignInRegistrationRule(): object {
    return { reached: true };
  }

  // Misconfigured on purpose: a registration route with an ordinary self rule.
  @RegistrationRoute()
  @SelfPermission('core.self.read')
  @Post('register-wrong-rule')
  registerWrongRule(): object {
    return { reached: true };
  }

  // Misconfigured on purpose: the registration rule on a person route.
  @SelfPermission('core.self.register')
  @Post('register-on-person-route')
  registerOnPersonRoute(): object {
    return { reached: true };
  }

  @PublicRoute()
  @Get('public')
  open(): object {
    return { ok: true };
  }

  @ServiceRoute()
  @ServicePermission('core.session.revoke')
  @Post('service-only')
  serviceOnly(): object {
    return { reached: true };
  }

  @RequirePermission('sis.record.manage', HQ_TENANT_OBJECT)
  @Get('global-hq')
  globalHq(@CurrentAuthorization() authorization: RequestAuthorization): object {
    return { global: authorization.globalScope !== undefined };
  }

  @RequirePermission('sis.record.manage', { type: 'tenant', from: 'param', name: 'tenantId' })
  @Get('global/:tenantId')
  global(@CurrentAuthorization() authorization: RequestAuthorization): object {
    return { global: authorization.globalScope !== undefined };
  }
}

@Module({ controllers: [ProbeController] })
class ProbeModule {}

class FakeChecker implements AuthorizationChecker {
  readonly queries: PermissionQuery[] = [];
  allowed = new Set<string>();
  down = false;

  check(query: PermissionQuery): Promise<boolean> {
    this.queries.push(query);
    if (this.down) return Promise.reject(new AuthorizationUnavailableError('down'));
    return Promise.resolve(this.allowed.has(`${query.permission}@${query.object.id}`));
  }

  listObjects(): Promise<never> {
    return Promise.reject(new Error('not used'));
  }
}

class RecordingAudit implements AuthzAuditSink {
  readonly denials: DeniedCheck[] = [];
  readonly globalUses: GlobalScopeUse[] = [];

  denied(check: DeniedCheck): Promise<void> {
    this.denials.push(check);
    return Promise.resolve();
  }

  globalScopeUsed(input: GlobalScopeUse): Promise<void> {
    this.globalUses.push(input);
    return Promise.resolve();
  }
}

const PERMISSIONS: Record<string, string[]> = {
  franchise_admin: ['core.membership.manage'],
  registrar: ['sis.record.manage'],
};

function grant(
  roleCode: string,
  tenantId: string,
  options: { id?: string; permissions?: string[] } = {},
): CallerAccess['grants'][number] {
  return {
    id: options.id ?? GRANT,
    tenantId,
    scopeObjectId: null,
    kind: 'standard',
    status: 'approved',
    revokedAt: null,
    validFrom: new Date('2029-01-01T00:00:00Z'),
    validTo: null,
    role: {
      code: roleCode,
      inheritsDown: true,
      allowsGlobalScope: roleCode === 'registrar' && tenantId === HQ_TENANT_ID,
      permissions: options.permissions ?? PERMISSIONS[roleCode] ?? [],
    },
  };
}

function access(roleCode = 'franchise_admin', tenantId = OWN_TENANT): CallerAccess {
  const hq = tenantId === HQ_TENANT_ID;
  return {
    personId: PERSON,
    memberships: [{ tenantId, membershipId: GRANT, kind: 'staff', validTo: null }],
    grants: [grant(roleCode, tenantId)],
    tenantIds: hq ? [HQ_TENANT_ID] : [OWN_TENANT, CHILD_TENANT],
    validUntil: null,
  };
}

describe('policy guard (SEC-02, deny by default)', () => {
  let app: NestFastifyApplication;
  let tokens: TokenFactory;
  let checker: FakeChecker;
  let audit: RecordingAudit;
  let context: CallerAccess;
  let contextDown: boolean;

  beforeAll(async () => {
    tokens = await TokenFactory.create();
    const store = new InMemoryIdentityStore()
      .addPerson(
        { issuer: TEST_ISSUER, subject: '00000000-0000-4000-8000-00000000a001' },
        {
          accountId: '01900000-0000-7000-8000-0000000000e1',
          personId: PERSON,
          status: 'active',
          requiredAuthenticationLevel: 'password',
        },
      )
      .addService(
        { issuer: TEST_ISSUER, clientId: 'ivu-worker' },
        { servicePrincipalId: '01900000-0000-7000-8000-0000000000f1', status: 'active' },
      );
    checker = new FakeChecker();
    audit = new RecordingAudit();
    const moduleRef = await Test.createTestingModule({
      imports: [
        AuthModule.forRoot(parseConfig({ NODE_ENV: 'test' }), {
          identityStore: store,
          keySet: tokens.keySet,
          now: () => TEST_NOW,
        }),
        AuthzModule.forRoot({
          checker,
          contexts: {
            load: (principal: PersonPrincipal) =>
              contextDown
                ? Promise.reject(new Error('database down'))
                : Promise.resolve({ ...context, personId: principal.personId }),
          },
          audit,
          now: () => TEST_NOW,
        }),
        ProbeModule,
      ],
    }).compile();
    app = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter(), {
      logger: false,
    });
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });

  beforeEach(() => {
    checker.allowed.clear();
    checker.queries.length = 0;
    checker.down = false;
    audit.denials.length = 0;
    audit.globalUses.length = 0;
    context = access();
    contextDown = false;
  });

  afterAll(async () => {
    await app.close();
  });

  async function call(
    url: string,
    options: { method?: 'GET' | 'POST'; body?: object; token?: string; headers?: object } = {},
  ) {
    return app.inject({
      method: options.method ?? 'GET',
      url,
      headers: {
        authorization: `Bearer ${options.token ?? (await tokens.person())}`,
        ...options.headers,
      },
      ...(options.body !== undefined ? { payload: options.body } : {}),
    });
  }

  it('refuses a route without a permission rule and audits it (deny by default)', async () => {
    const response = await call('/probe/forgotten');

    expect(response.statusCode).toBe(403);
    expect(audit.denials).toMatchObject([{ reason: 'no_rule', permission: 'none' }]);
  });

  it('runs after the sign-in guard: no token is still 401, not a policy decision', async () => {
    const response = await app.inject({
      method: 'GET',
      url: `/probe/tenants/${OWN_TENANT}/members`,
    });

    expect(response.statusCode).toBe(401);
    expect(checker.queries).toHaveLength(0);
  });

  it('serves a public route without any check', async () => {
    expect((await app.inject({ method: 'GET', url: '/probe/public' })).statusCode).toBe(200);
  });

  it('allows a permitted action and asks OpenFGA only with server values (FGA-4)', async () => {
    checker.allowed.add(`core.membership.manage@${OWN_TENANT}`);

    const response = await call(`/probe/tenants/${OWN_TENANT}/members?current_time=2000-01-01`, {
      headers: { 'x-tenant-id': FOREIGN_TENANT },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      permission: 'core.membership.manage',
      tenants: [OWN_TENANT, CHILD_TENANT],
    });
    expect(checker.queries).toEqual([
      {
        personId: PERSON,
        permission: 'core.membership.manage',
        object: { type: 'tenant', id: OWN_TENANT },
        liveGrantIds: [GRANT],
        now: TEST_NOW,
      },
    ]);
  });

  it('answers 404 for a tenant outside the caller scope (horizontal escalation, TOP-1)', async () => {
    const response = await call(`/probe/tenants/${FOREIGN_TENANT}/members`);

    expect(response.statusCode).toBe(404);
    expect(audit.denials).toMatchObject([
      {
        reason: 'not_permitted',
        permission: 'core.membership.manage',
        object: { type: 'tenant', id: FOREIGN_TENANT },
        route: '/probe/tenants/:tenantId/members',
      },
    ]);
  });

  it('answers 403 for a tenant in scope without the permission (vertical escalation)', async () => {
    const response = await call(`/probe/tenants/${CHILD_TENANT}/members`);

    expect(response.statusCode).toBe(403);
    expect(audit.denials).toMatchObject([{ reason: 'not_permitted' }]);
  });

  it('takes the object from the declared body field and refuses a malformed id with 404', async () => {
    checker.allowed.add(`core.membership.manage@${OWN_TENANT}`);
    const ok = await call('/probe/tenants', { method: 'POST', body: { parentId: OWN_TENANT } });
    const bad = await call('/probe/tenants', { method: 'POST', body: { parentId: 'hq' } });

    expect(ok.statusCode).toBe(201);
    expect(bad.statusCode).toBe(404);
    expect(audit.denials).toMatchObject([{ reason: 'invalid_object' }]);
  });

  it('sends only grants whose current role holds the route permission (task 13 review S1)', async () => {
    checker.allowed.add(`core.membership.manage@${OWN_TENANT}`);
    // The role lost the permission in the catalog; the reloaded context says so.
    context = { ...access(), grants: [grant('franchise_admin', OWN_TENANT, { permissions: [] })] };

    const response = await call(`/probe/tenants/${OWN_TENANT}/members`);

    expect(response.statusCode).toBe(403);
    expect(checker.queries).toHaveLength(0);
  });

  it('fails closed with 503 when OpenFGA is down (FGA-6)', async () => {
    checker.down = true;

    expect((await call(`/probe/tenants/${OWN_TENANT}/members`)).statusCode).toBe(503);
  });

  it('fails closed with 503 when the caller context cannot be loaded', async () => {
    contextDown = true;

    expect((await call(`/probe/tenants/${OWN_TENANT}/members`)).statusCode).toBe(503);
  });

  it('lets every signed-in person pass a self rule, with their own context only', async () => {
    const response = await call('/probe/me');

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ personId: PERSON });
    expect(checker.queries).toHaveLength(0);
  });

  describe('the registration rule (Milestone 1 task 2)', () => {
    const newcomer = () =>
      tokens.person({ claims: { sub: '00000000-0000-4000-8000-00000000a0ff' } });

    it('passes a registrant on the registration route without loading any caller context', async () => {
      contextDown = true;

      const response = await call('/probe/register', { method: 'POST', token: await newcomer() });

      expect(response.statusCode).toBe(201);
      expect(response.json()).toEqual({ permission: 'core.self.register', hasAccess: false });
      expect(checker.queries).toHaveLength(0);
    });

    it('refuses a registration route that declares another rule (fail closed)', async () => {
      const response = await call('/probe/register-wrong-rule', {
        method: 'POST',
        token: await newcomer(),
      });

      expect(response.statusCode).toBe(403);
    });

    it('refuses the registration rule on a person route, even for a signed-in person', async () => {
      const response = await call('/probe/register-on-person-route', { method: 'POST' });

      expect(response.statusCode).toBe(403);
      expect(audit.denials).toMatchObject([
        { reason: 'wrong_principal', permission: 'core.self.register' },
      ]);
    });
  });

  describe('the first sign-in (Milestone 1 task 37b (f))', () => {
    const newcomer = () =>
      tokens.person({ claims: { sub: '00000000-0000-4000-8000-00000000a0fe' } });

    it('passes a registrant on a first-sign-in self route without any caller context', async () => {
      contextDown = true;

      const response = await call('/probe/first-sign-in', { token: await newcomer() });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ permission: 'core.self.read', hasAccess: false });
      expect(checker.queries).toHaveLength(0);
    });

    it('loads the caller context as usual for a person with an account', async () => {
      const response = await call('/probe/first-sign-in');

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ permission: 'core.self.read', hasAccess: true });
    });

    it('refuses the registration rule on a first-sign-in route (fail closed)', async () => {
      const response = await call('/probe/first-sign-in-registration-rule', {
        token: await newcomer(),
      });

      expect(response.statusCode).toBe(403);
    });

    it('still refuses an identity without an account on every other self route', async () => {
      const response = await call('/probe/me', { token: await newcomer() });

      expect(response.statusCode).toBe(401);
    });
  });

  it('refuses a service without the permission in its fixed list', async () => {
    const response = await call('/probe/service-only', {
      method: 'POST',
      token: await tokens.service(),
    });

    expect(response.statusCode).toBe(403);
    expect(audit.denials).toMatchObject([{ reason: 'service_not_permitted' }]);
  });

  it('never grants all-tenant scope on a route whose permission does not require it (D3)', async () => {
    context = access('registrar', HQ_TENANT_ID);
    checker.allowed.add(`sis.record.manage@${HQ_TENANT_ID}`);

    const response = await call(`/probe/global/${HQ_TENANT_ID}`);

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ global: false });
    expect(audit.globalUses).toHaveLength(0);
  });

  it('decides and audits all-tenant scope only for a requires_global_scope permission (D3)', async () => {
    const registry = PERMISSION_REGISTRY as unknown as Record<
      string,
      { requiresGlobalScope: boolean }
    >;
    const original = registry['sis.record.manage']!;
    registry['sis.record.manage'] = { ...original, requiresGlobalScope: true };
    try {
      checker.allowed.add(`sis.record.manage@${HQ_TENANT_ID}`);
      context = access('registrar', HQ_TENANT_ID);
      // The fixed HQ object: the HQ id is resolved on the server, and a
      // tenant id in the request changes nothing.
      const fixed = await call('/probe/global-hq?tenantId=01900000-0000-7000-8000-0000000000b9');
      expect(fixed.json()).toEqual({ global: true });
      expect(checker.queries.at(-1)?.object).toEqual({ type: 'tenant', id: HQ_TENANT_ID });
      expect(audit.globalUses).toMatchObject([{ permission: 'sis.record.manage', grantId: GRANT }]);

      // The HQ id taken from the request never counts, even for a
      // qualifying registrar: only HQ_TENANT_OBJECT routes (review R3-D3).
      const fromRequest = await call(`/probe/global/${HQ_TENANT_ID}`);
      expect(fromRequest.statusCode).toBe(403);

      // A registrar who may hold all-tenant scope but whose role lacks the
      // route permission, plus a franchise role that holds it only on a
      // franchise: never all-tenant scope (task 13 review B1).
      context = {
        ...access('registrar', HQ_TENANT_ID),
        grants: [
          grant('registrar', HQ_TENANT_ID, { permissions: ['credentials.credential.issue'] }),
          grant('franchise_admin', OWN_TENANT, {
            id: OTHER_GRANT,
            permissions: ['sis.record.manage'],
          }),
        ],
      };
      const refused = await call('/probe/global-hq');
      // Allowed by OpenFGA through the franchise grant, but no global scope.
      expect(refused.statusCode).toBe(403);
      expect(audit.globalUses).toHaveLength(1);
      expect(audit.denials.map((denial) => denial.reason)).toEqual([
        'no_global_scope',
        'no_global_scope',
      ]);
    } finally {
      registry['sis.record.manage'] = original;
    }
  });
});
