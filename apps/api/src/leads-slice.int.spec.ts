import 'reflect-metadata';
import { createServer, type Server } from 'node:http';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { Test } from '@nestjs/testing';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { sql } from 'drizzle-orm';
import { AppModule } from './app.module.js';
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
import { publishedCatalogEntry } from './platform/db/testing/catalog-fixtures.js';
import { createTestClients, databaseInfo } from './platform/db/testing/test-database.js';
import { valkeyApiInfo } from './platform/jobs/testing/valkey-container.js';
import { LocalKeyStore } from './platform/key-store/testing/local-key-store.js';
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
import { lifecycleReadyFor } from './platform/db/testing/onboarding-fixtures.js';

// The lead and lead-dispute routes end to end (Milestone 1 task 23; OPS-02;
// SEC-02, TEN-01; threat model API-1, API-2). The real application against
// real PostgreSQL, OpenFGA and Valkey:
//
// - a counsellor adds and reads their own franchise's lead;
// - every lead route of another franchise answers 404, and another
//   franchise's lead id under the caller's own path answers 404 too;
// - a staff role without `admissions.lead.manage` is refused;
// - the HQ dispute queue is refused to a franchise counsellor and to an HQ
//   role without `admissions.lead_dispute.decide`, and open to the HQ
//   admissions officer.

const DB = 'scratch_leads_api';
const WEB = 'http://localhost:3100';
/** The fixture notice for contacting leads (refdata/fixtures/privacy.json). */
const LEAD_NOTICE = '019b2a03-0000-7000-8000-000000000202';
/** A valid first-contact body for the cross-tenant probes. */
const CONTACT = { method: 'phone', contactedAt: '2026-12-01T00:00:00Z' };

type Member = FakePerson & { readonly subject: string };

describe('lead routes (Milestone 1 task 23)', () => {
  const keyStore = new LocalKeyStore({ nodeEnv: 'test' });
  let fga: StartedOpenFga;
  let jwksServer: Server;
  let tokens: TokenFactory;
  let app: NestFastifyApplication;
  let api: DatabaseClients;
  let worker: DatabaseClients;
  let seeded: SeededOperator;
  let privacyOfficer: Member;
  let franchiseA: string;
  let franchiseB: string;
  let counsellorA: Member;
  let counsellorB: Member;
  let adminA: Member;
  let officer: Member;
  /** An HQ role without admissions.lead_dispute.decide (not privileged). */
  let reviewer: Member;
  let directorB: Member;
  let directorC: Member;

  function staffToken(person: Member) {
    const now = Math.floor(Date.now() / 1000);
    return tokens.person({
      claims: {
        sub: person.subject,
        azp: 'ivu-staff',
        sid: randomUUID(),
        acr: 'mfa',
        amr: ['pwd', 'otp'],
        iat: now - 5,
        auth_time: now - 10,
        exp: now + 240,
      },
    });
  }

  async function call(method: 'GET' | 'POST', url: string, person: Member, body?: unknown) {
    return app.inject({
      method,
      url,
      headers: {
        authorization: `Bearer ${await staffToken(person)}`,
        ...(method === 'POST' ? { 'idempotency-key': randomUUID() } : {}),
      },
      ...(body === undefined ? {} : { payload: body as object }),
    });
  }

  async function hqHolder(roleCode: string, label: string): Promise<Member> {
    const person = (await registerFakePerson(api, keyStore, fakeEmail(label))) as Member;
    const membershipId = randomUUID();
    await asOwnerRole(DB, 'fn_core_memberships', (client) =>
      client.query(
        `INSERT INTO core.memberships (tenant_id, id, person_id, kind, origin, valid_from)
         VALUES ($1, $2, $3, 'staff', 'seed', now())`,
        [HQ_TENANT_ID, membershipId, person.personId],
      ),
    );
    await bootstrapGrant(DB, {
      tenantId: HQ_TENANT_ID,
      membershipId,
      roleCode,
      requestedBy: seeded.runbookA.personId,
      approvedBy: seeded.runbookB.personId,
      ...(roleCode === 'franchise_director' ? { secondApprovedBy: privacyOfficer.personId } : {}),
    });
    return person;
  }

  async function member(tenantId: string, roleCode: string, label: string): Promise<Member> {
    const person = (await registerFakePerson(api, keyStore, fakeEmail(label))) as Member;
    const access = await loadCallerAccess(api.writer, seeded.operator.personId);
    const membershipId = await joinTenant(
      api,
      staffContext(seeded.operator.personId, access.tenantIds),
      api,
      keyStore,
      person,
      tenantId,
    );
    await bootstrapGrant(DB, {
      tenantId,
      membershipId,
      roleCode,
      requestedBy: seeded.runbookA.personId,
      approvedBy: seeded.runbookB.personId,
    });
    return person;
  }

  /** An active franchise, moved there through the lifecycle functions. */
  async function activeFranchise(name: string): Promise<string> {
    const tenantId = await createNetworkTenant(DB, 'franchise', HQ_TENANT_ID, name);
    // Every franchise precondition of contracting and activation (task 21).
    await lifecycleReadyFor(DB, tenantId);
    for (const step of ['contracted', 'onboarding', 'active']) {
      const access = await loadCallerAccess(api.writer, directorC.personId);
      const result = await withTransactionContext(
        api.writer,
        staffContext(directorC.personId, access.tenantIds),
        (tx) =>
          tx.execute<{ id: string }>(
            sql`SELECT core.set_tenant_status(${tenantId}::uuid, ${step}, 'setup_step',
                                              'Example reason text')::text AS id`,
          ),
      );
      if (step === 'active') {
        const approver = await loadCallerAccess(api.writer, directorB.personId);
        await withTransactionContext(
          api.writer,
          staffContext(directorB.personId, approver.tenantIds),
          (tx) =>
            tx.execute(sql`SELECT core.approve_tenant_status_change(${result.rows[0]!.id}::uuid)`),
        );
      }
    }
    return tenantId;
  }

  /** The published catalog entry of each franchise, which its leads name (task 22). */
  const entries = new Map<string, string>();

  function newLead(email: string, tenantId = franchiseA) {
    return {
      givenName: 'Example',
      familyName: 'Lead',
      email,
      catalogEntryId: entries.get(tenantId) ?? randomUUID(),
      campaignSource: 'spring_fair_2027',
      consent: { noticeVersionId: LEAD_NOTICE, method: 'paper' },
    };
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
    seeded = await seedOperator(DB, api, keyStore);
    privacyOfficer = await hqHolder('privacy_officer', 'privacy');
    directorB = await hqHolder('franchise_director', 'director-b');
    directorC = await hqHolder('franchise_director', 'director-c');
    officer = await hqHolder('admissions_officer', 'admissions-officer');
    reviewer = await hqHolder('due_diligence_reviewer', 'reviewer');
    franchiseA = await activeFranchise('Example Franchise A');
    franchiseB = await activeFranchise('Example Franchise B');
    for (const tenantId of [franchiseA, franchiseB]) {
      entries.set(tenantId, await publishedCatalogEntry(DB, tenantId));
    }
    counsellorA = await member(franchiseA, 'counsellor', 'counsellor-a');
    counsellorB = await member(franchiseB, 'counsellor', 'counsellor-b');
    adminA = await member(franchiseA, 'franchise_admin', 'admin-a');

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
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule.forRoot(config, { keyStore, alert: () => undefined })],
    }).compile();
    app = moduleRef.createNestApplication<NestFastifyApplication>(createFastifyAdapter(), {
      logger: false,
    });
    configureApiApp(app, { corsAllowedOrigins: config.CORS_ALLOWED_ORIGINS ?? [] });
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  }, 240_000);

  afterAll(async () => {
    await app?.close();
    await Promise.all([api?.close(), worker?.close()]);
    await new Promise((resolve) => jwksServer?.close(resolve));
  });

  it('lets a counsellor add, step and read their own lead, without the email in the answer (OPS-02)', async () => {
    const email = fakeEmail('route-lead');
    const created = await call(
      'POST',
      `/v1/tenants/${franchiseA}/leads`,
      counsellorA,
      newLead(email),
    );
    expect(created.statusCode).toBe(201);
    expect(created.headers['cache-control']).toBe('no-store');
    const lead = created.json<{ id: string; status: string }>();
    expect(lead.status).toBe('new');
    expect(created.body).not.toContain(email);

    const contacted = await call(
      'POST',
      `/v1/tenants/${franchiseA}/leads/${lead.id}/contacted`,
      counsellorA,
      {
        method: 'phone',
        contactedAt: new Date(
          new Date(created.json<{ createdAt: string }>().createdAt).getTime() + 1,
        ).toISOString(),
      },
    );
    expect(contacted.json()).toMatchObject({ status: 'contacted' });
    const read = await call('GET', `/v1/tenants/${franchiseA}/leads/${lead.id}`, counsellorA);
    expect(read.statusCode).toBe(200);
    const form = await call('GET', `/v1/tenants/${franchiseA}/leads/form`, counsellorA);
    expect(form.json()).toMatchObject({ notice: { noticeVersionId: LEAD_NOTICE } });
  });

  it("answers 404 on every lead route of another franchise and for its ids under the caller's path (TEN-01, API-2)", async () => {
    const other = await call(
      'POST',
      `/v1/tenants/${franchiseB}/leads`,
      counsellorB,
      newLead(fakeEmail('route-b'), franchiseB),
    );
    const otherId = other.json<{ id: string }>().id;
    const routes: ['GET' | 'POST', string, unknown?][] = [
      ['GET', `/v1/tenants/${franchiseB}/leads`],
      ['GET', `/v1/tenants/${franchiseB}/leads/form`],
      ['GET', `/v1/tenants/${franchiseB}/leads/${otherId}`],
      ['POST', `/v1/tenants/${franchiseB}/leads`, newLead(fakeEmail('route-cross'), franchiseB)],
      ['POST', `/v1/tenants/${franchiseB}/leads/${otherId}/contacted`, CONTACT],
      ['POST', `/v1/tenants/${franchiseB}/leads/${otherId}/qualified`],
      ['POST', `/v1/tenants/${franchiseB}/leads/${otherId}/lost`],
      ['POST', `/v1/tenants/${franchiseB}/leads/${otherId}/check-duplicate`],
      ['GET', `/v1/tenants/${franchiseA}/leads/${otherId}`],
      ['POST', `/v1/tenants/${franchiseA}/leads/${otherId}/contacted`, CONTACT],
      ['POST', `/v1/tenants/${franchiseA}/leads/${otherId}/check-duplicate`],
    ];
    for (const [method, url, body] of routes) {
      const response = await call(method, url, counsellorA, body);
      expect({ method, url, status: response.statusCode }).toEqual({ method, url, status: 404 });
    }
  });

  it('refuses a staff role without admissions.lead.manage (SEC-02)', async () => {
    const response = await call('GET', `/v1/tenants/${franchiseA}/leads`, adminA);
    expect(response.statusCode).toBe(403);
  });

  it('refuses body fields the server sets, such as the tenant or the consent purpose (API-1)', async () => {
    const response = await call('POST', `/v1/tenants/${franchiseA}/leads`, counsellorA, {
      ...newLead(fakeEmail('route-extra')),
      consent: { noticeVersionId: LEAD_NOTICE, method: 'paper', purposeCode: 'marketing' },
    });
    expect(response.statusCode).toBe(400);
  });

  it('keeps the HQ dispute queue to the HQ admissions officer', async () => {
    const queue = await call('GET', '/v1/lead-disputes', officer);
    expect(queue.statusCode).toBe(200);
    // A franchise counsellor and an HQ role without the permission.
    for (const person of [counsellorA, reviewer]) {
      const list = await call('GET', '/v1/lead-disputes', person);
      expect([403, 404]).toContain(list.statusCode);
      const decide = await call('POST', `/v1/lead-disputes/${randomUUID()}/decision`, person, {
        decision: 'both_keep',
      });
      expect([403, 404]).toContain(decide.statusCode);
    }
    const missing = await call('POST', `/v1/lead-disputes/${randomUUID()}/decision`, officer, {
      decision: 'both_keep',
    });
    expect(missing.statusCode).toBe(404);
  });
});
