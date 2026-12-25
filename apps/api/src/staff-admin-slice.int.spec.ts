import 'reflect-metadata';
import { createServer, type Server } from 'node:http';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { Writable } from 'node:stream';
import { Test } from '@nestjs/testing';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { sql } from 'drizzle-orm';
import { Logger as PinoNestLogger } from 'nestjs-pino';
import { AppModule } from './app.module.js';
import { DatabaseIdentityStore } from './platform/auth/database-identity-store.js';
import { IdentityJobStore } from './platform/auth/identity-jobs/identity-job-store.js';
import { OffboardingJob } from './platform/auth/identity-jobs/offboarding-job.js';
import {
  SignOutJob,
  StaffProvisioningJob,
} from './platform/auth/identity-jobs/staff-provisioning-job.js';
import { FakeKeycloak } from './platform/auth/testing/fake-keycloak.js';
import { TEST_ISSUER, TokenFactory } from './platform/auth/testing/token-factory.js';
import {
  createTestStore,
  startOpenFga,
  type StartedOpenFga,
} from './platform/authz/testing/openfga-container.js';
import {
  asOwnerRole,
  bootstrapGrant,
  createNetworkTenant,
  fakeEmail,
  joinTenant,
  registerFakePerson,
  seedOperator,
  seedTestCountry,
  staffContext,
  type FakePerson,
  type SeededOperator,
} from './platform/db/testing/identity-fixtures.js';
import {
  connect,
  createTestClients,
  databaseInfo,
  retryAppConnectionOpening,
  TEST_CONNECTION_TIMEOUT_MS,
} from './platform/db/testing/test-database.js';
import { valkeyApiInfo } from './platform/jobs/testing/valkey-container.js';
import { LocalKeyStore } from './platform/key-store/testing/local-key-store.js';
import { MIGRATOR_ROLE } from './platform/db/roles.js';
import { requestDataExport } from './modules/identity/index.js';
import {
  AuthzTupleSync,
  HQ_TENANT_ID,
  OpenFgaTupleStore,
  configureApiApp,
  createFastifyAdapter,
  loadCallerAccess,
  parseConfig,
  withTransactionContext,
  type DatabaseClients,
} from './platform/index.js';

// Staff administration and Keycloak provisioning end to end (Milestone 1
// task 3 "Done when"; SEC-02, TEN-01, TEN-05, OPS-05, SRS §19; threat model
// API-1, API-2, IDN-3, IDN-4, IDN-10, TOP-5, TOP-6; decision log 2026-12-19,
// task 12 review Q3). The real application (AppModule with configureApiApp)
// against real PostgreSQL, OpenFGA and Valkey; Keycloak's signing keys come
// from a local key-set endpoint and its admin API is the fake realm model,
// driven by the real worker jobs:
//
// - a franchise administrator acts only inside their own subtree (404 on
//   every staff route elsewhere: the cross-tenant negative test of each new
//   endpoint);
// - they cannot grant HQ roles, nor act on a holder of a role they may not
//   remove (target protection);
// - an approval without a fresh step-up sign-in is refused;
// - an offboarded person is refused on their next request and their
//   Keycloak sessions are gone; a signed-out person likewise;
// - an administrator-created person gets a Keycloak user made for exactly
//   their person id, never linked to another account by email.

const DB = 'scratch_staff_admin';
const WEB = 'http://localhost:3100';

type Signed = FakePerson & { readonly subject: string };
type Member = Signed & { readonly membershipId: string; readonly grantId?: string };

describe('staff administration and provisioning (Milestone 1 task 3 "Done when")', () => {
  const keyStore = new LocalKeyStore({ nodeEnv: 'test' });
  let fga: StartedOpenFga;
  let jwksServer: Server;
  let tokens: TokenFactory;
  let app: NestFastifyApplication;
  let api: DatabaseClients;
  let worker: DatabaseClients;
  let jobStore: IdentityJobStore;
  let seeded: SeededOperator;
  let franchiseA: string;
  let franchiseB: string;
  let adminA: Member;
  let secondAdminA: Member;
  let adminB: Member;
  // Milestone 1 task 4: HQ holders set up by the bootstrap runbook.
  let privacyOfficer: Member;
  let removalTargets: Member[];
  let otherStaffAdmin: Member;
  // Milestone 1 task 57: security auditors and an export requester.
  let auditorA: Member;
  let auditorB: Member;
  let financeOfficer: Member;
  const logChunks: string[] = [];
  let namesHqAdmin: Member;

  /** A staff access token at the real time; `stale` signs in an hour ago (no fresh step-up). */
  function staffToken(
    person: Signed,
    options: { stale?: boolean; startedAt?: number; securityKey?: boolean } = {},
  ) {
    const now = Math.floor(Date.now() / 1000);
    return tokens.person({
      claims: {
        sub: person.subject,
        azp: 'ivu-staff',
        // A new session per token: the cached auth context never hides a change.
        sid: randomUUID(),
        acr: 'mfa',
        // The HQ staff administrator needs a security key (phishing-resistant).
        amr: ['pwd', options.securityKey === true ? 'hwk' : 'otp'],
        iat: now - 5,
        auth_time: options.startedAt ?? (options.stale === true ? now - 3_600 : now - 10),
        exp: now + 240,
      },
    });
  }

  async function call(
    method: 'GET' | 'POST',
    url: string,
    token: string,
    body?: unknown,
    key: string | undefined = method === 'POST' ? `staff-${randomUUID()}` : undefined,
  ) {
    return app.inject({
      method,
      url,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(key === undefined ? {} : { 'idempotency-key': key }),
      },
      ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
    });
  }

  async function operatorContext() {
    const access = await loadCallerAccess(api.writer, seeded.operator.personId);
    return staffContext(seeded.operator.personId, access.tenantIds);
  }

  /** An existing person who joined `tenantId` through an accepted invitation. */
  async function member(tenantId: string, label = 'member'): Promise<Member> {
    const person = await registerFakePerson(api, keyStore, fakeEmail(label));
    const membershipId = await joinTenant(
      api,
      await operatorContext(),
      api,
      keyStore,
      person,
      tenantId,
    );
    return { ...person, membershipId };
  }

  async function franchiseAdmin(tenantId: string): Promise<Member> {
    const admin = await member(tenantId, 'franchise-admin');
    const grantId = await bootstrapGrant(DB, {
      tenantId,
      membershipId: admin.membershipId,
      roleCode: 'franchise_admin',
      requestedBy: seeded.runbookA.personId,
      approvedBy: seeded.runbookB.personId,
    });
    return { ...admin, grantId };
  }

  /** A seed member of HQ with one approved grant (the bootstrap runbook). */
  async function hqHolder(roleCode: string, label: string): Promise<Member> {
    const person = await registerFakePerson(api, keyStore, fakeEmail(label));
    const membershipId = randomUUID();
    await asOwnerRole(DB, 'fn_core_memberships', (client) =>
      client.query(
        `INSERT INTO core.memberships (tenant_id, id, person_id, kind, origin, valid_from)
         VALUES ($1, $2, $3, 'staff', 'seed', now())`,
        [HQ_TENANT_ID, membershipId, person.personId],
      ),
    );
    const grantId = await bootstrapGrant(DB, {
      tenantId: HQ_TENANT_ID,
      membershipId,
      roleCode,
      requestedBy: seeded.runbookA.personId,
      approvedBy: seeded.runbookB.personId,
    });
    return { ...person, membershipId, grantId };
  }

  async function accountIdOf(subject: string): Promise<string> {
    const account = await new DatabaseIdentityStore(api.writer).findPersonAccount({
      issuer: TEST_ISSUER,
      subject,
    });
    if (account === undefined) throw new Error('no account');
    return account.accountId;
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

    await seedTestCountry(DB);
    api = createTestClients('app_api', DB);
    worker = createTestClients('app_worker', DB);
    jobStore = new IdentityJobStore(worker.writer);
    seeded = await seedOperator(DB, api, keyStore);
    franchiseA = await createNetworkTenant(DB, 'franchise', HQ_TENANT_ID, 'Example Franchise A');
    franchiseB = await createNetworkTenant(DB, 'franchise', HQ_TENANT_ID, 'Example Franchise B');
    adminA = await franchiseAdmin(franchiseA);
    secondAdminA = await franchiseAdmin(franchiseA);
    adminB = await franchiseAdmin(franchiseB);
    privacyOfficer = await hqHolder('privacy_officer', 'privacy-officer');
    removalTargets = [
      await hqHolder('registrar', 'removal-target-a'),
      await hqHolder('academic_board', 'removal-target-b'),
      await hqHolder('examiner', 'removal-target-c'),
      await hqHolder('registrar', 'removal-target-d'),
      await hqHolder('privacy_officer', 'removal-target-officer'),
    ];
    otherStaffAdmin = await hqHolder('hq_staff_admin', 'other-staff-admin');
    auditorA = await hqHolder('security_auditor', 'auditor-a');
    auditorB = await hqHolder('security_auditor', 'auditor-b');
    financeOfficer = await hqHolder('hq_finance_officer', 'finance-officer');
    // Milestone 2 task 4: an HQ staff administrator who also joins a franchise.
    namesHqAdmin = await hqHolder('hq_staff_admin', 'names-hq-admin');

    // OpenFGA from core: the drift repair writes every expected tuple.
    await new AuthzTupleSync({
      db: worker.writer,
      store: new OpenFgaTupleStore(settings.sync),
      alert: () => undefined,
    }).checkDrift();

    const info = databaseInfo();
    const valkey = valkeyApiInfo();
    const config = parseConfig({
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
      AUTH_ISSUER: TEST_ISSUER,
      AUTH_JWKS_URI: `http://127.0.0.1:${jwksPort}/realms/ivu/protocol/openid-connect/certs`,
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
    // Every log line is kept, so a test can show what never reaches them.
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
    app.useLogger(app.get(PinoNestLogger));
    configureApiApp(app, { corsAllowedOrigins: config.CORS_ALLOWED_ORIGINS ?? [] });
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  }, 240_000);

  afterAll(async () => {
    await app?.close();
    await Promise.all([api?.close(), worker?.close()]);
    await new Promise((resolve) => jwksServer?.close(resolve));
  });

  it('answers 404 on every staff route of a tenant outside the caller subtree (TEN-01, API-2)', async () => {
    const token = await staffToken(adminA);
    const someone = randomUUID();
    for (const tenant of [franchiseB, HQ_TENANT_ID]) {
      const base = `/v1/tenants/${tenant}`;
      const routes: [method: 'GET' | 'POST', url: string, body?: unknown][] = [
        ['POST', `${base}/invitations`, { kind: 'staff', email: fakeEmail('probe') }],
        ['POST', `${base}/invitations/${someone}/revoke`],
        [
          'POST',
          `${base}/staff`,
          {
            kind: 'staff',
            givenName: 'Example',
            familyName: 'Staff',
            email: fakeEmail('probe'),
          },
        ],
        ['GET', `${base}/memberships`],
        ['GET', `${base}/memberships/${adminB.membershipId}`],
        ['POST', `${base}/memberships/${adminB.membershipId}/end`, { reasonCode: 'probe' }],
        ['POST', `${base}/memberships/${adminB.membershipId}/setup-link`],
        ['GET', `${base}/role-grants`],
        ['GET', `${base}/role-grants/${someone}`],
        [
          'POST',
          `${base}/role-grants`,
          { membershipId: adminB.membershipId, roleCode: 'counsellor' },
        ],
        ['POST', `${base}/role-grants/${someone}/approve`],
        ['POST', `${base}/role-grants/${someone}/reject`],
        ['POST', `${base}/role-grants/${someone}/revoke`, { reasonCode: 'probe' }],
        ['POST', `${base}/persons/${adminB.personId}/offboarding`, { reasonCode: 'probe' }],
        ['POST', `${base}/persons/${adminB.personId}/sign-out`],
      ];
      for (const [method, url, body] of routes) {
        const response = await call(method, url, token, body);
        expect({ url, status: response.statusCode }).toEqual({ url, status: 404 });
      }
    }
    // Nothing happened in franchise B: its administrator still works there.
    const list = await call(
      'GET',
      `/v1/tenants/${franchiseB}/memberships`,
      await staffToken(adminB),
    );
    expect(list.statusCode).toBe(200);
    expect(
      list
        .json<{ items: { id: string; status: string }[] }>()
        .items.find((item) => item.id === adminB.membershipId)?.status,
    ).toBe('active');
  });

  it("answers 404 for another tenant's ids under the caller's own tenant path (review D3, S2)", async () => {
    // Objects of franchise B: an invitation, a membership, a grant and a person.
    const invitationB = (
      await call('POST', `/v1/tenants/${franchiseB}/invitations`, await staffToken(adminB), {
        kind: 'staff',
        email: fakeEmail('invitee-b'),
      })
    ).json<{ id: string }>().id;
    const base = `/v1/tenants/${franchiseA}`;
    const shared: [method: 'GET' | 'POST', url: string, body?: unknown][] = [
      ['POST', `${base}/invitations/${invitationB}/revoke`],
      ['GET', `${base}/memberships/${adminB.membershipId}`],
      ['POST', `${base}/memberships/${adminB.membershipId}/end`, { reasonCode: 'probe' }],
      ['POST', `${base}/memberships/${adminB.membershipId}/setup-link`],
      ['POST', `${base}/persons/${adminB.personId}/offboarding`, { reasonCode: 'probe' }],
      ['POST', `${base}/persons/${adminB.personId}/sign-out`],
    ];
    const grantRoutes: [method: 'GET' | 'POST', url: string, body?: unknown][] = [
      [
        'POST',
        `${base}/role-grants`,
        { membershipId: adminB.membershipId, roleCode: 'counsellor' },
      ],
      ['GET', `${base}/role-grants/${adminB.grantId}`],
      ['POST', `${base}/role-grants/${adminB.grantId}/approve`],
      ['POST', `${base}/role-grants/${adminB.grantId}/reject`],
      ['POST', `${base}/role-grants/${adminB.grantId}/revoke`, { reasonCode: 'probe' }],
    ];

    // Franchise A's administrator, and the HQ staff administrator, whose
    // scope covers both franchises (the HQ role holds no grant permission).
    const callers: [string, string, typeof shared][] = [
      ['franchise A admin', await staffToken(adminA), [...shared, ...grantRoutes]],
      ['HQ staff admin', await staffToken(seeded.operator, { securityKey: true }), shared],
    ];
    for (const [who, token, routes] of callers) {
      for (const [method, url, body] of routes) {
        const response = await call(method, url, token, body);
        expect({ who, url, status: response.statusCode }).toEqual({ who, url, status: 404 });
      }
    }
    // Nothing changed in franchise B.
    const tokenB = await staffToken(adminB);
    expect(
      (
        await call('GET', `/v1/tenants/${franchiseB}/memberships/${adminB.membershipId}`, tokenB)
      ).json(),
    ).toMatchObject({ status: 'active' });
    expect(
      (await call('GET', `/v1/tenants/${franchiseB}/role-grants/${adminB.grantId}`, tokenB)).json(),
    ).toMatchObject({ status: 'approved' });
    expect((await call('GET', '/v1/me', tokenB)).statusCode).toBe(200);
  });

  it('sends the setup link again only for administrator-created staff without a password (review D4)', async () => {
    const created = await call(
      'POST',
      `/v1/tenants/${franchiseA}/staff`,
      await staffToken(adminA),
      {
        kind: 'staff',
        givenName: 'Example',
        familyName: 'Staff',
        email: fakeEmail('setup'),
      },
    );
    const membership = created.json<{ id: string; personId: string }>();
    const keycloak = new FakeKeycloak();
    const job = new StaffProvisioningJob(jobStore, keycloak, keyStore, TEST_ISSUER);
    await job.run({ tenantId: franchiseA, membershipId: membership.id });
    const url = `/v1/tenants/${franchiseA}/memberships/${membership.id}/setup-link`;

    const again = await call('POST', url, await staffToken(adminA));
    expect(again.statusCode).toBe(200);
    expect(again.json()).toEqual({ membershipId: membership.id, personId: membership.personId });
    // The worker job the `core.staff.setup_link_requested` event starts.
    await job.run({ tenantId: franchiseA, membershipId: membership.id });
    const [subject] = keycloak.subjects();
    const links = () =>
      keycloak.calls.filter((entry) => entry.startsWith('sendAccountSetupLink')).length;
    expect(links()).toBe(2);
    expect(keycloak.subjects()).toEqual([subject]);

    // Once the person has set a password, no further link is sent.
    keycloak.useSetupLink(subject!);
    expect((await call('POST', url, await staffToken(adminA))).statusCode).toBe(200);
    await job.run({ tenantId: franchiseA, membershipId: membership.id });
    expect(links()).toBe(2);

    // An invited member never gets one.
    const invited = await member(franchiseA, 'invited');
    const refused = await call(
      'POST',
      `/v1/tenants/${franchiseA}/memberships/${invited.membershipId}/setup-link`,
      await staffToken(adminA),
    );
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toMatchObject({ code: 'identity.setup_link_not_eligible' });
  });

  it('invites without answering a token, replays the same answer, and revokes (IDN-12, SRS §19)', async () => {
    const token = await staffToken(adminA);
    const key = `invite-${randomUUID()}`;
    const body = { kind: 'staff', title: 'Example Counsellor', email: fakeEmail('invitee') };

    const created = await call('POST', `/v1/tenants/${franchiseA}/invitations`, token, body, key);
    const replay = await call('POST', `/v1/tenants/${franchiseA}/invitations`, token, body, key);

    expect(created.statusCode).toBe(201);
    expect(created.headers['cache-control']).toBe('no-store');
    expect(created.headers['referrer-policy']).toBe('no-referrer');
    const invitation = created.json<{ id: string; token: string | null; status: string }>();
    // The token goes only into the invitation email (Milestone 2 task 3).
    expect(invitation.token).toBeNull();
    expect(invitation.status).toBe('pending');
    expect(JSON.stringify(invitation)).not.toContain(body.email);
    expect(replay.statusCode).toBe(201);
    expect(replay.headers['idempotency-replayed']).toBe('true');
    expect(replay.json()).toEqual(invitation);

    const revoked = await call(
      'POST',
      `/v1/tenants/${franchiseA}/invitations/${invitation.id}/revoke`,
      token,
    );
    expect(revoked.statusCode).toBe(200);
    expect(revoked.json()).toMatchObject({ id: invitation.id, status: 'revoked' });
    const again = await call(
      'POST',
      `/v1/tenants/${franchiseA}/invitations/${invitation.id}/revoke`,
      token,
    );
    expect(again.statusCode).toBe(409);
    expect(again.json()).toMatchObject({ code: 'identity.invitation_not_pending' });
  });

  it('creates a staff person whose Keycloak user is made for exactly their person id, who then signs in', async () => {
    const email = fakeEmail('new-staff');
    const created = await call(
      'POST',
      `/v1/tenants/${franchiseA}/staff`,
      await staffToken(adminA),
      {
        kind: 'staff',
        title: 'Example Counsellor',
        givenName: 'Example',
        familyName: 'Staff',
        email,
      },
    );

    expect(created.statusCode).toBe(201);
    const membership = created.json<{ id: string; personId: string; origin: string }>();
    expect(membership.origin).toBe('new_person');
    expect(JSON.stringify(membership)).not.toContain(email);

    // The worker job the `core.membership.created` event starts.
    const keycloak = new FakeKeycloak();
    const job = new StaffProvisioningJob(jobStore, keycloak, keyStore, TEST_ISSUER);
    const result = await job.run({ tenantId: franchiseA, membershipId: membership.id });
    expect(result).toMatchObject({ outcome: 'provisioned', setupLinkSent: true });
    const [subject] = keycloak.subjects();
    // The administrator-typed email is never verified on create (task 2 review, R3-5).
    expect(keycloak.profile(subject!)).toEqual({
      email,
      personId: membership.personId,
      emailVerified: false,
    });

    keycloak.useSetupLink(subject!);
    expect(keycloak.profile(subject!).emailVerified).toBe(true);
    // IVU's own record stays unverified: it can never accept an invitation (S3).
    const verified = await withTransactionContext(
      api.writer,
      { tenantIds: [], personId: membership.personId, scopeAll: false },
      (tx) =>
        tx.execute<{ verified: boolean }>(
          sql`SELECT email_verified_at IS NOT NULL AS verified FROM core.person_pii
               WHERE person_id = ${membership.personId}::uuid`,
        ),
    );
    expect(verified.rows).toEqual([{ verified: false }]);
    const me = await call(
      'GET',
      '/v1/me',
      await staffToken({ personId: membership.personId, subject: subject!, email }),
    );
    expect(me.statusCode).toBe(200);
    expect(me.json()).toMatchObject({ personId: membership.personId });
  });

  it('never links an administrator-created user to another account by email (Q3)', async () => {
    const applicant = await registerFakePerson(api, keyStore, fakeEmail('applicant'));
    const keycloak = new FakeKeycloak().addUser(applicant.subject, { email: applicant.email });

    const created = await call(
      'POST',
      `/v1/tenants/${franchiseA}/staff`,
      await staffToken(adminA),
      {
        kind: 'staff',
        givenName: 'Example',
        familyName: 'Staff',
        email: applicant.email,
      },
    );
    expect(created.statusCode).toBe(201);
    const membership = created.json<{ id: string; personId: string }>();
    const result = await new StaffProvisioningJob(jobStore, keycloak, keyStore, TEST_ISSUER).run({
      tenantId: franchiseA,
      membershipId: membership.id,
    });

    expect(result).toEqual({ outcome: 'refused', reason: 'email_in_use' });
    expect(keycloak.subjects()).toEqual([applicant.subject]);
    // The applicant's identity still signs in as the applicant, never as the new person.
    const me = await call('GET', '/v1/me', await staffToken(applicant));
    expect(me.json()).toMatchObject({ personId: applicant.personId });
    expect(membership.personId).not.toBe(applicant.personId);
  });

  it('refuses HQ roles to a franchise administrator (TEN-05, data model 4.4)', async () => {
    const target = await member(franchiseA);
    const token = await staffToken(adminA);

    const onFranchise = await call('POST', `/v1/tenants/${franchiseA}/role-grants`, token, {
      membershipId: target.membershipId,
      roleCode: 'hq_staff_admin',
    });
    const onHq = await call('POST', `/v1/tenants/${HQ_TENANT_ID}/role-grants`, token, {
      membershipId: target.membershipId,
      roleCode: 'hq_staff_admin',
    });

    expect(onFranchise.statusCode).toBe(422);
    expect(onFranchise.json()).toMatchObject({ code: 'identity.role_scope_mismatch' });
    expect(onHq.statusCode).toBe(404);
  });

  it('requests a grant and approves it only with a fresh step-up sign-in (IDN-10)', async () => {
    const target = await member(franchiseA);
    const requested = await call(
      'POST',
      `/v1/tenants/${franchiseA}/role-grants`,
      await staffToken(adminA),
      { membershipId: target.membershipId, roleCode: 'counsellor', reason: 'Example reason' },
    );
    expect(requested.statusCode).toBe(201);
    const grant = requested.json<{ id: string; status: string; requestedBy: string }>();
    expect(grant).toMatchObject({ status: 'requested', requestedBy: adminA.personId });
    const approveUrl = `/v1/tenants/${franchiseA}/role-grants/${grant.id}/approve`;

    const stale = await call('POST', approveUrl, await staffToken(secondAdminA, { stale: true }));
    expect(stale.statusCode).toBe(401);
    expect(stale.headers['www-authenticate']).toContain('insufficient_user_authentication');
    const still = await call(
      'GET',
      `/v1/tenants/${franchiseA}/role-grants/${grant.id}`,
      await staffToken(adminA),
    );
    expect(still.json()).toMatchObject({ status: 'requested' });

    const fresh = await call('POST', approveUrl, await staffToken(secondAdminA));
    expect(fresh.statusCode).toBe(200);
    expect(fresh.json()).toMatchObject({ status: 'approved', approvedBy: secondAdminA.personId });

    const listed = await call(
      'GET',
      `/v1/tenants/${franchiseA}/role-grants?membershipId=${target.membershipId}`,
      await staffToken(adminA),
    );
    expect(listed.json<{ items: { id: string }[] }>().items.map((item) => item.id)).toEqual([
      grant.id,
    ]);

    const revoked = await call(
      'POST',
      `/v1/tenants/${franchiseA}/role-grants/${grant.id}/revoke`,
      await staffToken(adminA),
      { reasonCode: 'role_no_longer_needed' },
    );
    expect(revoked.statusCode).toBe(200);
    expect(revoked.json()).toMatchObject({
      status: 'revoked',
      revokeReason: 'role_no_longer_needed',
    });
  });

  it('rejects a requested grant and refuses to decide it twice', async () => {
    const target = await member(franchiseA);
    const requested = await call(
      'POST',
      `/v1/tenants/${franchiseA}/role-grants`,
      await staffToken(adminA),
      { membershipId: target.membershipId, roleCode: 'finance_officer' },
    );
    expect(requested.statusCode).toBe(201);
    const grantId = requested.json<{ id: string }>().id;

    const rejected = await call(
      'POST',
      `/v1/tenants/${franchiseA}/role-grants/${grantId}/reject`,
      await staffToken(secondAdminA),
    );
    const approveLater = await call(
      'POST',
      `/v1/tenants/${franchiseA}/role-grants/${grantId}/approve`,
      await staffToken(secondAdminA),
    );

    expect(rejected.statusCode).toBe(200);
    expect(rejected.json()).toMatchObject({ status: 'rejected' });
    expect(approveLater.statusCode).toBe(409);
    expect(approveLater.json()).toMatchObject({ code: 'identity.grant_not_pending' });
  });

  it('refuses to end, offboard or sign out a holder of a role the caller may not remove (target protection)', async () => {
    const token = await staffToken(adminA);
    const base = `/v1/tenants/${franchiseA}`;

    const ended = await call(
      'POST',
      `${base}/memberships/${secondAdminA.membershipId}/end`,
      token,
      {
        reasonCode: 'contract_ended',
      },
    );
    const offboarded = await call(
      'POST',
      `${base}/persons/${secondAdminA.personId}/offboarding`,
      token,
      { reasonCode: 'contract_ended' },
    );
    const signedOut = await call(
      'POST',
      `${base}/persons/${secondAdminA.personId}/sign-out`,
      token,
    );

    expect([ended.statusCode, offboarded.statusCode, signedOut.statusCode]).toEqual([
      403, 403, 403,
    ]);
    expect(ended.json()).toMatchObject({ code: 'identity.target_protected' });
    expect(offboarded.json()).toMatchObject({ code: 'identity.target_protected' });
    expect(signedOut.json()).toMatchObject({ code: 'identity.target_protected' });
    const revoked = await call(
      'POST',
      `${base}/role-grants/${secondAdminA.grantId}/revoke`,
      token,
      { reasonCode: 'role_no_longer_needed' },
    );
    expect(revoked.statusCode).toBe(403);
    expect(revoked.json()).toMatchObject({ code: 'identity.target_protected' });
    // The protected administrator still works.
    expect((await call('GET', '/v1/me', await staffToken(secondAdminA))).statusCode).toBe(200);
  });

  it('offboards a person: refused on their next request, Keycloak sessions gone (OPS-05)', async () => {
    const leaver = await member(franchiseA, 'leaver');
    const keycloak = new FakeKeycloak().addUser(leaver.subject, { email: leaver.email });
    keycloak.startPasswordSignIn(leaver.subject).complete();
    const leaverToken = await staffToken(leaver);
    expect((await call('GET', '/v1/me', leaverToken)).statusCode).toBe(200);

    const requested = await call(
      'POST',
      `/v1/tenants/${franchiseA}/persons/${leaver.personId}/offboarding`,
      await staffToken(adminA),
      { reasonCode: 'contract_ended' },
    );
    expect(requested.statusCode).toBe(201);
    const request = requested.json<{ id: string; personId: string }>();
    expect(request.personId).toBe(leaver.personId);

    // The worker job the `core.offboarding.requested` event starts.
    await new OffboardingJob(jobStore, keycloak, TEST_ISSUER).run({ requestId: request.id });

    expect((await call('GET', '/v1/me', leaverToken)).statusCode).toBe(401);
    expect(keycloak.sessionCount(leaver.subject)).toBe(0);
    expect(keycloak.isEnabled(leaver.subject)).toBe(false);
    const membership = await call(
      'GET',
      `/v1/tenants/${franchiseA}/memberships/${leaver.membershipId}`,
      await staffToken(adminA),
    );
    expect(membership.json()).toMatchObject({ status: 'ended', endedReason: 'contract_ended' });
  });

  it('signs a person out: older tokens refused at once, Keycloak sessions ended (IDN-4)', async () => {
    const person = await member(franchiseA, 'signed-out');
    const keycloak = new FakeKeycloak().addUser(person.subject);
    keycloak.now = Date.now() - 60_000;
    keycloak.startPasswordSignIn(person.subject).complete();
    const oldToken = await staffToken(person);

    const signedOut = await call(
      'POST',
      `/v1/tenants/${franchiseA}/persons/${person.personId}/sign-out`,
      await staffToken(adminA),
    );

    expect(signedOut.statusCode).toBe(200);
    expect(signedOut.json()).toEqual({ personId: person.personId });
    expect((await call('GET', '/v1/me', oldToken)).statusCode).toBe(401);
    // A token refreshed now from the same old session is refused too (review B1).
    const refreshed = await staffToken(person, { startedAt: Math.floor(Date.now() / 1000) - 60 });
    expect((await call('GET', '/v1/me', refreshed)).statusCode).toBe(401);
    // The worker job the `core.account.tokens_revoked` event starts.
    await new SignOutJob(jobStore, keycloak, TEST_ISSUER).run({
      accountId: await accountIdOf(person.subject),
    });
    expect(keycloak.sessionCount(person.subject)).toBe(0);
    // A fresh sign-in after the sign-out works.
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    const fresh = await staffToken(person, { startedAt: Math.floor(Date.now() / 1000) });
    expect((await call('GET', '/v1/me', fresh)).statusCode).toBe(200);
  });

  it('ends a membership and lists memberships a page at a time (API-7)', async () => {
    const person = await member(franchiseA, 'fixed-term');
    const token = await staffToken(adminA);

    const ended = await call(
      'POST',
      `/v1/tenants/${franchiseA}/memberships/${person.membershipId}/end`,
      token,
      { reasonCode: 'contract_ended' },
    );
    expect(ended.statusCode).toBe(200);
    expect(ended.json()).toMatchObject({ status: 'ended', endedReason: 'contract_ended' });

    const first = await call('GET', `/v1/tenants/${franchiseA}/memberships?limit=2`, token);
    expect(first.statusCode).toBe(200);
    const page = first.json<{ items: { tenantId: string }[]; nextCursor: string | null }>();
    expect(page.items).toHaveLength(2);
    expect(page.items.every((item) => item.tenantId === franchiseA)).toBe(true);
    expect(page.nextCursor).not.toBeNull();
    const second = await call(
      'GET',
      `/v1/tenants/${franchiseA}/memberships?limit=2&cursor=${page.nextCursor}`,
      token,
    );
    expect(second.statusCode).toBe(200);
    const tooMany = await call('GET', `/v1/tenants/${franchiseA}/memberships?limit=101`, token);
    expect(tooMany.statusCode).toBe(400);
    const endedOnly = await call(
      'GET',
      `/v1/tenants/${franchiseA}/memberships?status=ended`,
      token,
    );
    expect(
      endedOnly
        .json<{ items: { id: string; status: string }[] }>()
        .items.every((item) => item.status === 'ended'),
    ).toBe(true);
  });

  it('shows staff names only to the tenant’s own staff administrators, never in logs (M2-4, OPS-05, SEC-08)', async () => {
    const person = await member(franchiseA, 'named');
    const listOf = async (token: string) =>
      (await call('GET', `/v1/tenants/${franchiseA}/memberships?limit=100`, token)).json<{
        items: { personId: string; displayName: string | null }[];
      }>().items;

    const own = await listOf(await staffToken(adminA));
    expect(own.find((item) => item.personId === person.personId)?.displayName).toBe('Alex Example');
    const one = await call(
      'GET',
      `/v1/tenants/${franchiseA}/memberships/${person.membershipId}`,
      await staffToken(adminA),
    );
    expect(one.json()).toMatchObject({ displayName: 'Alex Example' });
    // Another tenant's administrator: 404.
    const foreign = await call(
      'GET',
      `/v1/tenants/${franchiseA}/memberships/${person.membershipId}`,
      await staffToken(adminB),
    );
    expect(foreign.statusCode).toBe(404);
    // HQ's staff administrator manages the franchise's staff through the
    // inherited code but is not its staff: no names.
    const hq = await listOf(await staffToken(otherStaffAdmin, { securityKey: true }));
    expect(hq.length).toBeGreaterThan(0);
    expect(hq.every((item) => item.displayName === null)).toBe(true);
    // Not even once they also hold a role-less membership of the franchise:
    // the code must come from a grant on the franchise itself.
    await joinTenant(api, await operatorContext(), api, keyStore, namesHqAdmin, franchiseA);
    const joined = await listOf(await staffToken(namesHqAdmin, { securityKey: true }));
    expect(joined.every((item) => item.displayName === null)).toBe(true);
    // A member without the code: no list at all.
    const plain = await call(
      'GET',
      `/v1/tenants/${franchiseA}/memberships`,
      await staffToken(person),
    );
    expect(plain.statusCode).toBe(403);
    expect(logChunks.join('')).not.toContain('Alex Example');
  });

  it('refuses a body field that would set the person, the tenant or a status (API-1)', async () => {
    const response = await call(
      'POST',
      `/v1/tenants/${franchiseA}/staff`,
      await staffToken(adminA),
      {
        kind: 'staff',
        givenName: 'Example',
        familyName: 'Staff',
        email: fakeEmail('extra'),
        tenantId: franchiseB,
      },
    );

    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ code: 'validation_failed' });
    // Nothing was created in franchise B.
    const rows = await withTransactionContext(
      api.writer,
      staffContext(adminB.personId, [franchiseB]),
      (tx) =>
        tx.execute<{ count: number }>(
          sql`SELECT count(*)::int AS count FROM core.memberships
               WHERE tenant_id = ${franchiseB}::uuid AND origin = 'new_person'`,
        ),
    );
    expect(rows.rows[0]?.count).toBe(0);
  });
  describe('two-person removal of HQ privileged holders (Milestone 1 task 4)', () => {
    const HQ_STEP_UP = { securityKey: true } as const;

    it('answers 404 to a franchise administrator on every removal route (TEN-01)', async () => {
      // A fresh security-key sign-in, so the approval's step-up (checked by
      // the sign-in guard first) passes and only the HQ object refuses.
      const token = await staffToken(adminA, HQ_STEP_UP);
      const someone = randomUUID();
      const routes: [method: 'GET' | 'POST', url: string, body?: unknown][] = [
        [
          'POST',
          '/v1/privileged-removals',
          { personId: removalTargets[0]!.personId, reasonCode: 'probe' },
        ],
        ['GET', '/v1/privileged-removals'],
        ['GET', `/v1/privileged-removals/${someone}`],
        ['POST', `/v1/privileged-removals/${someone}/approve`],
        ['POST', `/v1/privileged-removals/${someone}/reject`],
      ];
      for (const [method, url, body] of routes) {
        const response = await call(method, url, token, body);
        expect({ url, status: response.statusCode }).toEqual({ url, status: 404 });
      }
    });

    it('signs the target out on request and approves only with a fresh security-key sign-in', async () => {
      const target = removalTargets[0]!;
      const targetToken = await staffToken(target, HQ_STEP_UP);
      expect((await call('GET', '/v1/me', targetToken)).statusCode).toBe(200);
      const key = `removal-${randomUUID()}`;
      const body = { personId: target.personId, reasonCode: 'suspected_takeover' };
      // Asking needs a fresh second-factor sign-in too (review S1).
      const staleAsk = await call(
        'POST',
        '/v1/privileged-removals',
        await staffToken(seeded.operator, { ...HQ_STEP_UP, stale: true }),
        body,
      );
      expect(staleAsk.statusCode).toBe(401);
      expect((await call('GET', '/v1/me', targetToken)).statusCode).toBe(200);

      const requested = await call(
        'POST',
        '/v1/privileged-removals',
        await staffToken(seeded.operator, HQ_STEP_UP),
        body,
        key,
      );
      expect(requested.statusCode).toBe(201);
      const removal = requested.json<{ id: string; status: string; requestedBy: string }>();
      expect(removal).toMatchObject({
        status: 'pending',
        requestedBy: seeded.operator.personId,
      });
      // Signed out at once, before any approval (IDN-4).
      expect((await call('GET', '/v1/me', targetToken)).statusCode).toBe(401);
      // A retry with the same key replays the answer; nothing new happens.
      const replay = await call(
        'POST',
        '/v1/privileged-removals',
        await staffToken(seeded.operator, HQ_STEP_UP),
        body,
        key,
      );
      expect(replay.statusCode).toBe(201);
      expect(replay.json<{ id: string }>().id).toBe(removal.id);

      const approveUrl = `/v1/privileged-removals/${removal.id}/approve`;
      // Refusing needs the same fresh security-key sign-in (review S2).
      const staleReject = await call(
        'POST',
        `/v1/privileged-removals/${removal.id}/reject`,
        await staffToken(privacyOfficer, { ...HQ_STEP_UP, stale: true }),
      );
      expect(staleReject.statusCode).toBe(401);
      // A one-time code is not enough, nor a security key used an hour ago.
      for (const options of [{}, { ...HQ_STEP_UP, stale: true }]) {
        const refused = await call('POST', approveUrl, await staffToken(privacyOfficer, options));
        expect(refused.statusCode).toBe(401);
        expect(refused.headers['www-authenticate']).toContain('insufficient_user_authentication');
      }
      const still = await call(
        'GET',
        `/v1/privileged-removals/${removal.id}`,
        await staffToken(privacyOfficer, HQ_STEP_UP),
      );
      expect(still.json()).toMatchObject({ status: 'pending' });
      // The requester holds no approving role: the route itself refuses.
      expect(
        (await call('POST', approveUrl, await staffToken(seeded.operator, HQ_STEP_UP))).statusCode,
      ).toBe(403);

      const approved = await call('POST', approveUrl, await staffToken(privacyOfficer, HQ_STEP_UP));
      expect(approved.statusCode).toBe(200);
      expect(approved.json()).toMatchObject({
        status: 'approved',
        decidedBy: privacyOfficer.personId,
      });
      // A new sign-in does not help: the account is locked.
      expect((await call('GET', '/v1/me', await staffToken(target, HQ_STEP_UP))).statusCode).toBe(
        401,
      );
      const again = await call('POST', approveUrl, await staffToken(privacyOfficer, HQ_STEP_UP));
      expect(again.statusCode).toBe(409);
      expect(again.json()).toMatchObject({ code: 'identity.removal_not_pending' });
    });

    it('refuses a removal and lists the requests a page at a time', async () => {
      const target = removalTargets[1]!;
      const officer = await staffToken(privacyOfficer, HQ_STEP_UP);
      // Two requests, each refused, so this test owns two rows (a requester
      // waits 24 hours before asking about the same person again).
      const ids: string[] = [];
      for (const person of [target, removalTargets[2]!]) {
        const requested = await call(
          'POST',
          '/v1/privileged-removals',
          await staffToken(seeded.operator, HQ_STEP_UP),
          { personId: person.personId, reasonCode: 'left_hq' },
        );
        expect(requested.statusCode).toBe(201);
        const removalId = requested.json<{ id: string }>().id;
        const rejected = await call('POST', `/v1/privileged-removals/${removalId}/reject`, officer);
        expect(rejected.statusCode).toBe(200);
        expect(rejected.json()).toMatchObject({
          status: 'rejected',
          decidedBy: privacyOfficer.personId,
        });
        ids.push(removalId);
      }

      const listed: string[] = [];
      let cursor: string | null = null;
      do {
        const response = await call(
          'GET',
          `/v1/privileged-removals?limit=1${cursor === null ? '' : `&cursor=${cursor}`}`,
          officer,
        );
        expect(response.statusCode).toBe(200);
        const page = response.json<{ items: { id: string }[]; nextCursor: string | null }>();
        expect(page.items.length).toBeLessThanOrEqual(1);
        listed.push(...page.items.map((item) => item.id));
        cursor = page.nextCursor;
      } while (cursor !== null);
      expect(listed.filter((id) => ids.includes(id))).toEqual(ids);
    });

    it('lets a requester read only their own requests, by id and in the list (round 2)', async () => {
      const operator = await staffToken(seeded.operator, HQ_STEP_UP);
      const officer = await staffToken(privacyOfficer, HQ_STEP_UP);
      const others = await call(
        'POST',
        '/v1/privileged-removals',
        await staffToken(otherStaffAdmin, HQ_STEP_UP),
        { personId: removalTargets[1]!.personId, reasonCode: 'left_hq' },
      );
      expect(others.statusCode).toBe(201);
      const othersId = others.json<{ id: string }>().id;
      const mine = await call('POST', '/v1/privileged-removals', operator, {
        personId: removalTargets[3]!.personId,
        reasonCode: 'role_changed',
      });
      expect(mine.statusCode).toBe(201);
      const mineId = mine.json<{ id: string; requestedBy: string }>().id;

      const own = await call('GET', `/v1/privileged-removals/${mineId}`, operator);
      expect(own.statusCode).toBe(200);
      expect(own.json()).toMatchObject({ id: mineId, requestedBy: seeded.operator.personId });
      expect((await call('GET', `/v1/privileged-removals/${othersId}`, operator)).statusCode).toBe(
        404,
      );
      const listed = await call('GET', '/v1/privileged-removals?limit=100', operator);
      expect(listed.statusCode).toBe(200);
      const rows = listed.json<{ items: { id: string; requestedBy: string }[] }>().items;
      expect(rows.map((row) => row.id)).toContain(mineId);
      expect(rows.every((row) => row.requestedBy === seeded.operator.personId)).toBe(true);
      // An approver sees both.
      const all = await call('GET', '/v1/privileged-removals?limit=100', officer);
      expect(all.json<{ items: { id: string }[] }>().items.map((row) => row.id)).toEqual(
        expect.arrayContaining([mineId, othersId]),
      );
      for (const id of [mineId, othersId]) {
        expect(
          (await call('POST', `/v1/privileged-removals/${id}/reject`, officer)).statusCode,
        ).toBe(200);
      }
    });

    it('confirms the suspension of a suspected approver only with a fresh security key, once (round 3)', async () => {
      const requested = await call(
        'POST',
        '/v1/privileged-removals',
        await staffToken(otherStaffAdmin, HQ_STEP_UP),
        { personId: removalTargets[4]!.personId, reasonCode: 'suspected_takeover' },
      );
      expect(requested.statusCode).toBe(201);
      expect(requested.json()).toMatchObject({
        suspensionNeedsConfirmation: true,
        suspensionConfirmedBy: null,
      });
      const id = requested.json<{ id: string }>().id;
      const url = `/v1/privileged-removals/${id}/confirm-suspension`;

      // A one-time code, or a security key used an hour ago, is refused.
      for (const options of [{}, { ...HQ_STEP_UP, stale: true }]) {
        const refused = await call('POST', url, await staffToken(privacyOfficer, options));
        expect(refused.statusCode).toBe(401);
      }
      // A staff administrator holds no approving role.
      expect(
        (await call('POST', url, await staffToken(otherStaffAdmin, HQ_STEP_UP))).statusCode,
      ).toBe(403);

      const key = `confirm-${randomUUID()}`;
      const confirmed = await call(
        'POST',
        url,
        await staffToken(privacyOfficer, HQ_STEP_UP),
        undefined,
        key,
      );
      expect(confirmed.statusCode).toBe(200);
      expect(confirmed.json()).toMatchObject({
        id,
        suspensionConfirmedBy: privacyOfficer.personId,
      });
      const replay = await call(
        'POST',
        url,
        await staffToken(privacyOfficer, HQ_STEP_UP),
        undefined,
        key,
      );
      expect(replay.statusCode).toBe(200);
      expect(replay.json()).toEqual(confirmed.json());

      const again = await call('POST', url, await staffToken(privacyOfficer, HQ_STEP_UP));
      expect(again.statusCode).toBe(409);
      expect(again.json()).toMatchObject({ code: 'identity.removal_suspension_not_pending' });
      // The problem never echoes the database message.
      expect(again.body).not.toContain('waits for confirmation');
      expect(again.body).not.toContain('core.');

      const rejected = await call(
        'POST',
        `/v1/privileged-removals/${id}/reject`,
        await staffToken(privacyOfficer, HQ_STEP_UP),
      );
      expect(rejected.statusCode).toBe(200);
    });

    it('refuses a body field that would set the requester, a status or the tenant (API-1)', async () => {
      for (const extra of [
        { requestedBy: privacyOfficer.personId },
        { status: 'approved' },
        { tenantId: HQ_TENANT_ID },
      ]) {
        const response = await call(
          'POST',
          '/v1/privileged-removals',
          await staffToken(seeded.operator, HQ_STEP_UP),
          { personId: removalTargets[1]!.personId, reasonCode: 'left_hq', ...extra },
        );
        expect(response.statusCode).toBe(400);
      }
    });
  });

  describe('HQ emergency access review and export approvals (Milestone 1 task 57)', () => {
    const HQ_STEP_UP = { securityKey: true } as const;

    /**
     * Opens the review of a break-glass grant that ended an hour ago, its
     * second approver auditorB. The past window is written with the
     * role-grant guards off (test-only, this scratch copy).
     */
    async function endedBreakGlassReview(): Promise<string> {
      const grantee = await member(franchiseA, 'responder');
      const owner = await connect(MIGRATOR_ROLE, DB);
      let grantId: string;
      try {
        await owner.query('BEGIN');
        await owner.query('ALTER TABLE core.role_grants DISABLE TRIGGER role_grants_guard');
        await owner.query('ALTER TABLE core.role_grants DISABLE TRIGGER role_grants_catalog_guard');
        await owner.query('SET ROLE fn_core_grants');
        const { rows } = await owner.query<{ id: string }>(
          `INSERT INTO core.role_grants (tenant_id, membership_id, role_id, valid_from, valid_to,
                                         requested_by, kind, purpose, status, approved_by,
                                         approved_at, second_approver_id)
           SELECT $1, $2, r.id, now() - interval '2 hours', now() - interval '1 hour', $3,
                  'break_glass', 'Example incident response', 'approved', $4,
                  now() - interval '2 hours', $5
             FROM core.roles r WHERE r.code = 'counsellor'
           RETURNING id::text`,
          [
            franchiseA,
            grantee.membershipId,
            seeded.runbookA.personId,
            seeded.runbookB.personId,
            auditorB.personId,
          ],
        );
        grantId = rows[0]!.id;
        await owner.query('RESET ROLE');
        await owner.query('ALTER TABLE core.role_grants ENABLE TRIGGER role_grants_guard');
        await owner.query('ALTER TABLE core.role_grants ENABLE TRIGGER role_grants_catalog_guard');
        await owner.query('COMMIT');
      } catch (error) {
        await owner.query('ROLLBACK');
        throw error;
      } finally {
        await owner.end();
      }
      const workerClient = await connect('app_worker', DB);
      try {
        await workerClient.query('SELECT * FROM core.open_break_glass_reviews(1000)');
      } finally {
        await workerClient.end();
      }
      return asOwnerRole(DB, 'fn_core_identity', async (client) => {
        const { rows } = await client.query<{ id: string }>(
          'SELECT id::text FROM core.break_glass_reviews WHERE grant_id = $1',
          [grantId],
        );
        return rows[0]!.id;
      });
    }

    async function financeExport(subjectCount = 10): Promise<string> {
      const access = await loadCallerAccess(api.writer, financeOfficer.personId);
      return withTransactionContext(
        api.writer,
        staffContext(financeOfficer.personId, access.tenantIds),
        (tx) =>
          requestDataExport(tx, {
            tenantId: HQ_TENANT_ID,
            kind: 'finance_report',
            purposeCode: 'monthly_report',
            subjectCount,
            tenantCount: 1,
            rowCount: subjectCount,
            containsPersonalData: true,
          }),
      );
    }

    it('answers 404 to a franchise administrator on every route (TEN-01)', async () => {
      const token = await staffToken(adminA, HQ_STEP_UP);
      const someone = randomUUID();
      const routes: [method: 'GET' | 'POST', url: string, body?: unknown][] = [
        ['GET', '/v1/break-glass-reviews'],
        ['GET', `/v1/break-glass-reviews/${someone}`],
        ['POST', `/v1/break-glass-reviews/${someone}/record`, { outcome: 'justified' }],
        ['GET', '/v1/data-exports'],
        ['GET', `/v1/data-exports/${someone}`],
        ['POST', `/v1/data-exports/${someone}/approve`],
        ['POST', `/v1/data-exports/${someone}/reject`],
      ];
      for (const [method, url, body] of routes) {
        const response = await call(method, url, token, body);
        expect({ url, status: response.statusCode }).toEqual({ url, status: 404 });
      }
    });

    it('records a review only with a fresh security key, by an independent auditor, once (TEN-05)', async () => {
      const reviewId = await endedBreakGlassReview();
      const url = `/v1/break-glass-reviews/${reviewId}/record`;
      const body = { outcome: 'not_justified', findingCode: 'purpose_exceeded' };

      for (const options of [{}, { ...HQ_STEP_UP, stale: true }]) {
        const refused = await call('POST', url, await staffToken(auditorA, options), body);
        expect(refused.statusCode).toBe(401);
      }
      // The grant's second approver holds security_auditor but never reviews it.
      const approver = await call('POST', url, await staffToken(auditorB, HQ_STEP_UP), body);
      expect(approver.statusCode).toBe(403);
      expect(approver.json()).toMatchObject({ code: 'identity.review_by_approver' });
      // Nor does someone without the review permission.
      expect(
        (await call('POST', url, await staffToken(privacyOfficer, HQ_STEP_UP), body)).statusCode,
      ).toBe(403);

      const key = `review-${randomUUID()}`;
      const recorded = await call('POST', url, await staffToken(auditorA, HQ_STEP_UP), body, key);
      expect(recorded.statusCode).toBe(200);
      expect(recorded.json()).toMatchObject({
        id: reviewId,
        status: 'reviewed',
        outcome: 'not_justified',
        reviewedBy: auditorA.personId,
        purpose: 'Example incident response',
      });
      const replay = await call('POST', url, await staffToken(auditorA, HQ_STEP_UP), body, key);
      expect(replay.statusCode).toBe(200);
      expect(replay.json()).toMatchObject({ id: reviewId, reviewedBy: auditorA.personId });
      const again = await call('POST', url, await staffToken(auditorA, HQ_STEP_UP), body);
      expect(again.statusCode).toBe(409);
      expect(again.json()).toMatchObject({ code: 'identity.review_not_pending' });
      // A finding code is required when the use was not justified (API-1).
      expect(
        (
          await call('POST', url, await staffToken(auditorA, HQ_STEP_UP), {
            outcome: 'not_justified',
          })
        ).statusCode,
      ).toBe(400);
    });

    it('lists reviews by status a page at a time', async () => {
      await endedBreakGlassReview();
      await endedBreakGlassReview();
      const token = await staffToken(auditorA, HQ_STEP_UP);
      const first = await call('GET', '/v1/break-glass-reviews?status=pending&limit=1', token);
      expect(first.statusCode).toBe(200);
      const page = first.json<{ items: { status: string }[]; nextCursor: string | null }>();
      expect(page.items).toHaveLength(1);
      expect(page.items[0]!.status).toBe('pending');
      expect(page.nextCursor).not.toBeNull();
    });

    it('approves an export only as a second person with a fresh security key, once (TEN-05)', async () => {
      const exportId = await financeExport(501);
      const approveUrl = `/v1/data-exports/${exportId}/approve`;

      for (const options of [{}, { ...HQ_STEP_UP, stale: true }]) {
        const refused = await call('POST', approveUrl, await staffToken(privacyOfficer, options));
        expect(refused.statusCode).toBe(401);
      }
      // The requester holds no approving role: the route itself refuses.
      expect(
        (await call('POST', approveUrl, await staffToken(financeOfficer, HQ_STEP_UP))).statusCode,
      ).toBe(403);
      const read = await call(
        'GET',
        `/v1/data-exports/${exportId}`,
        await staffToken(privacyOfficer, HQ_STEP_UP),
      );
      expect(read.json()).toMatchObject({ status: 'requested', isBulk: true, subjectCount: 501 });

      const key = `export-${randomUUID()}`;
      const approved = await call(
        'POST',
        approveUrl,
        await staffToken(privacyOfficer, HQ_STEP_UP),
        undefined,
        key,
      );
      expect(approved.statusCode).toBe(200);
      expect(approved.json()).toMatchObject({
        status: 'approved',
        decidedBy: privacyOfficer.personId,
      });
      const replay = await call(
        'POST',
        approveUrl,
        await staffToken(privacyOfficer, HQ_STEP_UP),
        undefined,
        key,
      );
      expect(replay.statusCode).toBe(200);
      const again = await call(
        'POST',
        `/v1/data-exports/${exportId}/reject`,
        await staffToken(auditorA, HQ_STEP_UP),
      );
      expect(again.statusCode).toBe(409);
      expect(again.json()).toMatchObject({ code: 'identity.export_not_pending' });
    });

    it('rejects an export and lists exports a page at a time', async () => {
      const exportId = await financeExport();
      await financeExport();
      const rejected = await call(
        'POST',
        `/v1/data-exports/${exportId}/reject`,
        await staffToken(auditorA, HQ_STEP_UP),
      );
      expect(rejected.statusCode).toBe(200);
      expect(rejected.json()).toMatchObject({ status: 'rejected', decidedBy: auditorA.personId });

      const first = await call(
        'GET',
        '/v1/data-exports?limit=1',
        await staffToken(auditorA, HQ_STEP_UP),
      );
      const page = first.json<{ items: unknown[]; nextCursor: string | null }>();
      expect(page.items).toHaveLength(1);
      expect(page.nextCursor).not.toBeNull();
    });
  });
});
