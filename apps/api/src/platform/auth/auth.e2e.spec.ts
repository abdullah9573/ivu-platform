import 'reflect-metadata';
import { Controller, Get, Module, Post } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { parseConfig } from '../config/config.js';
import {
  CurrentPrincipal,
  CurrentRegistrant,
  FirstSignInRoute,
  PublicRoute,
  RegistrationRoute,
  RequireStepUp,
  ServiceRoute,
} from './auth.decorators.js';
import { AuthModule } from './auth.module.js';
import type { Principal, Registrant } from './principal.js';
import { InMemoryIdentityStore } from './testing/in-memory-identity-store.js';
import { TEST_ISSUER, TEST_NOW, TEST_NOW_SECONDS, TokenFactory } from './testing/token-factory.js';

@Controller('probe')
class ProbeController {
  @Get('person')
  person(@CurrentPrincipal() principal: Principal): Principal {
    return principal;
  }

  @ServiceRoute()
  @Get('service')
  service(@CurrentPrincipal() principal: Principal): Principal {
    return principal;
  }

  @PublicRoute()
  @Get('public')
  open(): { ok: true } {
    return { ok: true };
  }

  @RegistrationRoute()
  @Post('register')
  register(
    @CurrentRegistrant() registrant: Registrant,
    @CurrentPrincipal() principal: Principal | undefined,
  ): { registrant: Registrant; hasPrincipal: boolean } {
    return { registrant, hasPrincipal: principal !== undefined };
  }

  // Milestone 1 task 37b (f): GET /v1/me's first sign-in.
  @FirstSignInRoute()
  @Get('first-sign-in')
  firstSignIn(
    @CurrentRegistrant() registrant: Registrant | undefined,
    @CurrentPrincipal() principal: Principal | undefined,
  ): { registrant: Registrant | null; principal: Principal | null } {
    return { registrant: registrant ?? null, principal: principal ?? null };
  }

  // Misconfigured on purpose: a first sign-in has no person to step up.
  @FirstSignInRoute()
  @RequireStepUp()
  @Get('first-sign-in-step-up')
  firstSignInStepUp(): { ok: true } {
    return { ok: true };
  }

  @RequireStepUp()
  @Post('approval')
  approve(): { approved: true } {
    return { approved: true };
  }

  // Milestone 1 task 4: a security key or passkey whatever the person's level.
  @RequireStepUp({ phishingResistant: true })
  @Post('key-approval')
  approveWithKey(): { approved: true } {
    return { approved: true };
  }

  // Misconfigured on purpose: step-up only makes sense for a person.
  @PublicRoute()
  @RequireStepUp()
  @Post('public-approval')
  publicApproval(): { approved: true } {
    return { approved: true };
  }

  @ServiceRoute()
  @RequireStepUp()
  @Post('service-approval')
  serviceApproval(): { approved: true } {
    return { approved: true };
  }
}

@Module({ controllers: [ProbeController] })
class ProbeModule {}

// Fake identities (fake UUIDs, example values only).
const APPLICANT = { issuer: TEST_ISSUER, subject: '00000000-0000-4000-8000-00000000a001' };
const STAFF = { issuer: TEST_ISSUER, subject: '00000000-0000-4000-8000-00000000a002' };
const HQ_STAFF = { issuer: TEST_ISSUER, subject: '00000000-0000-4000-8000-00000000a003' };
const LOCKED = { issuer: TEST_ISSUER, subject: '00000000-0000-4000-8000-00000000a004' };
const UNKNOWN = { issuer: TEST_ISSUER, subject: '00000000-0000-4000-8000-00000000a999' };

const MFA_OTP = { acr: 'mfa', amr: ['pwd', 'otp'] };
const MFA_KEY = { acr: 'mfa', amr: ['pwd', 'hwk'] };

describe('sign-in guard (SEC-01; threat model IDN-2, IDN-4, IDN-9, IDN-10)', () => {
  let app: NestFastifyApplication;
  let tokens: TokenFactory;
  let store: InMemoryIdentityStore;

  beforeAll(async () => {
    tokens = await TokenFactory.create();
    store = new InMemoryIdentityStore()
      .addPerson(APPLICANT, {
        accountId: 'account-applicant',
        personId: 'person-applicant',
        status: 'active',
        requiredAuthenticationLevel: 'password',
      })
      .addPerson(STAFF, {
        accountId: 'account-staff',
        personId: 'person-staff',
        status: 'active',
        requiredAuthenticationLevel: 'mfa',
      })
      .addPerson(HQ_STAFF, {
        accountId: 'account-hq',
        personId: 'person-hq',
        status: 'active',
        requiredAuthenticationLevel: 'phishing_resistant',
      })
      .addPerson(LOCKED, {
        accountId: 'account-locked',
        personId: 'person-locked',
        status: 'locked',
        requiredAuthenticationLevel: 'password',
      })
      .addService(
        { issuer: TEST_ISSUER, clientId: 'ivu-worker' },
        { servicePrincipalId: 'service-worker', status: 'active' },
      )
      // Look-alikes, so only the person/service separation can refuse the
      // cross-route calls below: a person account under the service's
      // subject, and a service principal under a person client ID.
      .addPerson(
        { issuer: TEST_ISSUER, subject: '00000000-0000-4000-8000-00000000b001' },
        {
          accountId: 'account-lookalike',
          personId: 'person-lookalike',
          status: 'active',
          requiredAuthenticationLevel: 'password',
        },
      )
      .addService(
        { issuer: TEST_ISSUER, clientId: 'ivu-applicant' },
        { servicePrincipalId: 'service-lookalike', status: 'active' },
      )
      .revokeSession(TEST_ISSUER, 'fake-session-revoked')
      .revokeTokensIssuedBefore(STAFF, new Date((TEST_NOW_SECONDS - 120) * 1000));

    const config = parseConfig({
      NODE_ENV: 'test',
      AUTH_SERVICE_CLIENT_IDS: 'ivu-worker,ivu-unregistered-worker',
    });
    const moduleRef = await Test.createTestingModule({
      imports: [
        AuthModule.forRoot(config, {
          identityStore: store,
          keySet: tokens.keySet,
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

  afterAll(async () => {
    await app.close();
  });

  function call(url: string, token?: string, method: 'GET' | 'POST' = 'GET') {
    return app.inject({
      method,
      url,
      headers: token === undefined ? {} : { authorization: `Bearer ${token}` },
    });
  }

  describe('valid tokens', () => {
    it('lets a person token through on a person route and exposes identity only', async () => {
      const response = await call('/probe/person', await tokens.person());

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({
        kind: 'person',
        accountId: 'account-applicant',
        personId: 'person-applicant',
        issuer: TEST_ISSUER,
        subject: APPLICANT.subject,
        sessionId: 'fake-session-1',
        clientId: 'ivu-applicant',
        authenticationLevel: 'password',
        authenticatedAt: new Date((TEST_NOW_SECONDS - 61) * 1000).toISOString(),
      });
    });

    it('lets a service token through on a service route', async () => {
      const response = await call('/probe/service', await tokens.service());

      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({
        kind: 'service',
        servicePrincipalId: 'service-worker',
      });
    });

    it('serves a public route without a token', async () => {
      expect((await call('/probe/public')).statusCode).toBe(200);
    });
  });

  describe('the registration route (Milestone 1 task 2, IDN-3)', () => {
    it('lets an applicant token without an account through, as a registrant only', async () => {
      const token = await tokens.person({
        claims: { sub: UNKNOWN.subject, email: 'new.applicant@example.com', email_verified: true },
      });

      const response = await call('/probe/register', token, 'POST');

      expect(response.statusCode).toBe(201);
      expect(response.json()).toEqual({
        hasPrincipal: false,
        registrant: {
          issuer: TEST_ISSUER,
          subject: UNKNOWN.subject,
          sessionId: 'fake-session-1',
          clientId: 'ivu-applicant',
          email: 'new.applicant@example.com',
          emailVerified: true,
        },
      });
    });

    it('names the existing person of an identity that already registered', async () => {
      const response = await call('/probe/register', await tokens.person(), 'POST');

      expect(response.statusCode).toBe(201);
      expect(response.json()).toMatchObject({
        registrant: { existingPersonId: 'person-applicant' },
      });
    });

    it('still refuses that identity on every other person route (no account, no access)', async () => {
      const token = await tokens.person({ claims: { sub: UNKNOWN.subject } });

      expect((await call('/probe/person', token)).statusCode).toBe(401);
    });

    it('refuses a staff-portal token with 403 and no sign-in challenge', async () => {
      const token = await tokens.person({
        claims: {
          sub: UNKNOWN.subject,
          azp: 'ivu-staff',
          email: 'new.staff@example.com',
          email_verified: true,
        },
      });

      const response = await call('/probe/register', token, 'POST');

      expect(response.statusCode).toBe(403);
      expect(response.headers['www-authenticate']).toBeUndefined();
    });

    it('refuses a service token, a missing token, a locked account and a revoked session', async () => {
      const locked = await tokens.person({ claims: { sub: LOCKED.subject } });
      const revoked = await tokens.person({
        claims: { sub: UNKNOWN.subject, sid: 'fake-session-revoked' },
      });

      expect((await call('/probe/register', await tokens.service(), 'POST')).statusCode).toBe(401);
      expect((await call('/probe/register', undefined, 'POST')).statusCode).toBe(401);
      expect((await call('/probe/register', locked, 'POST')).statusCode).toBe(401);
      expect((await call('/probe/register', revoked, 'POST')).statusCode).toBe(401);
    });

    it('refuses an existing account whose session started before its token cut-off, like every person route (task 3 B1)', async () => {
      // Refreshed after the cut-off (recent iat) from a sign-in before it (old auth_time).
      const beforeCutOff = await tokens.person({
        claims: {
          sub: STAFF.subject,
          iat: TEST_NOW_SECONDS - 5,
          auth_time: TEST_NOW_SECONDS - 200,
          ...MFA_OTP,
        },
      });
      const afterCutOff = await tokens.person({
        claims: {
          sub: STAFF.subject,
          iat: TEST_NOW_SECONDS - 5,
          auth_time: TEST_NOW_SECONDS - 10,
          ...MFA_OTP,
        },
      });

      const registration = await call('/probe/register', beforeCutOff, 'POST');
      const personRoute = await call('/probe/person', beforeCutOff);

      expect(registration.statusCode).toBe(401);
      expect(registration.statusCode).toBe(personRoute.statusCode);
      expect(registration.headers['www-authenticate']).toBe(
        personRoute.headers['www-authenticate'],
      );
      // A sign-in after the cut-off passes, so only the cut-off refused it.
      expect((await call('/probe/register', afterCutOff, 'POST')).statusCode).toBe(201);
    });

    it('refuses an existing HQ privileged account that signed in with a password only', async () => {
      const token = await tokens.person({ claims: { sub: HQ_STAFF.subject } });

      expect((await call('/probe/register', token, 'POST')).statusCode).toBe(401);
    });

    it.each([
      ['an email that is not a string', { email: 42 }],
      ['an email_verified that is not a boolean', { email_verified: 'true' }],
    ])('refuses a token with %s (malformed claims)', async (_label, claims) => {
      const token = await tokens.person({ claims: { sub: UNKNOWN.subject, ...claims } });

      expect((await call('/probe/register', token, 'POST')).statusCode).toBe(401);
    });
  });

  describe('invalid tokens get 401 (done-when, task 11)', () => {
    it('refuses a request without a token, with a Bearer challenge', async () => {
      const response = await call('/probe/person');

      expect(response.statusCode).toBe(401);
      expect(response.headers['www-authenticate']).toBe('Bearer realm="ivu"');
    });

    it.each([
      ['a non-Bearer scheme', 'Basic dXNlcjpwYXNz'],
      ['a Bearer header without a token', 'Bearer '],
      ['a token with spaces', 'Bearer a b'],
    ])('refuses %s', async (_label, header) => {
      const response = await app.inject({
        method: 'GET',
        url: '/probe/person',
        headers: { authorization: header },
      });

      expect(response.statusCode).toBe(401);
    });

    it('ignores a token in the query string', async () => {
      const token = await tokens.person();

      expect((await call(`/probe/person?access_token=${token}`)).statusCode).toBe(401);
    });

    it('refuses an invalid token', async () => {
      const response = await call('/probe/person', 'not.a.token');

      expect(response.statusCode).toBe(401);
      expect(response.headers['www-authenticate']).toContain('error="invalid_token"');
    });

    it('refuses an expired token', async () => {
      const token = await tokens.person({ claims: { exp: TEST_NOW_SECONDS - 60 } });

      expect((await call('/probe/person', token)).statusCode).toBe(401);
    });

    it('refuses a token whose session was revoked', async () => {
      const token = await tokens.person({ claims: { sid: 'fake-session-revoked' } });

      expect((await call('/probe/person', token)).statusCode).toBe(401);
    });

    it('refuses a token issued before the account revoked all its sessions', async () => {
      const token = await tokens.person({
        claims: {
          sub: STAFF.subject,
          iat: TEST_NOW_SECONDS - 200,
          auth_time: TEST_NOW_SECONDS - 200,
          ...MFA_OTP,
        },
      });

      expect((await call('/probe/person', token)).statusCode).toBe(401);
    });

    it('refuses a token refreshed after the cut-off from a session started before it (task 3 review B1)', async () => {
      const token = await tokens.person({
        claims: {
          sub: STAFF.subject,
          iat: TEST_NOW_SECONDS - 5,
          auth_time: TEST_NOW_SECONDS - 200,
          ...MFA_OTP,
        },
      });

      expect((await call('/probe/person', token)).statusCode).toBe(401);
    });

    it('refuses a token from a wrong issuer', async () => {
      const token = await tokens.person({
        claims: { iss: 'http://localhost:8180/realms/other' },
      });

      expect((await call('/probe/person', token)).statusCode).toBe(401);
    });

    it('refuses a token for a wrong audience', async () => {
      const token = await tokens.person({ claims: { aud: 'account' } });

      expect((await call('/probe/person', token)).statusCode).toBe(401);
    });

    it('refuses an ID token used as an access token (typ)', async () => {
      const token = await tokens.idToken({ claims: { aud: 'ivu-api' } });

      expect((await call('/probe/person', token)).statusCode).toBe(401);
    });

    it('refuses a token for an account that does not exist', async () => {
      const token = await tokens.person({ claims: { sub: UNKNOWN.subject } });

      expect((await call('/probe/person', token)).statusCode).toBe(401);
    });

    it('refuses a disabled account on its next request, even with a live token (OPS-05)', async () => {
      const token = await tokens.person({ claims: { sub: LOCKED.subject } });

      expect((await call('/probe/person', token)).statusCode).toBe(401);
    });

    it('refuses a service token from a client without an active service principal', async () => {
      const token = await tokens.service({ claims: { azp: 'ivu-unregistered-worker' } });

      expect((await call('/probe/service', token)).statusCode).toBe(401);
    });
  });

  describe('person and service tokens stay on their own routes (IDN-9)', () => {
    it('refuses a service token on a person route', async () => {
      const response = await call('/probe/person', await tokens.service());

      expect(response.statusCode).toBe(401);
    });

    it('refuses a person token on a service route', async () => {
      const response = await call('/probe/service', await tokens.person());

      expect(response.statusCode).toBe(401);
    });
  });

  describe('MFA for privileged roles (IDN-1)', () => {
    it('refuses a person with a privileged role who signed in without MFA', async () => {
      const token = await tokens.person({ claims: { sub: STAFF.subject, azp: 'ivu-staff' } });

      const response = await call('/probe/person', token);

      expect(response.statusCode).toBe(401);
      expect(response.headers['www-authenticate']).toContain(
        'error="insufficient_user_authentication"',
      );
      expect(response.headers['www-authenticate']).toContain('acr_values="mfa"');
    });

    it('refuses acr mfa when no second factor is listed in amr', async () => {
      const token = await tokens.person({
        claims: { sub: STAFF.subject, acr: 'mfa', amr: ['pwd'] },
      });

      expect((await call('/probe/person', token)).statusCode).toBe(401);
    });

    it('lets a privileged person through after MFA', async () => {
      const token = await tokens.person({ claims: { sub: STAFF.subject, ...MFA_OTP } });

      const response = await call('/probe/person', token);

      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ authenticationLevel: 'mfa' });
    });

    it('refuses a one-time code for an HQ privileged role (security key required)', async () => {
      const token = await tokens.person({ claims: { sub: HQ_STAFF.subject, ...MFA_OTP } });

      expect((await call('/probe/person', token)).statusCode).toBe(401);
    });

    it('lets an HQ privileged person through with a security key or passkey', async () => {
      const token = await tokens.person({ claims: { sub: HQ_STAFF.subject, ...MFA_KEY } });

      const response = await call('/probe/person', token);

      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ authenticationLevel: 'phishing_resistant' });
    });
  });

  describe('MFA on every request for MFA-role holders (threat model TOP-4, IDN-1)', () => {
    it('refuses the forced-factor token of a non-MFA client (acr pwd, amr otp) on a plain person route', async () => {
      const token = await tokens.person({
        claims: { sub: STAFF.subject, acr: 'pwd', amr: ['otp'] },
      });

      expect((await call('/probe/person', token)).statusCode).toBe(401);
    });

    it('refuses a password-only session that predates the MFA role, on a plain person route', async () => {
      const token = await tokens.person({
        claims: { sub: STAFF.subject, acr: 'pwd', amr: ['pwd'], auth_time: TEST_NOW_SECONDS - 30 },
      });

      const response = await call('/probe/person', token);

      expect(response.statusCode).toBe(401);
      expect(response.headers['www-authenticate']).toContain(
        'error="insufficient_user_authentication"',
      );
    });

    it('refuses an MFA token without a security key for an HQ privileged role on a plain person route', async () => {
      const token = await tokens.person({
        claims: { sub: HQ_STAFF.subject, acr: 'mfa', amr: ['pwd', 'otp'] },
      });

      expect((await call('/probe/person', token)).statusCode).toBe(401);
    });
  });

  describe('step-up only on person routes', () => {
    it('refuses a public route marked for step-up, even without a token', async () => {
      expect((await call('/probe/public-approval', undefined, 'POST')).statusCode).toBe(401);
    });

    it('refuses a service route marked for step-up, even with a valid service token', async () => {
      const response = await call('/probe/service-approval', await tokens.service(), 'POST');

      expect(response.statusCode).toBe(401);
    });
  });

  describe('step-up for privileged approvals (IDN-10)', () => {
    it('refuses an approval when the MFA sign-in is older than the step-up max age', async () => {
      const token = await tokens.person({
        // HQ_STAFF has no token cut-off, so only the step-up age refuses it.
        claims: { sub: HQ_STAFF.subject, ...MFA_KEY, auth_time: TEST_NOW_SECONDS - 3600 },
      });

      const response = await call('/probe/approval', token, 'POST');

      expect(response.statusCode).toBe(401);
      expect(response.headers['www-authenticate']).toContain('max_age=300');
      expect(response.headers['www-authenticate']).toContain('acr_values="mfa"');
    });

    it('refuses a person token without auth_time on any route (task 3 review R2-S1)', async () => {
      const token = await tokens.person({
        claims: { sub: STAFF.subject, ...MFA_OTP },
        omit: ['auth_time'],
      });

      const response = await call('/probe/person', token);

      expect(response.statusCode).toBe(401);
      expect(response.headers['www-authenticate']).toContain('invalid_token');
    });

    it('refuses an approval when the token has no auth_time', async () => {
      const token = await tokens.person({
        claims: { sub: STAFF.subject, ...MFA_OTP },
        omit: ['auth_time'],
      });

      expect((await call('/probe/approval', token, 'POST')).statusCode).toBe(401);
    });

    it('refuses an approval after a fresh password-only sign-in', async () => {
      const token = await tokens.person({ claims: { auth_time: TEST_NOW_SECONDS - 10 } });

      expect((await call('/probe/approval', token, 'POST')).statusCode).toBe(401);
    });

    it('refuses an HQ approval after a fresh one-time code (security key required)', async () => {
      const token = await tokens.person({
        claims: { sub: HQ_STAFF.subject, ...MFA_OTP, auth_time: TEST_NOW_SECONDS - 10 },
      });

      expect((await call('/probe/approval', token, 'POST')).statusCode).toBe(401);
    });

    it('allows an approval right after a fresh MFA sign-in', async () => {
      const token = await tokens.person({
        claims: { sub: STAFF.subject, ...MFA_OTP, auth_time: TEST_NOW_SECONDS - 10 },
      });

      const response = await call('/probe/approval', token, 'POST');

      expect(response.statusCode).toBe(201);
      expect(response.json()).toEqual({ approved: true });
    });
  });

  describe('phishing-resistant step-up (Milestone 1 task 4)', () => {
    it('refuses a fresh one-time code even when the person needs only MFA', async () => {
      const token = await tokens.person({
        claims: { sub: STAFF.subject, ...MFA_OTP, auth_time: TEST_NOW_SECONDS - 10 },
      });

      const response = await call('/probe/key-approval', token, 'POST');

      expect(response.statusCode).toBe(401);
      expect(response.headers['www-authenticate']).toContain('max_age=300');
    });

    it('refuses a security-key sign-in older than the step-up max age', async () => {
      const token = await tokens.person({
        claims: { sub: HQ_STAFF.subject, ...MFA_KEY, auth_time: TEST_NOW_SECONDS - 3600 },
      });

      expect((await call('/probe/key-approval', token, 'POST')).statusCode).toBe(401);
    });

    it('allows a fresh security-key sign-in', async () => {
      const token = await tokens.person({
        claims: { sub: STAFF.subject, ...MFA_KEY, auth_time: TEST_NOW_SECONDS - 10 },
      });

      expect((await call('/probe/key-approval', token, 'POST')).statusCode).toBe(201);
    });
  });

  describe('the first-sign-in route (Milestone 1 task 37b (f), Decisions 49)', () => {
    it('lets an applicant identity without an account through as a registrant with its name claims', async () => {
      const token = await tokens.person({
        claims: {
          sub: UNKNOWN.subject,
          email: 'first.applicant@example.com',
          email_verified: true,
          given_name: 'Example',
          family_name: 'Applicant',
        },
      });

      const response = await call('/probe/first-sign-in', token);

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({
        principal: null,
        registrant: {
          issuer: TEST_ISSUER,
          subject: UNKNOWN.subject,
          sessionId: 'fake-session-1',
          clientId: 'ivu-applicant',
          email: 'first.applicant@example.com',
          emailVerified: true,
          givenName: 'Example',
          familyName: 'Applicant',
        },
      });
    });

    it('treats an identity that has an account as a plain person', async () => {
      const response = await call('/probe/first-sign-in', await tokens.person());

      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({
        registrant: null,
        principal: { kind: 'person', personId: 'person-applicant' },
      });
    });

    it('refuses a staff-client identity without an account (401), never a registrant', async () => {
      const token = await tokens.person({
        claims: { sub: UNKNOWN.subject, azp: 'ivu-staff', ...MFA_OTP },
      });

      expect((await call('/probe/first-sign-in', token)).statusCode).toBe(401);
    });

    it('refuses a locked account, a revoked session and a service token', async () => {
      const locked = await tokens.person({ claims: { sub: LOCKED.subject } });
      const revoked = await tokens.person({
        claims: { sub: UNKNOWN.subject, sid: 'fake-session-revoked' },
      });

      expect((await call('/probe/first-sign-in', locked)).statusCode).toBe(401);
      expect((await call('/probe/first-sign-in', revoked)).statusCode).toBe(401);
      expect((await call('/probe/first-sign-in', await tokens.service())).statusCode).toBe(401);
    });

    it('drops a name claim that is too long instead of refusing the sign-in', async () => {
      const token = await tokens.person({
        claims: { sub: UNKNOWN.subject, given_name: 'x'.repeat(256), family_name: 'Applicant' },
      });

      const response = await call('/probe/first-sign-in', token);

      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ registrant: { familyName: 'Applicant' } });
      expect(response.json<{ registrant: object }>().registrant).not.toHaveProperty('givenName');
    });

    it('refuses a first-sign-in route that also asks for step-up (misconfigured, fail closed)', async () => {
      expect((await call('/probe/first-sign-in-step-up', await tokens.person())).statusCode).toBe(
        401,
      );
    });
  });

  it('refuses every request when the key set cannot be fetched (503, not 200)', async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [
        AuthModule.forRoot(parseConfig({ NODE_ENV: 'test' }), {
          identityStore: store,
          keySet: () => Promise.reject(new Error('connect ECONNREFUSED')),
          now: () => TEST_NOW,
        }),
        ProbeModule,
      ],
    }).compile();
    const offline = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter(), {
      logger: false,
    });
    await offline.init();
    await offline.getHttpAdapter().getInstance().ready();
    try {
      const response = await offline.inject({
        method: 'GET',
        url: '/probe/person',
        headers: { authorization: `Bearer ${await tokens.person()}` },
      });

      expect(response.statusCode).toBe(503);
    } finally {
      await offline.close();
    }
  });
});
