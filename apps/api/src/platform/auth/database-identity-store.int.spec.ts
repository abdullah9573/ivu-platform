import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { Controller, Get, Module } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { sql } from 'drizzle-orm';
import { loadCallerAccess } from '../authz/caller-access.js';
import { parseConfig } from '../config/config.js';
import type { DatabaseClients } from '../db/clients.js';
import {
  withTransactionContext,
  type TransactionContext,
} from '../db/context/transaction-context.js';
import { HQ_TENANT_ID } from '../db/hq-tenant.js';
import {
  bootstrapGrant,
  createNetworkTenant,
  FAKE_ISSUER,
  fakeEmail,
  joinTenant,
  registerFakePerson,
  seedOperator,
  seedTestCountry,
  selfContext,
  staffContext,
  type FakePerson,
} from '../db/testing/identity-fixtures.js';
import { createTestClients } from '../db/testing/test-database.js';
import { LocalKeyStore } from '../key-store/testing/local-key-store.js';
import { CurrentPrincipal, ServiceRoute } from './auth.decorators.js';
import { AuthModule } from './auth.module.js';
import { recordLogout } from './backchannel-logout.js';
import { DatabaseIdentityStore } from './database-identity-store.js';
import { IdentityJobStore } from './identity-jobs/identity-job-store.js';
import type { PersonPrincipal, Principal } from './principal.js';
import { TEST_ISSUER, TokenFactory } from './testing/token-factory.js';

// The sign-in guard with the database IdentityStore (03-data-model 4.2,
// 4.3; TEN-01, TEN-04; threat model API-1, IDN-4, TOP-2, TOP-5; Milestone 0
// task 12): account status, the session denylist and the token cut-off are
// read on every request; the needed sign-in level comes from the person's
// grants; and the tenant scope comes only from server-side memberships,
// never from a header.

const DB = 'scratch_identity';
let database: DatabaseClients;

@Controller('probe')
class ProbeController {
  @Get('person')
  person(@CurrentPrincipal() principal: Principal): Principal {
    return principal;
  }

  /** Echoes the scope the server builds; a real route would use it for RLS. */
  @Get('scope')
  async scope(@CurrentPrincipal() principal: PersonPrincipal): Promise<readonly string[]> {
    return (await loadCallerAccess(database.writer, principal.personId)).tenantIds;
  }

  @ServiceRoute()
  @Get('service')
  service(@CurrentPrincipal() principal: Principal): Principal {
    return principal;
  }
}

@Module({ controllers: [ProbeController] })
class ProbeModule {}

describe('sign-in guard with the database identity store (IDN-4, TEN-01, TEN-04)', () => {
  expect(FAKE_ISSUER).toBe(TEST_ISSUER);
  const keyStore = new LocalKeyStore({ nodeEnv: 'test' });
  let app: NestFastifyApplication;
  let tokens: TokenFactory;
  let hq: DatabaseClients;
  let franchiseA: string;
  let franchiseB: string;
  let operator: FakePerson;
  let runbookA: FakePerson;
  let runbookB: FakePerson;

  /** The HQ staff administrator's real context, from their grants (R3-5). */
  async function operatorContext(): Promise<TransactionContext> {
    const access = await loadCallerAccess(database.writer, operator.personId);
    return staffContext(operator.personId, access.tenantIds);
  }

  /** A person token with real times, for a fresh Keycloak session. */
  function tokenFor(subject: string, claims: Record<string, unknown> = {}): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    return tokens.person({
      claims: {
        sub: subject,
        sid: `fake-session-${randomUUID()}`,
        iat: now - 2,
        auth_time: now - 3,
        exp: now + 240,
        ...claims,
      },
    });
  }

  function call(url: string, token: string, headers: Record<string, string> = {}) {
    return app.inject({
      method: 'GET',
      url,
      headers: { authorization: `Bearer ${token}`, ...headers },
    });
  }

  async function member(
    tenantId: string,
  ): Promise<FakePerson & { subject: string; membershipId: string }> {
    const person = await registerFakePerson(database, keyStore, fakeEmail('member'));
    const membershipId = await joinTenant(
      database,
      await operatorContext(),
      database,
      keyStore,
      person,
      tenantId,
    );
    return { ...person, membershipId };
  }

  beforeAll(async () => {
    await seedTestCountry(DB);
    database = createTestClients('app_api', DB);
    hq = createTestClients('app_api_hq', DB);
    franchiseA = await createNetworkTenant(DB, 'franchise', HQ_TENANT_ID, 'Example Franchise A');
    franchiseB = await createNetworkTenant(DB, 'franchise', HQ_TENANT_ID, 'Example Franchise B');
    ({ operator, runbookA, runbookB } = await seedOperator(DB, database, keyStore));

    tokens = await TokenFactory.create();
    const moduleRef = await Test.createTestingModule({
      imports: [
        AuthModule.forRoot(parseConfig({ NODE_ENV: 'test' }), {
          identityStore: new DatabaseIdentityStore(database.writer),
          keySet: tokens.keySet,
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
    await Promise.all([database.close(), hq.close()]);
  });

  it('refuses a valid token of a subject with no account', async () => {
    const response = await call('/probe/person', await tokenFor(randomUUID()));

    expect(response.statusCode).toBe(401);
  });

  it('lets an active account through with its server-side person id', async () => {
    const person = await registerFakePerson(database, keyStore, fakeEmail('active'));

    const response = await call('/probe/person', await tokenFor(person.subject));

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ kind: 'person', personId: person.personId });
  });

  it('ignores a forged tenant header and query: the scope comes from memberships (API-1)', async () => {
    const staff = await member(franchiseA);

    const response = await call(
      `/probe/scope?tenant_id=${franchiseB}`,
      await tokenFor(staff.subject),
      {
        'x-tenant-id': franchiseB,
        'x-ivu-tenant': franchiseB,
      },
    );

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual([franchiseA]);
  });

  it('refuses a disabled account on its next request, even with a live token (TOP-5)', async () => {
    const staff = await member(franchiseA);
    const token = await tokenFor(staff.subject);
    expect((await call('/probe/person', token)).statusCode).toBe(200);

    // The operator asks for the offboarding; the worker runs the request as
    // the operator (task 14, R2-S3).
    const requestId = await withTransactionContext(
      database.writer,
      staffContext(
        operator.personId,
        (await loadCallerAccess(database.writer, operator.personId)).tenantIds,
      ),
      async (tx) =>
        (
          await tx.execute<{ id: string }>(
            sql`SELECT core.request_offboarding(${staff.personId}::uuid, 'contract_ended')::text AS id`,
          )
        ).rows[0]!.id,
    );
    const worker = createTestClients('app_worker', DB);
    try {
      await new IdentityJobStore(worker.writer).runOffboardingRequest(requestId, operator.personId);
    } finally {
      await worker.close();
    }

    const store = new DatabaseIdentityStore(database.writer);
    expect(
      await store.findPersonAccount({ issuer: TEST_ISSUER, subject: staff.subject }),
    ).toMatchObject({
      status: 'locked',
    });
    expect((await call('/probe/person', token)).statusCode).toBe(401);
  });

  it('refuses a session ended by a Keycloak back-channel logout, and only that session', async () => {
    const person = await registerFakePerson(database, keyStore, fakeEmail('logout'));
    const ended = `fake-session-${randomUUID()}`;
    const endedToken = await tokenFor(person.subject, { sid: ended });
    const otherToken = await tokenFor(person.subject);

    await recordLogout(database.writer, {
      issuer: TEST_ISSUER,
      subject: person.subject,
      sessionId: ended,
      issuedAt: new Date(),
    });

    expect((await call('/probe/person', endedToken)).statusCode).toBe(401);
    expect((await call('/probe/person', otherToken)).statusCode).toBe(200);
  });

  it('sees a logged-out session of an identity that has no account yet (registration, M1-2)', async () => {
    const store = new DatabaseIdentityStore(database.writer);
    const subject = randomUUID();
    const ended = `fake-session-${randomUUID()}`;
    const live = `fake-session-${randomUUID()}`;

    await recordLogout(database.writer, {
      issuer: TEST_ISSUER,
      subject,
      sessionId: ended,
      issuedAt: new Date(),
    });

    expect(await store.isSessionDenylisted({ issuer: TEST_ISSUER, sessionId: ended })).toBe(true);
    expect(await store.isSessionDenylisted({ issuer: TEST_ISSUER, sessionId: live })).toBe(false);
    // Fails closed without a session id.
    expect(await store.isSessionDenylisted({ issuer: TEST_ISSUER, sessionId: '' })).toBe(true);
    // The full check still refuses an identity without an account (fail closed).
    expect(
      await store.isSessionRevoked({
        issuer: TEST_ISSUER,
        subject,
        sessionId: live,
        issuedAt: new Date(),
      }),
    ).toBe(true);
  });

  it('refuses every session started before the account cut-off ("sign out everywhere")', async () => {
    const person = await registerFakePerson(database, keyStore, fakeEmail('cutoff'));
    const before = await tokenFor(person.subject);

    await withTransactionContext(database.writer, selfContext(person.personId), (tx) =>
      tx.execute(sql`SELECT core.revoke_account_tokens(${person.personId}::uuid)`),
    );
    const later = Math.floor(Date.now() / 1000) + 2;
    // A fresh sign-in after the cut-off.
    const fresh = await tokenFor(person.subject, { iat: later, auth_time: later });

    expect((await call('/probe/person', before)).statusCode).toBe(401);
    expect((await call('/probe/person', fresh)).statusCode).toBe(200);
  });

  it('refuses a token refreshed after the cut-off from a session started before it (task 3 review B1)', async () => {
    const person = await registerFakePerson(database, keyStore, fakeEmail('refresh'));
    const startedAt = Math.floor(Date.now() / 1000) - 60;

    await withTransactionContext(database.writer, selfContext(person.personId), (tx) =>
      tx.execute(sql`SELECT core.revoke_account_tokens(${person.personId}::uuid)`),
    );
    // Keycloak keeps `auth_time` on refresh: the issue time is new, the session is not.
    const refreshed = await tokenFor(person.subject, {
      iat: Math.floor(Date.now() / 1000) + 2,
      auth_time: startedAt,
    });

    expect((await call('/probe/person', refreshed)).statusCode).toBe(401);
  });

  it('after a Keycloak logout of all sessions, refuses older sessions and accepts a later sign-in (review N2)', async () => {
    const person = await registerFakePerson(database, keyStore, fakeEmail('logout-all'));
    const now = Math.floor(Date.now() / 1000);
    const old = await tokenFor(person.subject, { iat: now - 2, auth_time: now - 30 });

    await recordLogout(database.writer, {
      issuer: TEST_ISSUER,
      subject: person.subject,
      sessionId: undefined,
      issuedAt: new Date((now - 1) * 1000),
    });
    // The cut-off is one second after the logout token's issue time.
    const later = await tokenFor(person.subject, { iat: now + 1, auth_time: now + 1 });
    const sameSecond = await tokenFor(person.subject, { iat: now - 1, auth_time: now - 1 });

    expect((await call('/probe/person', old)).statusCode).toBe(401);
    expect((await call('/probe/person', sameSecond)).statusCode).toBe(401);
    expect((await call('/probe/person', later)).statusCode).toBe(200);
  });

  it('needs a second factor once the person holds a role that requires MFA', async () => {
    const staff = await member(franchiseA);
    expect((await call('/probe/person', await tokenFor(staff.subject))).statusCode).toBe(200);

    await bootstrapGrant(DB, {
      tenantId: franchiseA,
      membershipId: staff.membershipId,
      roleCode: 'counsellor',
      requestedBy: runbookA.personId,
      approvedBy: runbookB.personId,
    });

    expect((await call('/probe/person', await tokenFor(staff.subject))).statusCode).toBe(401);
    const mfa = await tokenFor(staff.subject, { acr: 'mfa', amr: ['pwd', 'otp'] });
    expect((await call('/probe/person', mfa)).statusCode).toBe(200);
  });

  it('needs a phishing-resistant factor for an HQ privileged role', async () => {
    const staff = await member(HQ_TENANT_ID);
    await bootstrapGrant(DB, {
      tenantId: HQ_TENANT_ID,
      membershipId: staff.membershipId,
      roleCode: 'registrar',
      requestedBy: runbookA.personId,
      approvedBy: runbookB.personId,
    });

    const otp = await tokenFor(staff.subject, { acr: 'mfa', amr: ['pwd', 'otp'] });
    const key = await tokenFor(staff.subject, { acr: 'mfa', amr: ['pwd', 'hwk'] });
    expect((await call('/probe/person', otp)).statusCode).toBe(401);
    expect((await call('/probe/person', key)).statusCode).toBe(200);
  });

  it('finds the registered worker service principal', async () => {
    const worker = await tokens.service({
      claims: {
        iat: Math.floor(Date.now() / 1000) - 2,
        exp: Math.floor(Date.now() / 1000) + 240,
      },
    });

    const response = await call('/probe/service', worker);

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      kind: 'service',
      servicePrincipalId: '019b2a00-0000-7000-8000-0000000000a1',
    });
  });
});
