import 'reflect-metadata';
import { createServer, type Server } from 'node:http';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { Test } from '@nestjs/testing';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { AppModule } from './app.module.js';
import {
  openAccountingPeriod,
  openLedgerAccount,
  postJournalEntry,
} from './modules/finance/index.js';
import { TEST_ISSUER, TokenFactory } from './platform/auth/testing/token-factory.js';
import {
  createTestStore,
  startOpenFga,
  type StartedOpenFga,
} from './platform/authz/testing/openfga-container.js';
import {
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

// The ledger read routes end to end (Milestone 1 task 17; CMS-FIN-02;
// SEC-02, TEN-01; threat model API-1, API-2). The real application against
// real PostgreSQL, OpenFGA and Valkey:
//
// - a finance officer reads their own book: accounts with balances, entries
//   with lines in minor units as strings, and periods;
// - every ledger route of another tenant answers 404, and another tenant's
//   ids under the caller's own path answer 404 too (the cross-tenant
//   negative test of each new endpoint);
// - a role without `finance.ledger.read` is refused.

const DB = 'scratch_finance_api';
const WEB = 'http://localhost:3100';

type Member = FakePerson & { readonly subject: string; readonly membershipId: string };

interface SeededBook {
  readonly cash: string;
  readonly revenue: string;
  readonly periodId: string;
  readonly entryId: string;
}

describe('ledger read routes (Milestone 1 task 17)', () => {
  const keyStore = new LocalKeyStore({ nodeEnv: 'test' });
  let fga: StartedOpenFga;
  let jwksServer: Server;
  let tokens: TokenFactory;
  let app: NestFastifyApplication;
  let api: DatabaseClients;
  let worker: DatabaseClients;
  let seeded: SeededOperator;
  let franchiseA: string;
  let franchiseB: string;
  let officerA: Member;
  let officerB: Member;
  let adminA: Member;
  let bookA: SeededBook;
  let bookB: SeededBook;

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

  async function get(url: string, token: string) {
    return app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${token}` } });
  }

  async function member(tenantId: string, roleCode: string, label: string): Promise<Member> {
    const person = (await registerFakePerson(api, keyStore, fakeEmail(label))) as FakePerson & {
      subject: string;
    };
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
    return { ...person, membershipId };
  }

  /** A small fake book: two accounts, December's period and one entry of 1,250.00. */
  async function seedBook(tenantId: string, poster: string): Promise<SeededBook> {
    return withTransactionContext(api.writer, staffContext(poster, [tenantId]), async (tx) => {
      const cash = await openLedgerAccount(tx, {
        tenantId,
        code: 'cash',
        name: 'Example cash',
        type: 'asset',
        currency: 'XTS',
        normalSide: 'debit',
      });
      const revenue = await openLedgerAccount(tx, {
        tenantId,
        code: 'tuition_revenue',
        name: 'Example tuition revenue',
        type: 'income',
        currency: 'XTS',
        normalSide: 'credit',
      });
      const periodId = await openAccountingPeriod(tx, {
        tenantId,
        periodStart: '2026-12-01',
        periodEnd: '2026-12-31',
      });
      const posted = await postJournalEntry(tx, {
        tenantId,
        idempotencyKey: `seed-${randomUUID()}`,
        effectiveOn: '2026-12-10',
        kind: 'payment',
        description: 'Example tuition payment',
        lines: [
          { accountId: cash, currency: 'XTS', amountMinor: 125_000n, memoCode: 'tuition' },
          { accountId: revenue, currency: 'XTS', amountMinor: -125_000n },
        ],
      });
      return { cash, revenue, periodId, entryId: posted.entryId };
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

    await seedTestCountry(DB);
    api = createTestClients('app_api', DB);
    worker = createTestClients('app_worker', DB);
    seeded = await seedOperator(DB, api, keyStore);
    franchiseA = await createNetworkTenant(DB, 'franchise', HQ_TENANT_ID, 'Example Franchise A');
    franchiseB = await createNetworkTenant(DB, 'franchise', HQ_TENANT_ID, 'Example Franchise B');
    officerA = await member(franchiseA, 'finance_officer', 'finance-a');
    officerB = await member(franchiseB, 'finance_officer', 'finance-b');
    adminA = await member(franchiseA, 'franchise_admin', 'admin-a');
    bookA = await seedBook(franchiseA, officerA.personId);
    bookB = await seedBook(franchiseB, officerB.personId);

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
      ACCOUNTING_EXPORT_PROVIDER: 'csv-fake',
    });
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule.forRoot(config, { keyStore })],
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

  it('lets a finance officer read their book in exact minor units (CMS-FIN-02)', async () => {
    const token = await staffToken(officerA);
    const base = `/v1/tenants/${franchiseA}/ledger`;

    const accounts = await get(`${base}/accounts`, token);
    expect(accounts.statusCode).toBe(200);
    expect(accounts.headers['cache-control']).toBe('no-store');
    const items = accounts.json<{ items: { id: string; balance: unknown }[] }>().items;
    expect(Object.fromEntries(items.map((item) => [item.id, item.balance]))).toEqual({
      [bookA.cash]: { amountMinor: '125000', currency: 'XTS' },
      [bookA.revenue]: { amountMinor: '-125000', currency: 'XTS' },
    });

    const entry = await get(`${base}/journal-entries/${bookA.entryId}`, token);
    expect(entry.statusCode).toBe(200);
    expect(entry.json()).toMatchObject({
      id: bookA.entryId,
      kind: 'payment',
      effectiveOn: '2026-12-10',
      postedByType: 'person',
      lines: [
        {
          lineNo: 1,
          accountId: bookA.cash,
          amount: { amountMinor: '125000', currency: 'XTS' },
          memoCode: 'tuition',
        },
        {
          lineNo: 2,
          accountId: bookA.revenue,
          amount: { amountMinor: '-125000', currency: 'XTS' },
          memoCode: null,
        },
      ],
    });

    const entries = await get(`${base}/journal-entries?limit=1`, token);
    expect(entries.json<{ items: { id: string }[] }>().items.map((item) => item.id)).toEqual([
      bookA.entryId,
    ]);
    const periods = await get(`${base}/periods`, token);
    expect(periods.json()).toEqual({
      items: [
        {
          id: bookA.periodId,
          periodStart: '2026-12-01',
          periodEnd: '2026-12-31',
          status: 'open',
          closedAt: null,
        },
      ],
      nextCursor: null,
    });
    expect((await get(`${base}/accounts/${bookA.cash}`, token)).json()).toMatchObject({
      code: 'cash',
      currency: 'XTS',
      balance: { amountMinor: '125000', currency: 'XTS' },
    });
  });

  it('answers 404 on every ledger route of a book outside the caller subtree (TEN-01, API-2)', async () => {
    const token = await staffToken(officerA);
    for (const tenant of [franchiseB, HQ_TENANT_ID]) {
      const base = `/v1/tenants/${tenant}/ledger`;
      for (const url of [
        `${base}/accounts`,
        `${base}/accounts/${bookB.cash}`,
        `${base}/journal-entries`,
        `${base}/journal-entries/${bookB.entryId}`,
        `${base}/periods`,
      ]) {
        const response = await get(url, token);
        expect({ url, status: response.statusCode }).toEqual({ url, status: 404 });
      }
    }
  });

  it("answers 404 for another book's ids under the caller's own path", async () => {
    const token = await staffToken(officerA);
    const base = `/v1/tenants/${franchiseA}/ledger`;
    for (const url of [
      `${base}/accounts/${bookB.cash}`,
      `${base}/journal-entries/${bookB.entryId}`,
    ]) {
      const response = await get(url, token);
      expect({ url, status: response.statusCode }).toEqual({ url, status: 404 });
    }
    // Franchise B's officer still reads their own entry.
    expect(
      (
        await get(
          `/v1/tenants/${franchiseB}/ledger/journal-entries/${bookB.entryId}`,
          await staffToken(officerB),
        )
      ).statusCode,
    ).toBe(200);
  });

  it('refuses a staff role without finance.ledger.read (SEC-02)', async () => {
    const response = await get(
      `/v1/tenants/${franchiseA}/ledger/accounts`,
      await staffToken(adminA),
    );
    expect(response.statusCode).toBe(403);
  });

  it('refuses query fields outside the contract (API-1)', async () => {
    const response = await get(
      `/v1/tenants/${franchiseA}/ledger/accounts?tenantId=${franchiseB}`,
      await staffToken(officerA),
    );
    expect(response.statusCode).toBe(400);
  });
});
