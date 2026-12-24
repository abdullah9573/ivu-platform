import 'reflect-metadata';
import { createServer, type Server } from 'node:http';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { Test } from '@nestjs/testing';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { Redis } from 'ioredis';
import { AppModule } from './app.module.js';
import { describeMe } from './modules/identity/index.js';
import { InMemoryAuditAnchor } from './platform/audit/testing/in-memory-anchor.js';
import { createLocalFakeSigner } from './platform/audit/testing/local-fake-signer.js';
import { TEST_ISSUER, TokenFactory } from './platform/auth/testing/token-factory.js';
import { principalCacheKey } from './platform/cache/cache-keys.js';
import {
  databaseInfo,
  createTestClients,
  retryAppConnectionOpening,
  TEST_CONNECTION_TIMEOUT_MS,
} from './platform/db/testing/test-database.js';
import { hqContext } from './platform/db/testing/tenancy-fixtures.js';
import {
  asOwnerRole,
  bootstrapGrant,
  createNetworkTenant,
  failureOf,
  joinTenant,
  registerFakePerson,
  seedOperator,
  seedTestCountry,
  staffContext,
  type FakePerson,
  type SeededOperator,
} from './platform/db/testing/identity-fixtures.js';
import { valkeyApiInfo, valkeyInfo } from './platform/jobs/testing/valkey-container.js';
import { LocalKeyStore } from './platform/key-store/testing/local-key-store.js';
import { InMemoryEventPublisher } from './platform/outbox/testing/in-memory-event-publisher.js';
import {
  createTestStore,
  startOpenFga,
  type StartedOpenFga,
} from './platform/authz/testing/openfga-container.js';
import {
  AuthzTupleSync,
  DomainEventConsumer,
  HQ_TENANT_ID,
  OpenFgaTupleStore,
  OutboxRelay,
  TenantJobQueue,
  TenantJobWorker,
  bullConnection,
  configureApiApp,
  createFastifyAdapter,
  loadCallerAccess,
  parseConfig,
  withTransactionContext,
  type DatabaseClients,
  type EventSource,
  type OutboxEnvelope,
  type PersonPrincipal,
  type ReceivedMessage,
} from './platform/index.js';
import { sql } from 'drizzle-orm';
import { AuditSealer } from './platform/audit/sealing/sealer.js';
import { AuditVerifier } from './platform/audit/sealing/verifier.js';
import {
  AUTHZ_SYNC_SUBSCRIPTIONS,
  authzSyncHandlers,
} from './platform/authz/sync/authz-sync-jobs.js';

// The Milestone 0 "Done when" slice, end to end on the real application
// (AppModule, as main.ts builds it, with configureApiApp) against real
// PostgreSQL, OpenFGA and Valkey (Milestone 0 task 14; SEC-01, SEC-02,
// SEC-07, TEN-01, TEN-02, SRS §19; threat model API-1, API-2, API-4, IDN-4,
// TOP-1). Only Keycloak is replaced: its signing keys are served by a local
// key-set endpoint. A signed-in HQ network administrator creates a region
// and a country through POST /v1/tenants, with the permission check
// (OpenFGA and the all-tenant scope decision), row-level security, the audit
// event and the outbox event in the same transaction, the audit seal and
// its verification, the relay, the tuple sync from the relayed event, the
// idempotent replay (and 422 on a changed body), and the cross-tenant
// denials (404). Then GET /v1/me and the back-channel logout route.

const DB = 'scratch_tenant_api';
const WEB = 'http://localhost:3100';
/** hq_network_admin in the catalog (fixed id, 20261219002700). */
const NETWORK_ROLE = 'hq_network_admin';

type Signed = FakePerson & { readonly subject: string };

class FakeEventSource implements EventSource {
  readonly pending: ReceivedMessage[] = [];

  deliver(event: OutboxEnvelope): void {
    this.pending.push({ handle: randomUUID(), body: JSON.stringify(event), deferrals: 0 });
  }

  async receive(maxMessages = 10): Promise<readonly ReceivedMessage[]> {
    return this.pending.splice(0, maxMessages);
  }

  async hide(): Promise<void> {}

  async acknowledge(): Promise<void> {}

  async requeue(): Promise<void> {
    throw new Error('not used here');
  }
}

async function waitFor(check: () => Promise<boolean>, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error('timed out waiting for the condition');
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

describe('end-to-end slice: POST /v1/tenants and the first routes (Milestone 0 "Done when")', () => {
  const keyStore = new LocalKeyStore({ nodeEnv: 'test' });
  let fga: StartedOpenFga;
  let jwksServer: Server;
  let tokens: TokenFactory;
  let app: NestFastifyApplication;
  let api: DatabaseClients;
  let hq: DatabaseClients;
  let worker: DatabaseClients;
  let sealerClients: DatabaseClients;
  let relayClients: DatabaseClients;
  let cache: Redis;
  let sync: AuthzTupleSync;
  let tupleStore: OpenFgaTupleStore;
  let queue: TenantJobQueue;
  let jobWorker: TenantJobWorker;
  let consumer: DomainEventConsumer;
  const source = new FakeEventSource();
  const publisher = new InMemoryEventPublisher();
  let seeded: SeededOperator;
  let networkAdmin: Signed;
  let franchiseAdmin: Signed & { grantId: string; membershipId: string };
  let franchiseA: string;
  let franchiseB: string;

  /** A staff access token as Keycloak issues it for the staff portal, at the real time. */
  function staffToken(person: Signed, sessionId: string, level: 'hwk' | 'otp' = 'hwk') {
    const now = Math.floor(Date.now() / 1000);
    return tokens.person({
      claims: {
        sub: person.subject,
        azp: 'ivu-staff',
        sid: sessionId,
        acr: 'mfa',
        amr: ['pwd', level],
        iat: now - 5,
        auth_time: now - 10,
        exp: now + 240,
      },
    });
  }

  /** Clears a person's cached auth context, as its 60-second lifetime would. */
  async function expireContext(person: Signed, sessionId: string): Promise<void> {
    const principal = { personId: person.personId, sessionId } as PersonPrincipal;
    await cache.del(principalCacheKey(principal, 'authz-context-v2'));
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
      ...(options.body === undefined
        ? {}
        : {
            payload: typeof options.body === 'string' ? options.body : JSON.stringify(options.body),
          }),
    });
  }

  /** Relays the outbox and runs the tuple sync until `tenantId` has its parent tuple. */
  async function relayAndSync(tenantId: string): Promise<OutboxEnvelope[]> {
    const relay = new OutboxRelay(relayClients.writerPool, {
      relayName: 'core-sns',
      publisher,
      alert: () => undefined,
    });
    const before = publisher.delivered.length;
    // Everything committed so far, not only this test's events.
    for (let pass = 0; pass < 5; pass += 1) await relay.relayOnce();
    const relayed = publisher.delivered.slice(before);
    for (const event of relayed) source.deliver(event);
    while (source.pending.length > 0) await consumer.pollOnce();
    await waitFor(async () => (await tupleStore.read({ object: `tenant:${tenantId}` })).length > 0);
    return relayed;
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
    hq = createTestClients('app_api_hq', DB);
    worker = createTestClients('app_worker', DB);
    sealerClients = createTestClients('app_audit_sealer', DB);
    relayClients = createTestClients('app_outbox_relay', DB);
    seeded = await seedOperator(DB, api, keyStore);
    franchiseA = await createNetworkTenant(DB, 'franchise', HQ_TENANT_ID, 'Example Franchise A');
    franchiseB = await createNetworkTenant(DB, 'franchise', HQ_TENANT_ID, 'Example Franchise B');

    // The HQ network administrator, set up as the bootstrap runbook does.
    networkAdmin = await registerFakePerson(api, keyStore);
    const hqMembership = randomUUID();
    await asOwnerRole(DB, 'fn_core_memberships', (client) =>
      client.query(
        `INSERT INTO core.memberships (tenant_id, id, person_id, kind, origin, valid_from)
         VALUES ($1, $2, $3, 'staff', 'seed', now())`,
        [HQ_TENANT_ID, hqMembership, networkAdmin.personId],
      ),
    );
    await bootstrapGrant(DB, {
      tenantId: HQ_TENANT_ID,
      membershipId: hqMembership,
      roleCode: NETWORK_ROLE,
      requestedBy: seeded.runbookA.personId,
      approvedBy: seeded.runbookB.personId,
    });

    // A franchise administrator of franchise A.
    const person = await registerFakePerson(api, keyStore);
    const operatorAccess = await loadCallerAccess(api.writer, seeded.operator.personId);
    const membershipId = await joinTenant(
      api,
      staffContext(seeded.operator.personId, operatorAccess.tenantIds),
      api,
      keyStore,
      person,
      franchiseA,
    );
    const grantId = await bootstrapGrant(DB, {
      tenantId: franchiseA,
      membershipId,
      roleCode: 'franchise_admin',
      requestedBy: seeded.runbookA.personId,
      approvedBy: seeded.runbookB.personId,
    });
    franchiseAdmin = { ...person, grantId, membershipId };

    // OpenFGA from core: the drift repair writes every expected tuple.
    tupleStore = new OpenFgaTupleStore(settings.sync);
    sync = new AuthzTupleSync({
      db: worker.writer,
      store: tupleStore,
      alert: () => undefined,
    });
    await sync.checkDrift();
    queue = new TenantJobQueue(
      `authz-sync-slice-${randomUUID().slice(0, 8)}`,
      bullConnection(valkeyInfo()),
      {
        attempts: 1,
      },
    );
    jobWorker = new TenantJobWorker(
      queue,
      bullConnection(valkeyInfo()),
      worker.writer,
      authzSyncHandlers(sync),
      {
        concurrency: 1,
      },
    );
    void jobWorker.run();
    consumer = new DomainEventConsumer(source, queue, AUTHZ_SYNC_SUBSCRIPTIONS);

    const info = databaseInfo();
    const valkey = valkeyApiInfo();
    cache = new Redis({
      host: valkey.host,
      port: valkey.port,
      username: valkey.username,
      password: valkey.password,
    });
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
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule.forRoot(config)],
    }).compile();
    retryAppConnectionOpening(moduleRef);
    app = moduleRef.createNestApplication<NestFastifyApplication>(createFastifyAdapter(), {
      logger: false,
    });
    configureApiApp(app, { corsAllowedOrigins: config.CORS_ALLOWED_ORIGINS ?? [] });
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  }, 240_000);

  afterAll(async () => {
    await app?.close();
    await jobWorker?.close();
    await queue?.close();
    cache?.disconnect();
    await Promise.all([
      api?.close(),
      hq?.close(),
      worker?.close(),
      sealerClients?.close(),
      relayClients?.close(),
    ]);
    await new Promise((resolve) => jwksServer?.close(resolve));
  });

  it('creates a region through POST /v1/tenants with every foundation control working', async () => {
    const session = randomUUID();
    const token = await staffToken(networkAdmin, session);
    const body = {
      type: 'region',
      parentId: HQ_TENANT_ID,
      name: 'Example Region',
      timezone: 'UTC',
    };
    const key = `slice-${randomUUID()}`;

    const created = await call('POST', '/v1/tenants', token, {
      body,
      headers: { 'idempotency-key': key, origin: WEB },
    });

    expect(created.statusCode).toBe(201);
    expect(created.headers['idempotency-replayed']).toBe('false');
    expect(created.headers['access-control-allow-origin']).toBe(WEB);
    const region = created.json<{ id: string }>();
    expect(region).toMatchObject({
      type: 'region',
      parentId: HQ_TENANT_ID,
      name: 'Example Region',
      status: 'active',
      legalName: null,
    });

    // Idempotent retry: the same key and body replay the first result.
    const replay = await call('POST', '/v1/tenants', token, {
      body,
      headers: { 'idempotency-key': key },
    });
    expect(replay.statusCode).toBe(201);
    expect(replay.headers['idempotency-replayed']).toBe('true');
    expect(replay.json()).toEqual(region);
    // The same key with another body is refused (D13: 422).
    const changed = await call('POST', '/v1/tenants', token, {
      body: { ...body, name: 'Example Region Two' },
      headers: { 'idempotency-key': key },
    });
    expect(changed.statusCode).toBe(422);
    expect(changed.json()).toMatchObject({ code: 'idempotency.request_mismatch' });

    // One tenant, one audit event and one outbox event, all in the business
    // transaction (the same writer_xid), plus the all-tenant scope use (D3).
    // Read with an HQ all-tenant context on the HQ pool (test helper):
    // FORCE RLS hides these rows even from the table owner.
    const check = { ...hqContext(), personId: networkAdmin.personId };
    {
      const tenants = await withTransactionContext(hq.writer, check, (tx) =>
        tx.execute<{ id: string }>(
          sql`SELECT id::text FROM core.tenants WHERE name = 'Example Region'`,
        ),
      );
      expect(tenants.rows).toHaveLength(1);
      const audit = await sealerClients.writerPool.query<{ id: string; writer_xid: string }>(
        `SELECT id::text, writer_xid::text FROM audit.events
          WHERE action = 'core.tenant.created' AND target_id = $1`,
        [region.id],
      );
      expect(audit.rows).toHaveLength(1);
      const outbox = await relayClients.writerPool.query<{ writer_xid: string }>(
        `SELECT writer_xid::text FROM core.outbox
          WHERE event_type = 'core.tenant.created' AND aggregate_id = $1`,
        [region.id],
      );
      expect(outbox.rows).toEqual([{ writer_xid: audit.rows[0]!.writer_xid }]);
      const keys = await withTransactionContext(hq.writer, check, (tx) =>
        tx.execute<{ resource_id: string }>(
          sql`SELECT resource_id::text FROM core.idempotency_keys WHERE key = ${key}`,
        ),
      );
      expect(keys.rows).toEqual([{ resource_id: region.id }]);
      const globalUse = await sealerClients.writerPool.query(
        `SELECT 1 FROM audit.events WHERE action = 'core.global_scope.used' AND actor_id = $1`,
        [networkAdmin.personId],
      );
      expect(globalUse.rowCount).toBeGreaterThanOrEqual(1);

      // The audit entry is sealed into the hash chain and verifies (SEC-07).
      const { signer, verifier: signatures } = createLocalFakeSigner({ environment: 'test' });
      const anchor = new InMemoryAuditAnchor({ environment: 'test' });
      const sealer = new AuditSealer(sealerClients.writerPool, {
        clusterCode: 'slice',
        signer,
        anchor,
        alert: () => undefined,
      });
      // A run seals what committed below the horizon; repeat until the
      // event is in (other streams of this database may come first).
      for (let run = 0; run < 10; run += 1) {
        const result = await sealer.sealOnce();
        expect(result.status).toBe('done');
        const found = await sealerClients.writerPool.query(
          'SELECT 1 FROM audit.chain_entries WHERE event_id = $1',
          [audit.rows[0]!.id],
        );
        if (found.rowCount === 1) break;
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      const sealedEntry = await sealerClients.writerPool.query(
        'SELECT 1 FROM audit.chain_entries WHERE event_id = $1',
        [audit.rows[0]!.id],
      );
      expect(sealedEntry.rowCount).toBe(1);
      const verification = await new AuditVerifier(sealerClients.writerPool, {
        clusterCode: 'slice',
        signatures,
        anchor,
        alert: () => undefined,
      }).verifyAll();
      expect(verification.result).toBe('pass');
    }

    // The relayed outbox event drives the OpenFGA tuple sync; with the
    // creator's cached context dropped by the create, the new tenant is
    // readable as soon as the sync has its parent tuple.
    const relayed = await relayAndSync(region.id);
    expect(
      relayed.filter((event) => event.aggregateId === region.id).map((event) => event.eventType),
    ).toEqual(['core.tenant.created']);
    const read = await call('GET', `/v1/tenants/${region.id}`, token);
    expect(read.statusCode).toBe(200);
    expect(read.json()).toEqual(region);

    // A country under the region; a country under a franchise is refused.
    const country = await call('POST', '/v1/tenants', token, {
      body: {
        type: 'country',
        parentId: region.id,
        name: 'Example Country',
        countryCode: 'XA',
        timezone: 'Europe/Berlin',
      },
      headers: { 'idempotency-key': `slice-${randomUUID()}` },
    });
    expect(country.statusCode).toBe(201);
    expect(country.json()).toMatchObject({ parentId: region.id, countryCode: 'XA' });
    const refused = await call('POST', '/v1/tenants', token, {
      body: { type: 'country', parentId: franchiseA, name: 'Example Country', timezone: 'UTC' },
      headers: { 'idempotency-key': `slice-${randomUUID()}` },
    });
    expect(refused.statusCode).toBe(422);
    expect(refused.json()).toMatchObject({ code: 'tenant.create_refused' });
    expect(refused.body).not.toMatch(/franchise tenant|cannot sit/);

    // The children of HQ, one keyset page at a time.
    const first = await call('GET', `/v1/tenants?parentId=${HQ_TENANT_ID}&limit=2`, token);
    expect(first.statusCode).toBe(200);
    const page = first.json<{ items: { id: string }[]; nextCursor: string | null }>();
    expect(page.items).toHaveLength(2);
    expect(page.nextCursor).not.toBeNull();
    const second = await call(
      'GET',
      `/v1/tenants?parentId=${HQ_TENANT_ID}&limit=2&cursor=${page.nextCursor}`,
      token,
    );
    const rest = second.json<{ items: { id: string }[] }>().items.map((item) => item.id);
    expect([...page.items.map((item) => item.id), ...rest].sort()).toEqual(
      [franchiseA, franchiseB, region.id].sort(),
    );
    expect(
      (await call('GET', `/v1/tenants?parentId=${HQ_TENANT_ID}&limit=101`, token)).statusCode,
    ).toBe(400);
  });

  it.each([
    ['franchise_admin', 'network_and_franchise'],
    ['finance_approver', 'network_and_money'],
  ])(
    'refuses %s to the HQ network administrator (separation of duties, %s; review R2-N3)',
    async (roleCode) => {
      // A second network administrator, so the other tests keep theirs as is.
      const holder = await registerFakePerson(api, keyStore);
      const hqMembership = randomUUID();
      await asOwnerRole(DB, 'fn_core_memberships', (client) =>
        client.query(
          `INSERT INTO core.memberships (tenant_id, id, person_id, kind, origin, valid_from)
           VALUES ($1, $2, $3, 'staff', 'seed', now())`,
          [HQ_TENANT_ID, hqMembership, holder.personId],
        ),
      );
      await bootstrapGrant(DB, {
        tenantId: HQ_TENANT_ID,
        membershipId: hqMembership,
        roleCode: NETWORK_ROLE,
        requestedBy: seeded.runbookA.personId,
        approvedBy: seeded.runbookB.personId,
      });
      const operatorAccess = await loadCallerAccess(api.writer, seeded.operator.personId);
      const membershipId = await joinTenant(
        api,
        staffContext(seeded.operator.personId, operatorAccess.tenantIds),
        api,
        keyStore,
        holder,
        roleCode === 'franchise_admin' ? franchiseA : franchiseB,
      );

      const failure = await failureOf(
        bootstrapGrant(DB, {
          tenantId: roleCode === 'franchise_admin' ? franchiseA : franchiseB,
          membershipId,
          roleCode,
          requestedBy: seeded.runbookA.personId,
          approvedBy: seeded.runbookB.personId,
        }),
      );

      expect(failure.message).toContain('core.grant_conflict');
    },
  );

  it('refuses unknown keys (400), oversized bodies (413) and a missing idempotency key (400)', async () => {
    const token = await staffToken(networkAdmin, randomUUID());
    const base = {
      type: 'region',
      parentId: HQ_TENANT_ID,
      name: 'Example Region',
      timezone: 'UTC',
    };

    const unknownKey = await call('POST', '/v1/tenants', token, {
      body: { ...base, status: 'active' },
      headers: { 'idempotency-key': `slice-${randomUUID()}` },
    });
    const oversized = await call('POST', '/v1/tenants', token, {
      body: { ...base, name: 'x'.repeat(8 * 1024) },
      headers: { 'idempotency-key': `slice-${randomUUID()}` },
    });
    const noKey = await call('POST', '/v1/tenants', token, { body: base });

    expect(unknownKey.statusCode).toBe(400);
    expect(unknownKey.json()).toMatchObject({
      code: 'validation_failed',
      errors: [{ path: 'status', code: 'unrecognized_keys' }],
    });
    expect(oversized.statusCode).toBe(413);
    expect(noKey.statusCode).toBe(400);
    expect(noKey.json()).toMatchObject({ code: 'idempotency.key_invalid' });
  });

  it('answers 404 for every object outside the caller scope, whatever the request says (TEN-01, API-2)', async () => {
    const session = randomUUID();
    const token = await staffToken(franchiseAdmin, session, 'otp');

    expect((await call('GET', `/v1/tenants/${franchiseA}`, token)).statusCode).toBe(200);
    for (const url of [
      `/v1/tenants/${franchiseB}`,
      `/v1/tenants/${HQ_TENANT_ID}`,
      `/v1/tenants?parentId=${HQ_TENANT_ID}`,
      `/v1/tenants/${randomUUID()}`,
    ]) {
      const response = await call('GET', url, token, { headers: { 'x-tenant-id': franchiseB } });
      expect({ url, status: response.statusCode }).toEqual({ url, status: 404 });
    }
    // Creating a tenant needs all-tenant scope; HQ is outside this caller's scope.
    const create = await call('POST', '/v1/tenants', token, {
      body: { type: 'region', parentId: HQ_TENANT_ID, name: 'Example Region', timezone: 'UTC' },
      headers: { 'idempotency-key': `slice-${randomUUID()}`, 'x-tenant-id': HQ_TENANT_ID },
    });
    expect(create.statusCode).toBe(404);
  });

  describe('GET /v1/me (decision log 2026-12-18)', () => {
    it('returns only the caller own access, from server-side grants, whatever headers say', async () => {
      const token = await staffToken(networkAdmin, randomUUID());

      const plain = await call('GET', '/v1/me', token);
      const forged = await call('GET', '/v1/me', token, {
        headers: { 'x-tenant-id': franchiseB, 'x-person-id': franchiseAdmin.personId },
      });

      expect(plain.statusCode).toBe(200);
      expect(plain.headers['cache-control']).toBe('no-store');
      expect(forged.json()).toEqual(plain.json());
      expect(plain.json()).toEqual({
        personId: networkAdmin.personId,
        displayName: null,
        memberships: [
          {
            membershipId: expect.any(String),
            tenantId: HQ_TENANT_ID,
            kind: 'staff',
            validTo: null,
          },
        ],
        access: [
          {
            tenantId: HQ_TENANT_ID,
            // The tenant's name and type, read in the caller's scope (task 37b (a)).
            tenantName: 'Imperial Virtual University HQ',
            tenantType: 'hq',
            appliesTo: 'subtree',
            object: null,
            // core.tenant.offboard: Milestone 1 task 65 (tenant offboarding, task 52).
            permissions: ['core.tenant.create', 'core.tenant.offboard', 'core.tenant.read'],
          },
        ],
        // A staff-client sign-in holds no self-scope role (task 37b (c)).
        selfPermissions: [],
      });
      // No personal data: the registered names and email never appear.
      expect(plain.body).not.toMatch(/Alex|Example|@example\.com/);
    });

    it("names each entry's tenant and type, only for the caller's own tenants (task 37b (a), TEN-01)", async () => {
      const token = await staffToken(franchiseAdmin, randomUUID(), 'otp');

      const me = await call('GET', '/v1/me', token);

      expect(me.statusCode).toBe(200);
      const body = me.json<{
        access: { tenantId: string; tenantName: string; tenantType: string }[];
        selfPermissions: string[];
      }>();
      expect(
        body.access.map(({ tenantId, tenantName, tenantType }) => ({
          tenantId,
          tenantName,
          tenantType,
        })),
      ).toEqual([
        { tenantId: franchiseA, tenantName: 'Example Franchise A', tenantType: 'franchise' },
      ]);
      expect(body.selfPermissions).toEqual([]);
      // Another tenant's name never appears.
      expect(me.body).not.toContain('Example Franchise B');
    });

    it('drops a revoked grant and an ended membership once the context reloads (at most 60 s)', async () => {
      const person = await registerFakePerson(api, keyStore);
      const operatorAccess = await loadCallerAccess(api.writer, seeded.operator.personId);
      const operatorContext = staffContext(seeded.operator.personId, operatorAccess.tenantIds);
      const membershipId = await joinTenant(
        api,
        operatorContext,
        api,
        keyStore,
        person,
        franchiseB,
      );
      const grantId = await bootstrapGrant(DB, {
        tenantId: franchiseB,
        membershipId,
        roleCode: 'franchise_admin',
        requestedBy: seeded.runbookA.personId,
        approvedBy: seeded.runbookB.personId,
      });
      const session = randomUUID();
      const token = await staffToken(person, session, 'otp');
      expect(
        (await call('GET', '/v1/me', token)).json<{ access: unknown[] }>().access,
      ).toHaveLength(1);

      await withTransactionContext(api.writer, operatorContext, (tx) =>
        tx.execute(
          sql`SELECT * FROM core.revoke_role_grant(${franchiseB}::uuid, ${grantId}::uuid, 'no_longer_needed')`,
        ),
      );
      const principal = { personId: person.personId, sessionId: session } as PersonPrincipal;
      const ttl = await cache.pttl(principalCacheKey(principal, 'authz-context-v2'));
      expect(ttl).toBeGreaterThan(0);
      expect(ttl).toBeLessThanOrEqual(60_000);
      await expireContext(person, session);
      expect((await call('GET', '/v1/me', token)).json<{ access: unknown[] }>().access).toEqual([]);

      await withTransactionContext(api.writer, operatorContext, (tx) =>
        tx.execute(
          sql`SELECT core.end_membership(${franchiseB}::uuid, ${membershipId}::uuid, 'contract_ended')`,
        ),
      );
      await expireContext(person, session);
      expect(
        (await call('GET', '/v1/me', token)).json<{ memberships: unknown[] }>().memberships,
      ).toEqual([]);
    });

    it('names the object type of an object-scoped grant, read from the role catalog (review N4)', async () => {
      const me = await describeMe(
        api.reader,
        {
          personId: networkAdmin.personId,
          memberships: [],
          grants: [
            {
              id: randomUUID(),
              tenantId: HQ_TENANT_ID,
              scopeObjectId: '019b2a00-0000-7000-8000-0000000000e1',
              kind: 'standard',
              status: 'approved',
              revokedAt: null,
              validFrom: new Date(),
              validTo: null,
              role: {
                code: 'marker',
                inheritsDown: false,
                allowsGlobalScope: false,
                permissions: ['assessment.grade.propose'],
              },
            },
          ],
          tenantIds: [HQ_TENANT_ID],
          validUntil: null,
        },
        [],
      );

      expect(me.access).toEqual([
        {
          tenantId: HQ_TENANT_ID,
          tenantName: 'Imperial Virtual University HQ',
          tenantType: 'hq',
          appliesTo: 'object',
          object: { type: 'section', id: '019b2a00-0000-7000-8000-0000000000e1' },
          permissions: ['assessment.grade.propose'],
        },
      ]);
    });

    it('refuses a service token and a missing token (person route, IDN-9)', async () => {
      const now = Math.floor(Date.now() / 1000);
      const service = await tokens.service({ claims: { iat: now - 5, exp: now + 240 } });

      expect((await call('GET', '/v1/me', service)).statusCode).toBe(401);
      expect((await call('GET', '/v1/me', undefined)).statusCode).toBe(401);
    });
  });

  describe('POST /v1/auth/backchannel-logout (IDN-4)', () => {
    function logoutToken(
      person: Signed,
      sessionId: string,
      options: { aud?: string; age?: number; key?: 'impostor' } = {},
    ) {
      const now = Math.floor(Date.now() / 1000) - (options.age ?? 0);
      return tokens.logoutToken({
        claims: {
          sub: person.subject,
          sid: sessionId,
          aud: options.aud ?? 'ivu-staff',
          iat: now - 2,
          exp: now + 118,
          jti: randomUUID(),
        },
        ...(options.key === 'impostor' ? { key: tokens.impostorKey } : {}),
      });
    }

    const post = (logout: string) =>
      app.inject({
        method: 'POST',
        url: '/v1/auth/backchannel-logout',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        payload: new URLSearchParams({ logout_token: logout }).toString(),
      });

    it('refuses the session access tokens on their next request after a signed logout token', async () => {
      const session = `fake-${randomUUID().slice(0, 8)}`;
      const token = await staffToken(franchiseAdmin, session, 'otp');
      expect((await call('GET', '/v1/me', token)).statusCode).toBe(200);

      const auditCount = async () =>
        (
          await sealerClients.writerPool.query<{ count: string }>(
            `SELECT count(*)::text AS count FROM audit.events
              WHERE action = 'core.session.revoked' AND reason_code = 'idp_logout'
                AND tenant_id = $1 AND actor_type = 'system'`,
            [HQ_TENANT_ID],
          )
        ).rows[0]!.count;
      const auditBefore = Number(await auditCount());

      const response = await post(await logoutToken(franchiseAdmin, session));

      expect(response.statusCode).toBe(200);
      expect(response.headers['cache-control']).toBe('no-store');
      // Exactly one audit event, on the HQ stream (AUD-4).
      expect(Number(await auditCount())).toBe(auditBefore + 1);
      expect((await call('GET', '/v1/me', token)).statusCode).toBe(401);
      // Another session of the same person is untouched.
      const other = await staffToken(franchiseAdmin, `fake-${randomUUID().slice(0, 8)}`, 'otp');
      expect((await call('GET', '/v1/me', other)).statusCode).toBe(200);
    });

    it.each([
      ['an unsigned (wrongly signed) token', { key: 'impostor' as const }],
      ['an expired token', { age: 600 }],
      ['a token for another audience', { aud: 'ivu-worker' }],
    ])('refuses %s with 400 and keeps the session', async (_label, options) => {
      const session = `fake-${randomUUID().slice(0, 8)}`;
      const token = await staffToken(franchiseAdmin, session, 'otp');

      const response = await post(await logoutToken(franchiseAdmin, session, options));

      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({ code: 'logout.token_invalid' });
      expect((await call('GET', '/v1/me', token)).statusCode).toBe(200);
    });

    it('refuses an unsigned token with alg none and a body that is not one logout_token field', async () => {
      const [header, payload] = (await logoutToken(franchiseAdmin, 'fake-none')).split('.');
      const none = `${Buffer.from(JSON.stringify({ alg: 'none', typ: 'logout+jwt' })).toString('base64url')}.${payload}.`;
      expect(header).toBeDefined();

      expect((await post(none)).statusCode).toBe(400);
      const extra = await app.inject({
        method: 'POST',
        url: '/v1/auth/backchannel-logout',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        payload: 'logout_token=a&scope=all',
      });
      expect(extra.statusCode).toBe(400);
    });
  });
});
