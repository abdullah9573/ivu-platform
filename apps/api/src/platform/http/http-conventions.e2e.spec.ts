import 'reflect-metadata';
import {
  Body,
  Controller,
  Get,
  InternalServerErrorException,
  Module,
  Post,
  Query,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { createZodDto } from 'nestjs-zod';
import * as z from 'zod';
import { FirstSignInRoute, PublicRoute, RegistrationRoute } from '../auth/auth.decorators.js';
import { AuthModule } from '../auth/auth.module.js';
import type { PersonPrincipal } from '../auth/principal.js';
import { InMemoryIdentityStore } from '../auth/testing/in-memory-identity-store.js';
import { TEST_ISSUER, TEST_NOW, TokenFactory } from '../auth/testing/token-factory.js';
import { AuthzModule } from '../authz/authz.module.js';
import type { CallerAccess } from '../authz/caller-access.js';
import type { AuthzAuditSink, DeniedCheck } from '../authz/guard/authz-audit.js';
import { RequirePermission, SelfPermission } from '../authz/guard/permission-rules.js';
import type { AuthorizationChecker, PermissionQuery } from '../authz/openfga/openfga-clients.js';
import { MemoryCacheStore } from '../cache/testing/memory-cache-store.js';
import { parseConfig } from '../config/config.js';
import { ApiRoute, ResponseContractInterceptor } from './api-contract.js';
import { configureApiApp } from './api-app.js';
import { BodyLimit } from './body-limit.js';
import { createFastifyAdapter } from './fastify-adapter.js';
import { decodeIdCursor, encodeIdCursor } from './pagination.js';
import { PrincipalRateLimitModule, TenantRateLimitModule } from './rate-limit.js';
import { APP_INTERCEPTOR } from '@nestjs/core';

// The API conventions of Milestone 0 task 14 on a probe application with the
// real sign-in guard, policy guard, rate limits and HTTP settings (OpenFGA,
// the account store and the audit sink are faked; the end-to-end slice with
// the real ones is in src/tenant-slice.int.spec.ts):
// CORS (owner decision 2026-12-19, API-8), the error shape (API-5), strict
// schemas and body limits (API-4), keyset cursors and rate limits (API-7).

const PERSON = '01900000-0000-7000-8000-0000000000a1';
const OWN_TENANT = '01900000-0000-7000-8000-0000000000b1';
const OTHER_TENANT = '01900000-0000-7000-8000-0000000000b2';
const WEB = 'http://localhost:3100';
const PRINCIPAL_LIMIT = 10;
const TENANT_LIMIT = 10;

class ProbeBodyDto extends createZodDto(z.strictObject({ name: z.string().min(1).max(50) })) {}
class ProbeQueryDto extends createZodDto(
  z.strictObject({ tenantId: z.uuid(), limit: z.coerce.number().int().min(1).max(100) }),
) {}

@Controller('probe')
class ProbeController {
  @Post('items')
  @BodyLimit(1024)
  @RequirePermission('core.tenant.read', { type: 'tenant', from: 'query', name: 'tenantId' })
  @ApiRoute({ summary: 'probe', status: 201, response: z.strictObject({ name: z.string() }) })
  create(@Body() body: ProbeBodyDto, @Query() query: ProbeQueryDto): { name: string } {
    // The query is only validated here (strict schema, API-4).
    void query;
    return { name: body.name };
  }

  @Get('leaky')
  @SelfPermission('core.self.read')
  @ApiRoute({ summary: 'probe', status: 200, response: z.strictObject({ id: z.string() }) })
  leaky(): object {
    // A body with a field its contract does not list must never go out.
    return { id: 'x', secret: 'example-only' };
  }

  @Get('boom')
  @SelfPermission('core.self.read')
  @ApiRoute({ summary: 'probe', status: 200 })
  boom(): never {
    throw new Error('relation "core.secret_table" violates constraint example_key');
  }

  @Get('server-error')
  @SelfPermission('core.self.read')
  @ApiRoute({ summary: 'probe', status: 200 })
  serverError(): never {
    throw new InternalServerErrorException('internal detail that must not leak');
  }

  @RegistrationRoute()
  @SelfPermission('core.self.register')
  @Post('register')
  @ApiRoute({ summary: 'probe', status: 201 })
  register(): object {
    return {};
  }

  @FirstSignInRoute()
  @SelfPermission('core.self.read')
  @Get('first-sign-in')
  @ApiRoute({ summary: 'probe', status: 200 })
  firstSignIn(): object {
    return {};
  }

  @PublicRoute()
  @Post('form')
  @BodyLimit(1024, { formBody: true })
  @ApiRoute({ summary: 'probe', status: 201 })
  form(@Body() body: ProbeBodyDto): object {
    return { name: body.name };
  }
}

@Controller('health')
class ProbeHealthController {
  @PublicRoute()
  @Get()
  @ApiRoute({ summary: 'probe', status: 200 })
  health(): object {
    return { status: 'ok' };
  }
}

@Module({ controllers: [ProbeController, ProbeHealthController] })
class ProbeModule {}

class FakeChecker implements AuthorizationChecker {
  allowed = new Set<string>();

  check(query: PermissionQuery): Promise<boolean> {
    return Promise.resolve(this.allowed.has(`${query.permission}@${query.object.id}`));
  }

  listObjects(): Promise<never> {
    return Promise.reject(new Error('not used'));
  }
}

class RecordingAudit implements AuthzAuditSink {
  readonly denials: DeniedCheck[] = [];

  denied(check: DeniedCheck): Promise<void> {
    this.denials.push(check);
    return Promise.resolve();
  }

  globalScopeUsed(): Promise<void> {
    return Promise.resolve();
  }
}

const CONTEXT: CallerAccess = {
  personId: PERSON,
  memberships: [{ tenantId: OWN_TENANT, membershipId: OWN_TENANT, kind: 'staff', validTo: null }],
  grants: [
    {
      id: '01900000-0000-7000-8000-0000000000c1',
      tenantId: OWN_TENANT,
      scopeObjectId: null,
      kind: 'standard',
      status: 'approved',
      revokedAt: null,
      validFrom: new Date('2029-01-01T00:00:00Z'),
      validTo: null,
      role: {
        code: 'franchise_admin',
        inheritsDown: true,
        allowsGlobalScope: false,
        permissions: ['core.tenant.read'],
      },
    },
  ],
  tenantIds: [OWN_TENANT],
  validUntil: null,
};

describe('API conventions (task 14: API-2, API-4, API-5, API-7, API-8)', () => {
  let app: NestFastifyApplication;
  let tokens: TokenFactory;
  let token: string;
  let checker: FakeChecker;
  let audit: RecordingAudit;
  let counters: MemoryCacheStore;
  let clock: Date;

  beforeAll(async () => {
    tokens = await TokenFactory.create();
    token = await tokens.person();
    const store = new InMemoryIdentityStore().addPerson(
      { issuer: TEST_ISSUER, subject: '00000000-0000-4000-8000-00000000a001' },
      {
        accountId: '01900000-0000-7000-8000-0000000000e1',
        personId: PERSON,
        status: 'active',
        requiredAuthenticationLevel: 'password',
      },
    );
    checker = new FakeChecker();
    audit = new RecordingAudit();
    clock = new Date('2030-01-01T00:00:10Z');
    counters = new MemoryCacheStore(() => clock);
    const limits = {
      counters,
      principalPerMinute: PRINCIPAL_LIMIT,
      tenantPerMinute: TENANT_LIMIT,
      now: () => clock,
    };
    const moduleRef = await Test.createTestingModule({
      imports: [
        AuthModule.forRoot(parseConfig({ NODE_ENV: 'test' }), {
          identityStore: store,
          keySet: tokens.keySet,
          now: () => TEST_NOW,
        }),
        PrincipalRateLimitModule.forRoot(limits),
        AuthzModule.forRoot({
          checker,
          contexts: {
            load: (principal: PersonPrincipal) =>
              Promise.resolve({ ...CONTEXT, personId: principal.personId }),
          },
          audit,
          now: () => TEST_NOW,
        }),
        TenantRateLimitModule.forRoot(limits),
        ProbeModule,
      ],
      providers: [{ provide: APP_INTERCEPTOR, useClass: ResponseContractInterceptor }],
    }).compile();
    app = moduleRef.createNestApplication<NestFastifyApplication>(createFastifyAdapter(), {
      logger: false,
    });
    configureApiApp(app, { corsAllowedOrigins: [WEB] });
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });

  beforeEach(() => {
    checker.allowed = new Set([`core.tenant.read@${OWN_TENANT}`]);
    audit.denials.length = 0;
    // A fresh window for every test (the counters are keyed by window).
    clock = new Date(clock.getTime() + 60_000);
  });

  afterAll(async () => {
    await app.close();
  });

  const auth = () => ({ authorization: `Bearer ${token}` });
  const create = (body: unknown, headers: Record<string, string> = {}) =>
    app.inject({
      method: 'POST',
      url: `/v1/probe/items?tenantId=${OWN_TENANT}&limit=5`,
      headers: { ...auth(), 'content-type': 'application/json', ...headers },
      payload: typeof body === 'string' ? body : JSON.stringify(body),
    });

  describe('/v1 routing', () => {
    it('serves the API under /v1 and the health probe without it', async () => {
      expect((await create({ name: 'Example' })).statusCode).toBe(201);
      expect((await app.inject({ method: 'GET', url: '/health' })).statusCode).toBe(200);
      expect(
        (await app.inject({ method: 'GET', url: '/probe/leaky', headers: auth() })).statusCode,
      ).toBe(404);
    });
  });

  describe('CORS (owner decision 2026-12-19, API-8)', () => {
    it('answers an allowed origin exactly, with no credentials and Vary: Origin', async () => {
      const response = await create({ name: 'Example' }, { origin: WEB });

      expect(response.headers['access-control-allow-origin']).toBe(WEB);
      expect(response.headers['access-control-allow-credentials']).toBeUndefined();
      expect(response.headers['access-control-expose-headers']).toBe(
        'x-request-id, x-client-request-id, Idempotency-Replayed, Retry-After, WWW-Authenticate',
      );
      expect(String(response.headers.vary)).toMatch(/origin/i);
    });

    it('lets the browser read the sign-in challenge of a cross-origin 401 (task 37b (b), RFC 9470)', async () => {
      const response = await app.inject({
        method: 'GET',
        url: '/v1/probe/leaky',
        headers: { origin: WEB },
      });

      expect(response.statusCode).toBe(401);
      expect(response.headers['access-control-allow-origin']).toBe(WEB);
      expect(String(response.headers['access-control-expose-headers'])).toContain(
        'WWW-Authenticate',
      );
      expect(response.headers['www-authenticate']).toContain('Bearer realm="ivu"');
    });

    it.each([
      ['a disallowed origin', 'https://attacker.example.com'],
      ['the null origin', 'null'],
      ['a near miss', 'http://localhost:31000'],
      ['a trailing slash', `${WEB}/`],
    ])('gives %s no CORS headers at all, but still Vary: Origin', async (_label, origin) => {
      const response = await create({ name: 'Example' }, { origin });

      const cors = Object.keys(response.headers).filter((name) =>
        name.startsWith('access-control-'),
      );
      expect(cors).toEqual([]);
      expect(String(response.headers.vary)).toMatch(/origin/i);
    });

    it('sends Vary: Origin on responses without an Origin header, errors and unknown routes too', async () => {
      for (const response of [
        await app.inject({ method: 'GET', url: '/health' }),
        await app.inject({ method: 'GET', url: '/v1/probe/leaky' }),
        await app.inject({ method: 'GET', url: '/v1/nothing-here' }),
      ]) {
        expect(String(response.headers.vary)).toMatch(/origin/i);
      }
    });

    it('answers an allowed preflight with the fixed lists and max age 600', async () => {
      const response = await app.inject({
        method: 'OPTIONS',
        url: '/v1/probe/items',
        headers: {
          origin: WEB,
          'access-control-request-method': 'POST',
          'access-control-request-headers': 'authorization, content-type, idempotency-key',
        },
      });

      expect(response.statusCode).toBe(204);
      expect(response.headers['access-control-allow-origin']).toBe(WEB);
      expect(response.headers['access-control-allow-methods']).toBe(
        'GET, POST, PUT, PATCH, DELETE',
      );
      expect(response.headers['access-control-allow-headers']).toBe(
        'Authorization, Content-Type, Idempotency-Key, x-request-id',
      );
      expect(response.headers['access-control-max-age']).toBe('600');
      expect(response.headers['access-control-allow-credentials']).toBeUndefined();
    });

    it('refuses a preflight from a disallowed or null origin without CORS headers', async () => {
      for (const origin of ['https://attacker.example.com', 'null']) {
        const response = await app.inject({
          method: 'OPTIONS',
          url: '/v1/probe/items',
          headers: { origin, 'access-control-request-method': 'POST' },
        });
        expect(response.statusCode).toBe(404);
        expect(
          Object.keys(response.headers).filter((name) => name.startsWith('access-control-')),
        ).toEqual([]);
      }
    });
  });

  describe('error shape (RFC 9457, API-5)', () => {
    it('refuses an unknown key with 400 and names the field, not its value (API-4)', async () => {
      const response = await create({ name: 'Example', tenant_id: OTHER_TENANT });

      expect(response.statusCode).toBe(400);
      expect(response.headers['content-type']).toContain('application/problem+json');
      const body = response.json();
      expect(body).toEqual({
        type: 'about:blank',
        title: 'Bad Request',
        status: 400,
        code: 'validation_failed',
        correlationId: response.headers['x-request-id'],
        errors: [{ path: 'tenant_id', code: 'unrecognized_keys' }],
      });
      expect(response.body).not.toContain(OTHER_TENANT);
    });

    it('answers 401 in the same shape, keeping the WWW-Authenticate challenge', async () => {
      const response = await app.inject({ method: 'GET', url: '/v1/probe/leaky' });

      expect(response.statusCode).toBe(401);
      expect(response.headers['www-authenticate']).toContain('Bearer');
      expect(response.json()).toMatchObject({ status: 401, code: 'unauthorized' });
    });

    it('answers 404 for an object outside the caller scope, never 403 (API-2)', async () => {
      const response = await app.inject({
        method: 'POST',
        url: `/v1/probe/items?tenantId=${OTHER_TENANT}&limit=5`,
        headers: { ...auth(), 'content-type': 'application/json' },
        payload: JSON.stringify({ name: 'Example' }),
      });

      expect(response.statusCode).toBe(404);
      expect(response.json()).toMatchObject({ status: 404, code: 'not_found' });
    });

    it('answers 404 for an unknown route', async () => {
      const response = await app.inject({ method: 'GET', url: '/v1/nothing-here' });

      expect(response.statusCode).toBe(404);
      expect(response.json()).toMatchObject({ status: 404, code: 'not_found' });
    });

    it('answers 413 for a body over the route limit (API-4)', async () => {
      const response = await create({ name: 'x'.repeat(2048) });

      expect(response.statusCode).toBe(413);
      expect(response.json()).toMatchObject({ status: 413, code: 'payload_too_large' });
    });

    it('refuses a form body on a JSON route with 415, and accepts it where declared', async () => {
      const refused = await app.inject({
        method: 'POST',
        url: `/v1/probe/items?tenantId=${OWN_TENANT}&limit=5`,
        headers: { ...auth(), 'content-type': 'application/x-www-form-urlencoded' },
        payload: 'name=Example',
      });
      const accepted = await app.inject({
        method: 'POST',
        url: '/v1/probe/form',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        payload: 'name=Example',
      });
      const twice = await app.inject({
        method: 'POST',
        url: '/v1/probe/form',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        payload: 'name=Example&name=Other',
      });

      expect(refused.statusCode).toBe(415);
      expect(refused.json()).toMatchObject({ code: 'unsupported_media_type' });
      expect(accepted.statusCode).toBe(201);
      expect(twice.statusCode).toBe(400);
    });

    it('answers 400 for malformed JSON', async () => {
      const response = await create('{"name": ');

      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({ status: 400, code: 'bad_request' });
    });

    it('answers 500 with the correlation ID only: no message, SQL or constraint name', async () => {
      for (const url of ['/v1/probe/boom', '/v1/probe/server-error']) {
        const response = await app.inject({ method: 'GET', url, headers: auth() });

        expect(response.statusCode).toBe(500);
        expect(response.json()).toEqual({
          type: 'about:blank',
          title: 'Internal Server Error',
          status: 500,
          code: 'internal',
          correlationId: response.headers['x-request-id'],
        });
        expect(response.body).not.toMatch(/secret_table|example_key|internal detail/);
      }
    });

    it('refuses a response with a field its contract does not list (500, nothing leaks)', async () => {
      const response = await app.inject({ method: 'GET', url: '/v1/probe/leaky', headers: auth() });

      expect(response.statusCode).toBe(500);
      expect(response.body).not.toContain('example-only');
    });
  });

  describe('rate limits (API-7, AUD-7)', () => {
    it('throttles one principal with 429 and Retry-After before the policy guard audits', async () => {
      const denied = () =>
        app.inject({
          method: 'POST',
          url: `/v1/probe/items?tenantId=${OTHER_TENANT}&limit=5`,
          headers: { ...auth(), 'content-type': 'application/json' },
          payload: JSON.stringify({ name: 'Example' }),
        });
      const statuses: number[] = [];
      for (let index = 0; index < PRINCIPAL_LIMIT + 5; index += 1) {
        statuses.push((await denied()).statusCode);
      }
      const limited = await denied();

      expect(statuses.slice(0, PRINCIPAL_LIMIT).every((status) => status === 404)).toBe(true);
      expect(statuses.slice(PRINCIPAL_LIMIT).every((status) => status === 429)).toBe(true);
      expect(limited.json()).toMatchObject({ status: 429, code: 'rate_limited' });
      expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
      // Only the requests within the limit reached the policy guard's audit.
      expect(audit.denials).toHaveLength(PRINCIPAL_LIMIT);
    });

    it('starts again in the next window', async () => {
      for (let index = 0; index < PRINCIPAL_LIMIT; index += 1) await create({ name: 'Example' });
      expect((await create({ name: 'Example' })).statusCode).toBe(429);

      clock = new Date(clock.getTime() + 60_000);

      expect((await create({ name: 'Example' })).statusCode).toBe(201);
    });

    it('counts only authorized work against a tenant', async () => {
      // Denied requests naming the tenant never use its budget.
      checker.allowed.clear();
      for (let index = 0; index < 5; index += 1) await create({ name: 'Example' });
      clock = new Date(clock.getTime() + 60_000);
      checker.allowed.add(`core.tenant.read@${OWN_TENANT}`);

      expect((await create({ name: 'Example' })).statusCode).toBe(201);
    });

    it('throttles one registrant identity on the registration route (Milestone 1 task 2)', async () => {
      const newcomer = await tokens.person({
        claims: { sub: '00000000-0000-4000-8000-00000000a0ee' },
      });
      const other = await tokens.person({
        claims: { sub: '00000000-0000-4000-8000-00000000a0ef' },
      });
      const register = (bearer: string) =>
        app.inject({
          method: 'POST',
          url: '/v1/probe/register',
          headers: { authorization: `Bearer ${bearer}` },
        });
      const statuses: number[] = [];
      for (let index = 0; index < PRINCIPAL_LIMIT + 2; index += 1) {
        statuses.push((await register(newcomer)).statusCode);
      }

      expect(statuses.slice(0, PRINCIPAL_LIMIT).every((status) => status === 201)).toBe(true);
      expect(statuses.slice(PRINCIPAL_LIMIT).every((status) => status === 429)).toBe(true);
      // Another identity has its own budget.
      expect((await register(other)).statusCode).toBe(201);
    });

    it('throttles one registrant identity on the first sign-in too (task 37b (f))', async () => {
      const newcomer = await tokens.person({
        claims: { sub: '00000000-0000-4000-8000-00000000a0ed' },
      });
      const statuses: number[] = [];
      for (let index = 0; index < PRINCIPAL_LIMIT + 2; index += 1) {
        statuses.push(
          (
            await app.inject({
              method: 'GET',
              url: '/v1/probe/first-sign-in',
              headers: { authorization: `Bearer ${newcomer}` },
            })
          ).statusCode,
        );
      }

      expect(statuses.slice(0, PRINCIPAL_LIMIT).every((status) => status === 200)).toBe(true);
      expect(statuses.slice(PRINCIPAL_LIMIT).every((status) => status === 429)).toBe(true);
    });

    it('lets requests through when the counter store fails (capacity limit, not a wall)', async () => {
      const original = counters.increment.bind(counters);
      counters.increment = () => Promise.reject(new Error('cache down'));
      try {
        expect((await create({ name: 'Example' })).statusCode).toBe(201);
      } finally {
        counters.increment = original;
      }
    });
  });

  describe('keyset cursors (D19)', () => {
    it('round-trips an id and refuses anything else with 400', () => {
      const id = '019b2a00-0000-7000-8000-000000000001';
      expect(decodeIdCursor(encodeIdCursor(id))).toBe(id);
      for (const bad of ['', 'not-a-cursor', 'AAAA', `${encodeIdCursor(id)}A`]) {
        expect(() => decodeIdCursor(bad)).toThrow();
      }
    });
  });
});
