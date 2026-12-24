import 'reflect-metadata';
import { createServer, type Server } from 'node:http';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { Test } from '@nestjs/testing';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { AppModule } from './app.module.js';
import {
  createFeeSchedule,
  createFeeVersion,
  openAccountingPeriod,
  openLedgerAccount,
  postJournalEntry,
  stepFeeVersion,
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
import { FIXTURE_PROGRAM_VERSION } from './platform/db/testing/catalog-fixtures.js';
import { makeTestStudent } from './platform/db/testing/student-fixtures.js';
import { createCalendar, createIntake, createSession } from './modules/sis/index.js';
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
  idempotencyRequestHash,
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
// - a role without `finance.ledger.read` is refused;
// - the fee, award and invoice routes of task 18: a finance officer drafts
//   and issues an invoice from an approved fee version, other books answer
//   404, a franchise approver cannot approve fees (DM-2), and an award is
//   approved only with a fresh step-up sign-in.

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
  let approverA: Member;
  /** HQ finance staff (task 65 roles; option A: they reach franchise books). */
  let hqOfficer: Member;
  let hqApprover: Member;
  /** An approved fee version of book A (task 18). */
  let feeVersion: { id: string; tuition: string; plan: string };
  /** A fee version of book B, for the cross-tenant probes. */
  let feeVersionB: string;
  let bookA: SeededBook;
  let bookB: SeededBook;

  function staffToken(person: Member, options: { readonly stale?: boolean } = {}) {
    // HQ privileged holders need a phishing-resistant factor (hwk).
    const strong = person === hqApprover;
    const now = Math.floor(Date.now() / 1000);
    return tokens.person({
      claims: {
        sub: person.subject,
        azp: 'ivu-staff',
        sid: randomUUID(),
        acr: 'mfa',
        amr: strong ? ['pwd', 'hwk'] : ['pwd', 'otp'],
        iat: now - 5,
        // A stale sign-in (an hour ago) has no fresh step-up.
        auth_time: options.stale === true ? now - 3_600 : now - 10,
        exp: now + 240,
      },
    });
  }

  async function get(url: string, token: string) {
    return app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${token}` } });
  }

  async function post(url: string, token: string, body: unknown = {}) {
    return app.inject({
      method: 'POST',
      url,
      headers: { authorization: `Bearer ${token}`, 'idempotency-key': `test-${randomUUID()}` },
      payload: body as Record<string, unknown>,
    });
  }

  /** A schedule of `tenantId` with one approved version, written through the application. */
  async function approvedFeeVersion(tenantId: string, creator: string) {
    const write = (personId: string) => {
      const key = `seed-${randomUUID()}`;
      return {
        caller: { personId, tenantIds: [tenantId] },
        tenantId,
        idempotency: {
          key,
          route: 'POST /v1/tenants/{tenantId}/seed',
          requestHash: idempotencyRequestHash({ method: 'POST', route: '/seed', body: key }),
        },
      };
    };
    const schedule = await createFeeSchedule(api.writer, write(creator), {
      code: `fees-${randomUUID().slice(0, 8)}`,
      name: 'Example certificate fees',
    });
    const draft = await createFeeVersion(api.writer, write(creator), schedule.schedule.id, {
      effectiveFrom: '2027-01-01',
      currency: 'XTS',
      items: [
        {
          code: 'tuition',
          description: 'Example tuition, one term',
          kind: 'tuition',
          amountMinor: '100000',
          taxCodeId: '019b2a04-0000-7000-8000-000000000101',
        },
      ],
      installmentPlans: [
        {
          code: 'two',
          name: 'Two installments',
          installments: [
            { dueOffsetDays: 0, shareBp: 5_000 },
            { dueOffsetDays: 30, shareBp: 5_000 },
          ],
        },
      ],
    });
    await stepFeeVersion(api.writer, write(creator), draft.version.id, { action: 'submit' });
    // The approver here is a fake second person: the route needs HQ's role.
    const approved = await stepFeeVersion(api.writer, write(randomUUID()), draft.version.id, {
      action: 'approve',
    });
    return {
      id: approved.version.id,
      tuition: approved.version.items[0]!.id,
      plan: approved.version.installmentPlans[0]!.id,
    };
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
    approverA = await member(franchiseA, 'finance_approver', 'approver-a');
    hqOfficer = await member(HQ_TENANT_ID, 'hq_finance_officer', 'hq-officer');
    hqApprover = await member(HQ_TENANT_ID, 'hq_finance_approver', 'hq-approver');
    bookA = await seedBook(franchiseA, officerA.personId);
    bookB = await seedBook(franchiseB, officerB.personId);
    // Task 18: the next period (2027, where the injected clock is) and fees.
    await withTransactionContext(api.writer, staffContext(officerA.personId, [franchiseA]), (tx) =>
      openAccountingPeriod(tx, {
        tenantId: franchiseA,
        periodStart: '2027-01-01',
        periodEnd: '2027-12-31',
      }),
    );
    // The HQ book's period, for HQ invoices of local tuition (Q-8).
    await withTransactionContext(
      api.writer,
      staffContext(hqOfficer.personId, [HQ_TENANT_ID]),
      (tx) =>
        openAccountingPeriod(tx, {
          tenantId: HQ_TENANT_ID,
          periodStart: '2027-01-01',
          periodEnd: '2027-12-31',
        }),
    );
    feeVersion = await approvedFeeVersion(franchiseA, officerA.personId);
    feeVersionB = (await approvedFeeVersion(franchiseB, officerB.personId)).id;
    // A book bills only its own students (task 28b): the person these
    // tests bill is a student enrolled through franchise A (the HQ book's
    // rule needs the active enrollment).
    const structure = () => {
      const key = `test-${randomUUID()}`;
      return {
        caller: { personId: randomUUID(), tenantIds: [HQ_TENANT_ID] },
        idempotency: {
          key,
          route: 'POST /v1/test',
          requestHash: idempotencyRequestHash({ method: 'POST', route: '/test', body: key }),
        },
      };
    };
    const calendar = await createCalendar(api.writer, structure(), {
      code: 'CAL-FINANCE-API',
      name: 'Example calendar',
    });
    const session = await createSession(api.writer, structure(), calendar.value.id, {
      sessionType: 'term',
      code: 'T2027-FINANCE-API',
      name: 'Example term 2027',
      startsOn: '2027-01-01',
      endsOn: '2027-06-30',
      timezone: 'UTC',
    });
    const intake = await createIntake(api.writer, structure(), {
      programVersionId: FIXTURE_PROGRAM_VERSION,
      sessionId: session.value.id,
      applicationDeadline: '2026-12-01T00:00:00Z',
    });
    await makeTestStudent(DB, {
      personId: officerB.personId,
      tenantId: franchiseA,
      intakeId: intake.value.id,
    });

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
      imports: [
        AppModule.forRoot(config, {
          keyStore,
          // Invoice dates are checked against this clock (task 18).
          financeClock: () => new Date('2027-01-10T09:00:00Z'),
        }),
      ],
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
        // The next period, opened for the task 18 invoices.
        {
          id: expect.any(String),
          periodStart: '2027-01-01',
          periodEnd: '2027-12-31',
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

  describe('fees, awards and invoices (Milestone 1 task 18)', () => {
    it('drafts and issues an invoice from an approved fee version (CMS-FIN-01)', async () => {
      const token = await staffToken(officerA);
      const base = `/v1/tenants/${franchiseA}`;
      const drafted = await post(`${base}/invoices`, token, {
        studentPersonId: officerB.personId,
        feeTenantId: franchiseA,
        feeScheduleVersionId: feeVersion.id,
        installmentPlanId: feeVersion.plan,
        lines: [{ feeItemId: feeVersion.tuition }],
        billTo: { legalName: 'Example Student' },
      });
      expect(drafted.statusCode).toBe(201);
      const invoiceId = drafted.json<{ id: string }>().id;
      expect(JSON.stringify(drafted.json())).not.toContain('Example Student');
      const issued = await post(`${base}/invoices/${invoiceId}/issue`, token, {
        issuedOn: '2027-01-10',
      });
      expect(issued.statusCode).toBe(200);
      expect(issued.json()).toMatchObject({
        status: 'issued',
        subtotalMinor: '100000',
        taxMinor: '10000',
        totalMinor: '110000',
        installments: [
          { installmentNo: 1, dueOn: '2027-01-10', amountMinor: '55000' },
          { installmentNo: 2, dueOn: '2027-02-09', amountMinor: '55000' },
        ],
      });
      const read = await get(`${base}/invoices/${invoiceId}`, token);
      expect(read.statusCode).toBe(200);
      expect(read.headers['cache-control']).toBe('no-store');
      // Another book's officer gets 404 for it under their own path.
      const other = await get(
        `/v1/tenants/${franchiseB}/invoices/${invoiceId}`,
        await staffToken(officerB),
      );
      expect(other.statusCode).toBe(404);
    });

    it('answers 404 on every fee and invoice route of another book (TEN-01, API-2)', async () => {
      const token = await staffToken(officerA);
      const base = `/v1/tenants/${franchiseB}`;
      for (const url of [
        `${base}/fee-schedules`,
        `${base}/fee-schedule-versions/${feeVersionB}`,
        `${base}/invoices`,
      ]) {
        const response = await get(url, token);
        expect({ url, status: response.statusCode }).toEqual({ url, status: 404 });
      }
      const created = await post(`${base}/fee-schedules`, token, {
        code: 'intruder',
        name: 'Example',
      });
      expect(created.statusCode).toBe(404);
      // The other book's version under the caller's own path is not found either.
      const mine = await get(
        `/v1/tenants/${franchiseA}/fee-schedule-versions/${feeVersionB}`,
        token,
      );
      expect(mine.statusCode).toBe(404);
    });

    it('refuses fee routes to a role without the finance permissions (SEC-02)', async () => {
      const response = await get(
        `/v1/tenants/${franchiseA}/fee-schedules`,
        await staffToken(adminA),
      );
      expect(response.statusCode).toBe(403);
    });

    it('never lets a franchise approver approve fees: HQ approves local tuition (DM-2)', async () => {
      const token = await staffToken(officerA);
      const schedule = await post(`/v1/tenants/${franchiseA}/fee-schedules`, token, {
        code: 'local-tuition',
        name: 'Example local tuition',
      });
      expect(schedule.statusCode).toBe(201);
      expect(schedule.json()).toMatchObject({ scope: 'local' });
      const response = await post(
        `/v1/tenants/${franchiseA}/fee-schedule-versions/${feeVersion.id}/approve`,
        await staffToken(approverA),
      );
      expect(response.statusCode).toBe(403);
    });

    it('lets HQ approve a franchise`s local tuition, only with a fresh step-up (DM-2)', async () => {
      const officer = await staffToken(officerA);
      const base = `/v1/tenants/${franchiseA}`;
      const schedule = await post(`${base}/fee-schedules`, officer, {
        code: 'local-dm2',
        name: 'Example local tuition',
      });
      expect(schedule.json()).toMatchObject({ scope: 'local' });
      const version = await post(
        `${base}/fee-schedules/${schedule.json<{ id: string }>().id}/versions`,
        officer,
        {
          effectiveFrom: '2027-01-01',
          currency: 'XTS',
          items: [
            {
              code: 'tuition',
              description: 'Example local tuition, one term',
              kind: 'tuition',
              amountMinor: '90000',
            },
          ],
        },
      );
      expect(version.statusCode).toBe(201);
      const versionId = version.json<{ id: string }>().id;
      expect(
        (await post(`${base}/fee-schedule-versions/${versionId}/submit`, officer)).statusCode,
      ).toBe(200);
      const stale = await post(
        `${base}/fee-schedule-versions/${versionId}/approve`,
        await staffToken(hqApprover, { stale: true }),
      );
      expect([401, 403]).toContain(stale.statusCode);
      const approved = await post(
        `${base}/fee-schedule-versions/${versionId}/approve`,
        await staffToken(hqApprover),
      );
      expect(approved.statusCode).toBe(200);
      expect(approved.json()).toMatchObject({
        status: 'approved',
        submittedBy: officerA.personId,
        decidedBy: hqApprover.personId,
      });
    });

    it('lets the HQ book invoice a franchise`s local tuition (Q-8, DM-2)', async () => {
      const token = await staffToken(hqOfficer);
      const base = `/v1/tenants/${HQ_TENANT_ID}`;
      const drafted = await post(`${base}/invoices`, token, {
        studentPersonId: officerB.personId,
        feeTenantId: franchiseA,
        feeScheduleVersionId: feeVersion.id,
        installmentPlanId: feeVersion.plan,
        lines: [{ feeItemId: feeVersion.tuition }],
        billTo: { legalName: 'Example Student' },
      });
      expect(drafted.statusCode).toBe(201);
      const issued = await post(
        `${base}/invoices/${drafted.json<{ id: string }>().id}/issue`,
        token,
        { issuedOn: '2027-01-10' },
      );
      expect(issued.statusCode).toBe(200);
      expect(issued.json()).toMatchObject({
        tenantId: HQ_TENANT_ID,
        feeTenantId: franchiseA,
        status: 'issued',
        totalMinor: '110000',
      });
    });

    it('keeps franchise roles out of HQ and each HQ role to its own finance codes', async () => {
      const officer = await staffToken(officerA);
      for (const url of [
        `/v1/tenants/${HQ_TENANT_ID}/fee-schedules`,
        `/v1/tenants/${HQ_TENANT_ID}/invoices`,
      ]) {
        const response = await get(url, officer);
        expect({ url, status: response.statusCode }).toEqual({ url, status: 404 });
      }
      expect(
        (
          await post(`/v1/tenants/${HQ_TENANT_ID}/fee-schedules`, officer, {
            code: 'x-hq',
            name: 'X',
          })
        ).statusCode,
      ).toBe(404);
      // The HQ approver issues nothing; the HQ officer approves nothing.
      const issue = await post(`/v1/tenants/${franchiseA}/invoices`, await staffToken(hqApprover), {
        studentPersonId: officerB.personId,
        feeTenantId: franchiseA,
        feeScheduleVersionId: feeVersion.id,
        dueOn: '2027-02-01',
        lines: [{ feeItemId: feeVersion.tuition }],
        billTo: { legalName: 'Example Student' },
      });
      expect(issue.statusCode).toBe(403);
      const approve = await post(
        `/v1/tenants/${franchiseA}/fee-schedule-versions/${feeVersion.id}/approve`,
        await staffToken(hqOfficer),
      );
      expect(approve.statusCode).toBe(403);
    });

    it('approves an award only with a fresh step-up sign-in, never the requester', async () => {
      const base = `/v1/tenants/${franchiseA}/student-awards`;
      const requested = await post(base, await staffToken(officerA), {
        studentPersonId: officerB.personId,
        feeTenantId: franchiseA,
        feeScheduleVersionId: feeVersion.id,
        kind: 'scholarship',
        percentBp: 1_000,
        reasonCode: 'merit',
      });
      expect(requested.statusCode).toBe(201);
      const awardId = requested.json<{ id: string }>().id;
      const stale = await post(
        `${base}/${awardId}/approve`,
        await staffToken(approverA, { stale: true }),
      );
      expect([401, 403]).toContain(stale.statusCode);
      const approved = await post(`${base}/${awardId}/approve`, await staffToken(approverA));
      expect(approved.statusCode).toBe(200);
      expect(approved.json()).toMatchObject({ status: 'approved', decidedBy: approverA.personId });
    });
  });

  describe('provider statement reconciliation routes (Milestone 1 task 32)', () => {
    const id = () => randomUUID();
    /** Every reconciliation route of `tenant`, with the rule it declares. */
    function routes(tenant: string) {
      const base = `/v1/tenants/${tenant}`;
      return {
        reads: [
          `${base}/provider-statements/${id()}`,
          `${base}/reconciliation-runs/${id()}`,
          `${base}/reconciliation-items`,
          `${base}/reconciliation-adjustments/${id()}`,
        ],
        manage: [
          {
            url: `${base}/provider-statement-files`,
            body: { sizeBytes: 10, sha256: 'a'.repeat(64) },
          },
          { url: `${base}/provider-statement-files/${id()}/complete`, body: {} },
          { url: `${base}/provider-statements`, body: { providerAccountId: id(), fileId: id() } },
          { url: `${base}/provider-statements/${id()}/voids`, body: { reasonCode: 'wrong_file' } },
          {
            url: `${base}/provider-accounts/${id()}/reconciliation-openings`,
            body: { cutoffDate: '2027-01-01' },
          },
          { url: `${base}/provider-statements/${id()}/reconciliation-runs`, body: {} },
          {
            url: `${base}/reconciliation-runs/${id()}/adjustments`,
            body: { amountMinor: '1', reasonCode: 'provider_error' },
          },
        ],
        approve: [
          { url: `${base}/reconciliation-runs/${id()}/post`, body: {} },
          { url: `${base}/reconciliation-runs/${id()}/close`, body: {} },
          {
            url: `${base}/reconciliation-adjustments/${id()}/decision`,
            body: { action: 'approve' },
          },
          { url: `${base}/statement-voids/${id()}/decision`, body: { action: 'approve' } },
          {
            url: `${base}/reconciliation-openings/${id()}/decision`,
            body: { action: 'approve' },
          },
        ],
        fileRead: `${base}/provider-statement-files/${id()}`,
      };
    }

    it('answers 404 on every reconciliation route of a book outside the caller subtree (TEN-01)', async () => {
      const token = await staffToken(officerB);
      const all = routes(franchiseA);
      for (const url of [...all.reads, all.fileRead]) {
        expect({ url, status: (await get(url, token)).statusCode }).toEqual({ url, status: 404 });
      }
      for (const { url, body } of [...all.manage, ...all.approve]) {
        expect({ url, status: (await post(url, token, body)).statusCode }).toEqual({
          url,
          status: 404,
        });
      }
    });

    it('keeps each route to its permission: franchise roles and the wrong HQ role are refused (SEC-02)', async () => {
      const own = routes(franchiseA);
      const admin = await staffToken(adminA);
      for (const url of own.reads) {
        expect({ url, status: (await get(url, admin)).statusCode }).toEqual({ url, status: 403 });
      }
      const franchiseOfficer = await staffToken(officerA);
      const hqOfficerToken = await staffToken(hqOfficer);
      const hqApproverToken = await staffToken(hqApprover);
      for (const { url, body } of [...own.manage, ...own.approve]) {
        expect({ url, status: (await post(url, franchiseOfficer, body)).statusCode }).toEqual({
          url,
          status: 403,
        });
      }
      // The officer never posts, decides or closes; the approver never imports.
      for (const { url, body } of own.approve) {
        expect({ url, status: (await post(url, hqOfficerToken, body)).statusCode }).toEqual({
          url,
          status: 403,
        });
      }
      for (const { url, body } of own.manage) {
        expect({ url, status: (await post(url, hqApproverToken, body)).statusCode }).toEqual({
          url,
          status: 403,
        });
      }
      // Readers of the ledger reach the read routes (an unknown id is 404).
      for (const url of own.reads.filter((url) => !url.endsWith('reconciliation-items'))) {
        expect({ url, status: (await get(url, franchiseOfficer)).statusCode }).toEqual({
          url,
          status: 404,
        });
      }
      expect((await get(own.reads[2]!, franchiseOfficer)).statusCode).toBe(200);
    });

    it('posts, closes and decides only after a fresh step-up sign-in (D16)', async () => {
      const own = routes(franchiseA);
      const stale = await staffToken(hqApprover, { stale: true });
      const fresh = await staffToken(hqApprover);
      for (const { url, body } of own.approve) {
        expect([401, 403]).toContain((await post(url, stale, body)).statusCode);
        // With a fresh sign-in the guards pass; the unknown id answers 404.
        expect({ url, status: (await post(url, fresh, body)).statusCode }).toEqual({
          url,
          status: 404,
        });
      }
    });

    it('answers 503 on import while no payment provider is chosen (Q-7)', async () => {
      const response = await post(
        `/v1/tenants/${franchiseA}/provider-statements`,
        await staffToken(hqOfficer),
        { providerAccountId: id(), fileId: id() },
      );
      // A 503 answers the generic problem code (no internal detail).
      expect(response.statusCode).toBe(503);
    });
  });
});
