import 'reflect-metadata';
import { createServer, type Server } from 'node:http';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { Writable } from 'node:stream';
import { Test } from '@nestjs/testing';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { Logger as PinoNestLogger } from 'nestjs-pino';
import { AppModule } from './app.module.js';
import {
  inviteMember,
  issueInvitationToken,
  readInvitationEmailFacts,
} from './modules/identity/index.js';
import { TEST_ISSUER, TokenFactory } from './platform/auth/testing/token-factory.js';
import {
  createTestClients,
  databaseInfo,
  retryAppConnectionOpening,
  TEST_CONNECTION_TIMEOUT_MS,
} from './platform/db/testing/test-database.js';
import {
  createNetworkTenant,
  fakeEmail,
  seedOperator,
  staffContext,
  type SeededOperator,
} from './platform/db/testing/identity-fixtures.js';
import { valkeyApiInfo } from './platform/jobs/testing/valkey-container.js';
import { LocalKeyStore } from './platform/key-store/testing/local-key-store.js';
import {
  createTestStore,
  startOpenFga,
  type StartedOpenFga,
} from './platform/authz/testing/openfga-container.js';
import {
  HQ_TENANT_ID,
  configureApiApp,
  createFastifyAdapter,
  loadCallerAccess,
  normalizeEmail,
  parseConfig,
  recordLogout,
  storedCiphertext,
  withTransactionContext,
  type DatabaseClients,
} from './platform/index.js';
import { sql } from 'drizzle-orm';

// Milestone 1 task 2 "Done when", end to end on the real application
// (AppModule with configureApiApp, as main.ts builds it) against real
// PostgreSQL, OpenFGA and Valkey; only Keycloak is replaced by a local key
// set (threat model IDN-3, IDN-9, IDN-12, TOP-3, TOP-8; owner decision
// 2026-12-19, Q-11):
//
// - POST /v1/registrations: a body email is refused and never used; an
//   unverified email is refused; a second call returns the same person; a
//   staff-client token is refused (closed registration: registration.controller.spec.ts);
// - POST /v1/invitations/accept: a wrong-person token answers exactly like an
//   invalid one and writes `core.invitation.refused`; the token never
//   appears in logs or URLs; a retry with the same key replays the result;
// - GET /v1/me: the caller's own name only;
// - cross-tenant probes: a new person and a new member see nothing outside
//   their own scope (404).

const DB = 'scratch_self_service';

/** The `applicant` role's codes in the role catalog (apps/api/refdata/role-catalog.json). */
// The applicant role's catalog codes, sorted; safeguarding.report.create
// since Milestone 1 task 45 (owner decision 2026-12-24: applicants report).
const APPLICANT_SELF_PERMISSIONS = [
  'admissions.application.write_own',
  'safeguarding.report.create',
  'services.ticket.create',
];
const WEB = 'http://localhost:3100';

describe('self-registration and invitation acceptance (Milestone 1 task 2)', () => {
  const keyStore = new LocalKeyStore({ nodeEnv: 'test' });
  const logChunks: string[] = [];
  let fga: StartedOpenFga;
  let jwksServer: Server;
  let tokens: TokenFactory;
  let app: NestFastifyApplication;
  let api: DatabaseClients;
  let workerDb: DatabaseClients;
  let seeded: SeededOperator;
  let franchiseA: string;
  let franchiseB: string;

  /**
   * An access token as Keycloak issues it for the applicant client, at the
   * real time: AppModule runs the sign-in guard and the database with the
   * system clock (as the tenant slice does), so the token must match it.
   */
  function applicantToken(
    subject: string,
    claims: Record<string, unknown> = {},
    sessionId: string = randomUUID(),
  ): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    return tokens.person({
      claims: {
        sub: subject,
        azp: 'ivu-applicant',
        sid: sessionId,
        acr: 'pwd',
        amr: ['pwd'],
        iat: now - 5,
        auth_time: now - 10,
        exp: now + 240,
        ...claims,
      },
    });
  }

  function withEmail(email: string, verified: unknown = true): Record<string, unknown> {
    return { email, email_verified: verified };
  }

  async function call(
    method: 'GET' | 'POST',
    url: string,
    token: string | undefined,
    options: { body?: unknown; headers?: Record<string, string> } = {},
  ) {
    return app.inject({
      method,
      url,
      headers: {
        ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
        ...(options.body === undefined ? {} : { 'content-type': 'application/json' }),
        ...options.headers,
      },
      ...(options.body === undefined ? {} : { payload: JSON.stringify(options.body) }),
    });
  }

  /** Registers a new identity through the route; returns its subject and person. */
  async function registerThroughApi(email: string, givenName = 'Example') {
    const subject = randomUUID();
    const response = await call(
      'POST',
      '/v1/registrations',
      await applicantToken(subject, withEmail(email)),
      { body: { givenName, familyName: 'Applicant' } },
    );
    expect(response.statusCode).toBe(201);
    return { subject, email, personId: (response.json() as { personId: string }).personId };
  }

  /** Accounts of an identity (the sign-in guard's own lookup function). */
  async function accountCount(subject: string): Promise<number> {
    const result = await withTransactionContext(
      api.writer,
      { tenantIds: [], personId: null, scopeAll: false },
      (tx) =>
        tx.execute<{ n: number }>(
          sql`SELECT count(*)::int AS n FROM core.find_account(${TEST_ISSUER}, ${subject})`,
        ),
    );
    return result.rows[0]!.n;
  }

  async function auditRows(action: string, targetId: string) {
    const sealer = createTestClients('app_audit_sealer', DB);
    try {
      const { rows } = await sealer.writerPool.query<{ outcome: string; reason: string | null }>(
        `SELECT outcome, reason_code AS reason FROM audit.events
          WHERE action = $1 AND target_id = $2::uuid ORDER BY occurred_at`,
        [action, targetId],
      );
      return rows;
    } finally {
      await sealer.close();
    }
  }

  /**
   * A pending invitation of franchise A, sent by the HQ operator to `email`,
   * with the code its email carries (made as the email job makes it, as
   * app_worker in the tenant; Milestone 2 task 3).
   */
  async function invite(email: string, tenantId: string = franchiseA) {
    const operatorAccess = await loadCallerAccess(api.writer, seeded.operator.personId);
    const { invitationId } = await withTransactionContext(
      api.writer,
      staffContext(seeded.operator.personId, operatorAccess.tenantIds),
      (tx) => inviteMember(tx, keyStore, { tenantId, kind: 'staff', email }),
    );
    const token = await withTransactionContext(
      workerDb.writer,
      { tenantIds: [tenantId], personId: null, scopeAll: false },
      async (tx) => {
        const facts = await readInvitationEmailFacts(tx, invitationId);
        return facts === undefined ? undefined : issueInvitationToken(tx, facts, invitationId, 1);
      },
    );
    if (token === undefined) throw new Error('the invitation is not live');
    return { invitationId, token };
  }

  function accept(token: string, invitationToken: string, key = `accept-${randomUUID()}`) {
    return call('POST', '/v1/invitations/accept', token, {
      body: { token: invitationToken },
      headers: { 'idempotency-key': key },
    });
  }

  beforeAll(async () => {
    fga = await startOpenFga();
    const settings = await createTestStore(fga);
    tokens = await TokenFactory.create();
    jwksServer = createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify(tokens.jwks));
    });
    await new Promise<void>((resolve) => jwksServer.listen(0, '127.0.0.1', resolve));
    const jwksPort = (jwksServer.address() as AddressInfo).port;

    api = createTestClients('app_api', DB);
    workerDb = createTestClients('app_worker', DB);
    seeded = await seedOperator(DB, api, keyStore);
    franchiseA = await createNetworkTenant(DB, 'franchise', HQ_TENANT_ID, 'Example Franchise A');
    franchiseB = await createNetworkTenant(DB, 'franchise', HQ_TENANT_ID, 'Example Franchise B');

    const info = databaseInfo();
    const valkey = valkeyApiInfo();
    const config = parseConfig({
      NODE_ENV: 'test',
      // Every log line, so the token check below sees everything.
      LOG_LEVEL: 'trace',
      AUTH_ISSUER: TEST_ISSUER,
      AUTH_JWKS_URI: `http://127.0.0.1:${jwksPort}/realms/ivu/protocol/openid-connect/certs`,
      SELF_REGISTRATION_ENABLED: 'true',
      DATABASE_HOST: info.host,
      DATABASE_PORT: String(info.port),
      DATABASE_NAME: DB,
      DATABASE_SSL: 'off',
      DATABASE_API_PASSWORD: info.loginPassword,
      DATABASE_API_HQ_PASSWORD: info.loginPassword,
      DATABASE_CONNECTION_TIMEOUT_MS: String(TEST_CONNECTION_TIMEOUT_MS),
      OPENFGA_API_URL: settings.api.apiUrl,
      OPENFGA_STORE_ID: settings.api.storeId,
      OPENFGA_AUTHORIZATION_MODEL_ID: settings.api.authorizationModelId,
      OPENFGA_TOKEN_URL: settings.api.credentials.tokenUrl,
      OPENFGA_TOKEN_AUDIENCE: settings.api.credentials.audience,
      OPENFGA_API_CLIENT_ID: settings.api.credentials.clientId,
      OPENFGA_API_CLIENT_SECRET: settings.api.credentials.clientSecret,
      AUTHZ_CONTEXT_SIGNING_KEY: 'test-only-context-signing-key-of-32-chars',
      VALKEY_HOST: valkey.host,
      VALKEY_PORT: String(valkey.port),
      VALKEY_API_USERNAME: valkey.username,
      VALKEY_API_PASSWORD: valkey.password,
      CORS_ALLOWED_ORIGINS: WEB,
    });
    const logDestination = new Writable({
      write(chunk: Buffer, _encoding, callback) {
        logChunks.push(chunk.toString());
        callback();
      },
    });
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule.forRoot(config, { keyStore, logDestination })],
    }).compile();
    retryAppConnectionOpening(moduleRef);
    app = moduleRef.createNestApplication<NestFastifyApplication>(createFastifyAdapter(), {
      bufferLogs: true,
    });
    // Application log lines (guards, filters) go to the same captured stream.
    app.useLogger(app.get(PinoNestLogger));
    configureApiApp(app, { corsAllowedOrigins: config.CORS_ALLOWED_ORIGINS ?? [] });
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  }, 240_000);

  afterAll(async () => {
    await app?.close();
    await api?.close();
    await workerDb?.close();
    await new Promise((resolve) => jwksServer?.close(resolve));
  });

  describe('POST /v1/registrations (IDN-3)', () => {
    it('registers the identity with the email of its verified token, once', async () => {
      const email = fakeEmail('applicant');
      const subject = randomUUID();
      const token = await applicantToken(subject, withEmail(email));

      const first = await call('POST', '/v1/registrations', token, {
        body: { givenName: 'Example', familyName: 'Applicant' },
      });

      expect(first.statusCode).toBe(201);
      expect(first.headers['cache-control']).toBe('no-store');
      const { personId } = first.json() as { personId: string };
      expect(first.json()).toEqual({ personId });
      // The stored email is the token's, verified, and found by its blind index only.
      const index = await keyStore.blindIndex('email', normalizeEmail(email));
      const stored = await withTransactionContext(
        api.writer,
        { tenantIds: [], personId, scopeAll: false },
        (tx) =>
          tx.execute<{ email_hmac: Buffer; verified: boolean }>(
            sql`SELECT p.email_hmac, p.email_verified_at IS NOT NULL AS verified
                  FROM core.person_pii p WHERE p.person_id = ${personId}::uuid`,
          ),
      );
      expect(stored.rows).toEqual([{ email_hmac: index.hmac, verified: true }]);
      expect(await auditRows('core.person.registered', personId)).toEqual([
        { outcome: 'success', reason: null },
      ]);
    });

    it('returns the same person on a second call and creates no duplicate', async () => {
      const email = fakeEmail('again');
      const subject = randomUUID();
      const token = await applicantToken(subject, withEmail(email));
      const body = { givenName: 'Example', familyName: 'Applicant' };

      const first = await call('POST', '/v1/registrations', token, { body });
      const second = await call('POST', '/v1/registrations', token, {
        body: { givenName: 'Other', familyName: 'Name' },
      });

      expect(second.statusCode).toBe(201);
      expect(second.json()).toEqual(first.json());
      expect(await accountCount(subject)).toBe(1);
      const personId = (first.json() as { personId: string }).personId;
      expect(await auditRows('core.person.registered', personId)).toHaveLength(1);
    });

    it('creates one person when two first calls race', async () => {
      const subject = randomUUID();
      const token = await applicantToken(subject, withEmail(fakeEmail('race')));
      const body = { givenName: 'Example', familyName: 'Applicant' };

      const [a, b] = await Promise.all([
        call('POST', '/v1/registrations', token, { body }),
        call('POST', '/v1/registrations', token, { body }),
      ]);

      expect([a.statusCode, b.statusCode]).toEqual([201, 201]);
      expect(a.json()).toEqual(b.json());
      expect(await accountCount(subject)).toBe(1);
    });

    it('never takes an email from the body: the strict contract refuses it, nothing is created', async () => {
      const subject = randomUUID();
      const token = await applicantToken(subject, withEmail(fakeEmail('token')));

      const response = await call('POST', '/v1/registrations', token, {
        body: { givenName: 'Example', familyName: 'Applicant', email: 'body@example.com' },
      });

      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({
        code: 'validation_failed',
        errors: [{ path: 'email', code: 'unrecognized_keys' }],
      });
      expect(response.body).not.toContain('body@example.com');
      expect(await accountCount(subject)).toBe(0);
    });

    it.each([
      ['an unverified email', withEmail('unverified@example.com', false)],
      ['no email_verified claim', { email: 'no-claim@example.com' }],
      ['no email at all', {}],
    ])('refuses %s with 403 and creates nothing', async (_label, claims) => {
      const subject = randomUUID();

      const response = await call(
        'POST',
        '/v1/registrations',
        await applicantToken(subject, claims),
        { body: { givenName: 'Example', familyName: 'Applicant' } },
      );

      expect(response.statusCode).toBe(403);
      expect(response.json()).toMatchObject({ code: 'identity.email_not_verified' });
      expect(await accountCount(subject)).toBe(0);
    });

    it('refuses a staff-client token (403) and a service token (401)', async () => {
      const subject = randomUUID();
      const staff = await applicantToken(subject, {
        ...withEmail(fakeEmail('staff')),
        azp: 'ivu-staff',
        acr: 'mfa',
        amr: ['pwd', 'otp'],
      });
      const body = { givenName: 'Example', familyName: 'Applicant' };

      const fromStaff = await call('POST', '/v1/registrations', staff, { body });
      const fromService = await call('POST', '/v1/registrations', await tokens.service(), { body });

      expect(fromStaff.statusCode).toBe(403);
      expect(fromStaff.json()).toMatchObject({ code: 'auth.registration_client_refused' });
      expect(fromService.statusCode).toBe(401);
      expect(await accountCount(subject)).toBe(0);
    });

    it('refuses a session that Keycloak logged out before the person registered (IDN-4)', async () => {
      const subject = randomUUID();
      const sessionId = randomUUID();
      await recordLogout(api.writer, {
        issuer: TEST_ISSUER,
        subject,
        sessionId,
        issuedAt: new Date(),
      });

      const response = await call(
        'POST',
        '/v1/registrations',
        await applicantToken(subject, withEmail(fakeEmail('logged-out')), sessionId),
        { body: { givenName: 'Example', familyName: 'Applicant' } },
      );

      expect(response.statusCode).toBe(401);
      expect(await accountCount(subject)).toBe(0);
    });

    it('refuses a token email that Keycloak sent in a non-canonical form (S1), creating nothing', async () => {
      const subject = randomUUID();

      const response = await call(
        'POST',
        '/v1/registrations',
        await applicantToken(subject, withEmail('cafe\u0301.applicant@example.com')),
        { body: { givenName: 'Example', familyName: 'Applicant' } },
      );

      expect(response.statusCode).toBe(422);
      expect(response.json()).toMatchObject({ code: 'identity.email_invalid' });
      expect(await accountCount(subject)).toBe(0);
    });

    it('gives a new person no tenant access: /v1/me has no membership, tenants answer 404', async () => {
      const person = await registerThroughApi(fakeEmail('newcomer'), 'Newcomer');
      const token = await applicantToken(person.subject);

      const me = await call('GET', '/v1/me', token);
      const tenantA = await call('GET', `/v1/tenants/${franchiseA}`, token);
      const tenantB = await call('GET', `/v1/tenants/${franchiseB}`, token, {
        headers: { 'x-tenant-id': franchiseB },
      });

      expect(me.statusCode).toBe(200);
      expect(me.json()).toEqual({
        personId: person.personId,
        displayName: 'Newcomer',
        memberships: [],
        access: [],
        // The applicant role's codes from the catalog: an applicant-client
        // sign-in, self scope only (task 37b (c)).
        selfPermissions: APPLICANT_SELF_PERMISSIONS,
      });
      expect(tenantA.statusCode).toBe(404);
      expect(tenantB.statusCode).toBe(404);
    });
  });

  describe('GET /v1/me as the first sign-in (task 37b (f), Decisions 49)', () => {
    function withNames(email: string, givenName?: unknown, familyName?: unknown) {
      return {
        ...withEmail(email),
        ...(givenName === undefined ? {} : { given_name: givenName }),
        ...(familyName === undefined ? {} : { family_name: familyName }),
      };
    }

    /** The stored names of a person, decrypted (the test checks they are the typed ones). */
    async function storedNames(personId: string) {
      const row = await withTransactionContext(
        api.writer,
        { tenantIds: [], personId, scopeAll: false },
        async (tx) =>
          (
            await tx.execute<{ dek_id: string; given: Buffer; family: Buffer }>(
              sql`SELECT p.dek_id::text, p.given_name_enc AS given, p.family_name_enc AS family
                    FROM core.person_pii p WHERE p.person_id = ${personId}::uuid`,
            )
          ).rows[0]!,
      );
      const open = async (sealed: Buffer) =>
        (
          await keyStore.decrypt(
            { kind: 'person', id: personId },
            storedCiphertext(row.dek_id, sealed),
          )
        ).toString('utf8');
      return { givenName: await open(row.given), familyName: await open(row.family) };
    }

    it('creates the person from the names typed on the sign-up form, once, with self scope only', async () => {
      const subject = randomUUID();
      const token = await applicantToken(
        subject,
        withNames(fakeEmail('first-sign-in'), 'Example', 'Signup'),
      );

      const first = await call('GET', '/v1/me', token);
      const second = await call('GET', '/v1/me', token);

      expect(first.statusCode).toBe(200);
      expect(first.headers['cache-control']).toBe('no-store');
      const { personId } = first.json<{ personId: string }>();
      expect(first.json()).toEqual({
        personId,
        displayName: 'Example',
        memberships: [],
        access: [],
        selfPermissions: APPLICANT_SELF_PERMISSIONS,
      });
      expect(second.json()).toEqual(first.json());
      expect(await accountCount(subject)).toBe(1);
      expect(await storedNames(personId)).toEqual({ givenName: 'Example', familyName: 'Signup' });
      expect(await auditRows('core.person.registered', personId)).toEqual([
        { outcome: 'success', reason: null },
      ]);
      // Self scope only: no tenant is reachable.
      expect((await call('GET', `/v1/tenants/${franchiseA}`, token)).statusCode).toBe(404);
    });

    it('creates one person when two first sign-ins race', async () => {
      const subject = randomUUID();
      const token = await applicantToken(
        subject,
        withNames(fakeEmail('race-me'), 'Example', 'Race'),
      );

      const [a, b] = await Promise.all([
        call('GET', '/v1/me', token),
        call('GET', '/v1/me', token),
      ]);

      expect([a.statusCode, b.statusCode]).toEqual([200, 200]);
      expect(a.json<{ personId: string }>().personId).toBe(b.json<{ personId: string }>().personId);
      expect(await accountCount(subject)).toBe(1);
    });

    it.each([
      ['no name claims', undefined, undefined],
      ['no family name', 'Example', undefined],
      ['an empty given name', '', 'Signup'],
      ['a control character', 'Example\u0007', 'Signup'],
      ['a name that is not a string', 42, 'Signup'],
    ])(
      'answers 403 identity.registration_required for %s, creating nothing; /register then works',
      async (_label, givenName, familyName) => {
        const subject = randomUUID();
        const token = await applicantToken(
          subject,
          withNames(fakeEmail('no-names'), givenName, familyName),
        );

        const me = await call('GET', '/v1/me', token);

        expect(me.statusCode).toBe(403);
        expect(me.json()).toMatchObject({ code: 'identity.registration_required' });
        expect(await accountCount(subject)).toBe(0);

        // The web app's /register sends the typed names: never placeholders.
        const registered = await call('POST', '/v1/registrations', token, {
          body: { givenName: 'Typed', familyName: 'Example' },
        });
        expect(registered.statusCode).toBe(201);
        const after = await call('GET', '/v1/me', token);
        expect(after.statusCode).toBe(200);
        expect(after.json()).toMatchObject({
          personId: registered.json<{ personId: string }>().personId,
          displayName: 'Typed',
        });
      },
    );

    it('refuses an unverified email (403 identity.email_not_verified), creating nothing', async () => {
      const subject = randomUUID();
      const token = await applicantToken(subject, {
        ...withNames(fakeEmail('unverified-me'), 'Example', 'Signup'),
        email_verified: false,
      });

      const me = await call('GET', '/v1/me', token);

      expect(me.statusCode).toBe(403);
      expect(me.json()).toMatchObject({ code: 'identity.email_not_verified' });
      expect(await accountCount(subject)).toBe(0);
    });

    it('never creates a person for a staff-client identity: 401 as before', async () => {
      const subject = randomUUID();
      const now = Math.floor(Date.now() / 1000);
      const token = await tokens.person({
        claims: {
          sub: subject,
          azp: 'ivu-staff',
          sid: randomUUID(),
          acr: 'mfa',
          amr: ['pwd', 'otp'],
          iat: now - 5,
          auth_time: now - 10,
          exp: now + 240,
          ...withNames(fakeEmail('staff-first'), 'Example', 'Staff'),
        },
      });

      const me = await call('GET', '/v1/me', token);

      expect(me.statusCode).toBe(401);
      expect(await accountCount(subject)).toBe(0);
    });

    it('refuses a session Keycloak logged out before the first sign-in (IDN-4), creating nothing', async () => {
      const subject = randomUUID();
      const session = randomUUID();
      await recordLogout(api.writer, {
        issuer: TEST_ISSUER,
        subject,
        sessionId: session,
        issuedAt: new Date(),
      });
      const token = await applicantToken(
        subject,
        withNames(fakeEmail('logged-out-me'), 'Example', 'Signup'),
        session,
      );

      const me = await call('GET', '/v1/me', token);

      expect(me.statusCode).toBe(401);
      expect(await accountCount(subject)).toBe(0);
    });
  });

  describe('GET /v1/me displayName (owner decision 2026-12-19, Q-11)', () => {
    it('shows each person only their own name, never anyone else', async () => {
      const first = await registerThroughApi(fakeEmail('first'), 'Firstexample');
      const second = await registerThroughApi(fakeEmail('second'), 'Secondexample');

      const meFirst = await call('GET', '/v1/me', await applicantToken(first.subject));
      const meSecond = await call('GET', '/v1/me', await applicantToken(second.subject), {
        headers: { 'x-person-id': first.personId },
      });

      expect(meFirst.json()).toMatchObject({
        personId: first.personId,
        displayName: 'Firstexample',
      });
      expect(meSecond.json()).toMatchObject({
        personId: second.personId,
        displayName: 'Secondexample',
      });
      expect(meSecond.body).not.toContain('Firstexample');
      // Neither the email nor the family name is part of the answer.
      expect(meFirst.body).not.toMatch(/@example\.com|Applicant/);
    });
  });

  describe('POST /v1/invitations/accept (IDN-12, review N1)', () => {
    it('makes the invitee a member of the inviting tenant only, with no-store and no-referrer', async () => {
      const invitee = await registerThroughApi(fakeEmail('invitee'));
      const invitation = await invite(invitee.email);
      const token = await applicantToken(invitee.subject);

      const response = await accept(token, invitation.token);

      expect(response.statusCode).toBe(201);
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.headers['referrer-policy']).toBe('no-referrer');
      const body = response.json() as { membershipId: string; tenantId: string };
      expect(body).toEqual({ membershipId: expect.any(String), tenantId: franchiseA });
      const me = await call('GET', '/v1/me', token);
      expect(me.json()).toMatchObject({
        memberships: [{ membershipId: body.membershipId, tenantId: franchiseA, kind: 'staff' }],
        // A membership alone grants no permission.
        access: [],
      });
      // Cross-tenant: membership in A shows nothing of B.
      expect((await call('GET', `/v1/tenants/${franchiseB}`, token)).statusCode).toBe(404);
    });

    it('replays the first result for a retry with the same key (SRS §19)', async () => {
      const invitee = await registerThroughApi(fakeEmail('retry'));
      const invitation = await invite(invitee.email);
      const token = await applicantToken(invitee.subject);
      const key = `accept-${randomUUID()}`;

      const first = await accept(token, invitation.token, key);
      const retry = await accept(token, invitation.token, key);
      const otherKey = await accept(token, invitation.token);

      expect(first.statusCode).toBe(201);
      expect(retry.statusCode).toBe(201);
      expect(retry.headers['idempotency-replayed']).toBe('true');
      expect(retry.json()).toEqual(first.json());
      // A new key is a new request: the used invitation is simply invalid.
      expect(otherKey.statusCode).toBe(404);
    });

    it('answers a token held by another person exactly like an invalid one, and audits it', async () => {
      const invitee = await registerThroughApi(fakeEmail('rightful'));
      const intruder = await registerThroughApi(fakeEmail('intruder'));
      const invitation = await invite(invitee.email);
      const intruderToken = await applicantToken(intruder.subject);

      const wrongPerson = await accept(intruderToken, invitation.token);
      const invalid = await accept(intruderToken, `${franchiseA}.${'A'.repeat(43)}`);
      const malformed = await accept(intruderToken, 'not-an-invitation');

      for (const response of [wrongPerson, invalid, malformed]) {
        expect(response.statusCode).toBe(404);
        expect(response.headers['cache-control']).toBe('no-store');
        expect(response.headers['referrer-policy']).toBe('no-referrer');
        expect(response.json()).toEqual({
          type: 'about:blank',
          title: 'Not Found',
          status: 404,
          code: 'identity.invitation_invalid',
          correlationId: expect.any(String),
        });
      }
      expect(await auditRows('core.invitation.refused', invitation.invitationId)).toEqual([
        { outcome: 'denied', reason: 'other_person' },
      ]);
      // The intruder gained nothing; the invitation is still the invitee's to accept.
      expect((await call('GET', '/v1/me', intruderToken)).json()).toMatchObject({
        memberships: [],
      });
      const rightful = await accept(await applicantToken(invitee.subject), invitation.token);
      expect(rightful.statusCode).toBe(201);
    });

    it("refuses another tenant's prefix on a valid token (cross-tenant)", async () => {
      const invitee = await registerThroughApi(fakeEmail('prefix'));
      const invitation = await invite(invitee.email);
      const [, random] = invitation.token.split('.');

      const response = await accept(
        await applicantToken(invitee.subject),
        `${franchiseB}.${random}`,
      );

      expect(response.statusCode).toBe(404);
      expect(response.json()).toMatchObject({ code: 'identity.invitation_invalid' });
    });

    it('needs an Idempotency-Key and a person token', async () => {
      const invitee = await registerThroughApi(fakeEmail('nokey'));
      const invitation = await invite(invitee.email);

      const noKey = await call(
        'POST',
        '/v1/invitations/accept',
        await applicantToken(invitee.subject),
        { body: { token: invitation.token } },
      );
      const asService = await call('POST', '/v1/invitations/accept', await tokens.service(), {
        body: { token: invitation.token },
        headers: { 'idempotency-key': `accept-${randomUUID()}` },
      });
      // An identity without a person record cannot accept anything.
      const unregistered = await accept(
        await applicantToken(randomUUID(), withEmail(invitee.email)),
        invitation.token,
      );

      expect(noKey.statusCode).toBe(400);
      expect(asService.statusCode).toBe(401);
      expect(unregistered.statusCode).toBe(401);
    });

    it('keeps the token out of every log line and every URL', async () => {
      const invitee = await registerThroughApi(fakeEmail('logs'));
      const intruder = await registerThroughApi(fakeEmail('logs-intruder'));
      const invitation = await invite(invitee.email);
      const [, random] = invitation.token.split('.');
      logChunks.length = 0;

      await accept(await applicantToken(intruder.subject), invitation.token);
      await accept(await applicantToken(invitee.subject), `${invitation.token}x`);
      // Only POST exists: a token in a query string reaches no route.
      const inUrl = await call(
        'GET',
        `/v1/invitations/accept?token=${encodeURIComponent(invitation.token)}`,
        await applicantToken(invitee.subject),
      );
      await accept(await applicantToken(invitee.subject), invitation.token);

      expect(inUrl.statusCode).toBe(404);
      const logs = logChunks.join('');
      expect(logs.length).toBeGreaterThan(0);
      expect(logs).toContain('/v1/invitations/accept');
      expect(logs).not.toContain(random);
    });
  });
});
