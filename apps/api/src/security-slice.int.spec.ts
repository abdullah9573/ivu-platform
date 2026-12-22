import 'reflect-metadata';
import { createServer, type Server } from 'node:http';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { Test } from '@nestjs/testing';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { sql } from 'drizzle-orm';
import { AppModule } from './app.module.js';
import { ForbiddenException } from '@nestjs/common';
import { AffectedTenantsQuerySchema } from '@ivu/contracts';
import { AUDIT_READER_DATABASE, findAffectedTenants } from './modules/security/index.js';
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
  createTestClients,
  databaseInfo,
  retryAppConnectionOpening,
  retryConnectionOpening,
} from './platform/db/testing/test-database.js';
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
  writeAuditEvent,
  type DatabaseClients,
} from './platform/index.js';

// The affected-tenant query end to end (Milestone 1 task 48; TEN-07,
// TEN-05, SEC-12; threat model AUD-5, AUD-6, API-1). The real application
// against real PostgreSQL, OpenFGA and Valkey, on a synthetic incident: a
// fake compromised account acted on franchises A and B, and from HQ on
// franchise C; franchise D saw only unrelated activity.
//
// - the HQ security auditor gets exactly HQ, A, B and C with their counts,
//   page by page, and every run leaves an audit event with the incident
//   reference and the selectors (IDs and codes only);
// - every other role is refused and reads nothing (fails closed);
// - a query without a selector or with a window too long is refused.

const DB = 'scratch_security_incidents';
const WEB = 'http://localhost:3100';
const ROUTE = '/v1/security/incidents/affected-tenants';
const WINDOW = 'from=2026-11-01T00:00:00Z&to=2026-12-01T00:00:00Z';

type Member = FakePerson & { readonly subject: string; readonly membershipId: string };

describe('affected-tenant query (Milestone 1 task 48, TEN-07)', () => {
  const keyStore = new LocalKeyStore({ nodeEnv: 'test' });
  let fga: StartedOpenFga;
  let jwksServer: Server;
  let tokens: TokenFactory;
  let app: NestFastifyApplication;
  let api: DatabaseClients;
  let worker: DatabaseClients;
  /** Reads the audit log in the tests (the migrator owner has no read policy on events). */
  let auditReader: DatabaseClients;
  let seeded: SeededOperator;
  let franchiseA: string;
  let franchiseB: string;
  let franchiseC: string;
  let franchiseD: string;
  let auditor: Member;
  let franchiseAdmin: Member;
  let privacyOfficer: Member;
  /** An HQ staff member whose security_auditor grant can only be break-glass. */
  let breakGlassPerson: Member;
  let reader: DatabaseClients;
  /** The fake compromised account of the synthetic incident. */
  const compromised = randomUUID();
  const bystander = randomUUID();
  const people = [randomUUID(), randomUUID(), randomUUID()];

  function staffToken(person: Member) {
    const now = Math.floor(Date.now() / 1000);
    return tokens.person({
      claims: {
        sub: person.subject,
        azp: 'ivu-staff',
        sid: randomUUID(),
        acr: 'mfa',
        // HQ privileged roles need a phishing-resistant factor (security key).
        amr: ['pwd', 'hwk'],
        iat: now - 5,
        auth_time: now - 10,
        exp: now + 240,
      },
    });
  }

  async function get(url: string, person: Member) {
    return app.inject({
      method: 'GET',
      url,
      headers: { authorization: `Bearer ${await staffToken(person)}` },
    });
  }

  async function member(tenantId: string, roleCode: string, label: string): Promise<Member> {
    const person = await registerFakePerson(api, keyStore, fakeEmail(label));
    let membershipId: string;
    if (tenantId === HQ_TENANT_ID) {
      membershipId = randomUUID();
      await asOwnerRole(DB, 'fn_core_memberships', (client) =>
        client.query(
          `INSERT INTO core.memberships (tenant_id, id, person_id, kind, origin, valid_from)
           VALUES ($1, $2, $3, 'staff', 'seed', now())`,
          [HQ_TENANT_ID, membershipId, person.personId],
        ),
      );
    } else {
      const access = await loadCallerAccess(api.writer, seeded.operator.personId);
      membershipId = await joinTenant(
        api,
        staffContext(seeded.operator.personId, access.tenantIds),
        api,
        keyStore,
        person,
        tenantId,
      );
    }
    await bootstrapGrant(DB, {
      tenantId,
      membershipId,
      roleCode,
      requestedBy: seeded.runbookA.personId,
      approvedBy: seeded.runbookB.personId,
    });
    return { ...person, membershipId };
  }

  /** One synthetic audit event on `stream` (fixed November time, fake IDs). */
  async function event(
    stream: string,
    input: {
      actorId: string;
      action: string;
      day: number;
      subjectPersonId?: string;
      targetTenantId?: string;
    },
  ): Promise<void> {
    await withTransactionContext(
      api.writer,
      staffContext(seeded.operator.personId, [stream]),
      (tx) =>
        writeAuditEvent(tx, {
          tenantId: stream,
          occurredAt: new Date(Date.UTC(2026, 10, input.day, 9, 30)),
          category: 'data_access',
          action: input.action,
          outcome: 'success',
          actor: { type: 'person', id: input.actorId },
          ...(input.targetTenantId === undefined
            ? {}
            : {
                target: {
                  type: 'tenant',
                  id: input.targetTenantId,
                  tenantId: input.targetTenantId,
                },
              }),
          ...(input.subjectPersonId === undefined
            ? {}
            : { subjectPersonId: input.subjectPersonId }),
        }),
    );
  }

  /** The query's audit events of one actor, read as app_audit_reader on the HQ stream. */
  async function queryEvents(
    personId: string,
  ): Promise<
    { reason_code: string; outcome: string; details: string; role_grant_id: string | null }[]
  > {
    return withTransactionContext(
      auditReader.reader,
      staffContext(personId, [HQ_TENANT_ID]),
      async (tx) =>
        (
          await tx.execute<{
            reason_code: string;
            outcome: string;
            details: string;
            role_grant_id: string | null;
          }>(sql`
            SELECT e.reason_code, e.outcome, convert_from(e.details, 'UTF8') AS details,
                   e.role_grant_id::text AS role_grant_id
              FROM audit.events e
             WHERE e.tenant_id = ${HQ_TENANT_ID}::uuid
               AND e.action = 'security.incident.affected_tenants_queried'
               AND e.actor_id = ${personId}::uuid
             ORDER BY e.id`)
        ).rows,
    );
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
    auditReader = createTestClients('app_audit_reader', DB);
    seeded = await seedOperator(DB, api, keyStore);
    franchiseA = await createNetworkTenant(DB, 'franchise', HQ_TENANT_ID, 'Example Franchise A');
    franchiseB = await createNetworkTenant(DB, 'franchise', HQ_TENANT_ID, 'Example Franchise B');
    franchiseC = await createNetworkTenant(DB, 'franchise', HQ_TENANT_ID, 'Example Franchise C');
    franchiseD = await createNetworkTenant(DB, 'franchise', HQ_TENANT_ID, 'Example Franchise D');
    auditor = await member(HQ_TENANT_ID, 'security_auditor', 'auditor');
    privacyOfficer = await member(HQ_TENANT_ID, 'privacy_officer', 'privacy');
    breakGlassPerson = await member(HQ_TENANT_ID, 'privacy_officer', 'break-glass');
    franchiseAdmin = await member(franchiseA, 'franchise_admin', 'admin-a');

    // The synthetic incident (fake IDs only).
    await event(franchiseA, {
      actorId: compromised,
      action: 'core.file.downloaded',
      day: 10,
      subjectPersonId: people[0],
    });
    await event(franchiseA, {
      actorId: compromised,
      action: 'core.file.downloaded',
      day: 11,
      subjectPersonId: people[1],
    });
    await event(franchiseB, {
      actorId: compromised,
      action: 'core.file.downloaded',
      day: 12,
      subjectPersonId: people[2],
    });
    await event(HQ_TENANT_ID, {
      actorId: compromised,
      action: 'core.membership.ended',
      day: 13,
      targetTenantId: franchiseC,
    });
    // Outside the incident: another actor, and the same actor after the window.
    await event(franchiseD, { actorId: bystander, action: 'core.file.downloaded', day: 14 });
    await event(franchiseD, {
      actorId: compromised,
      action: 'core.file.downloaded',
      // November 31 is 1 December 09:30 UTC: just after the window ends.
      day: 31,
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
      DATABASE_AUDIT_READER_PASSWORD: info.loginPassword,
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
      imports: [AppModule.forRoot(config, { keyStore })],
    }).compile();
    retryAppConnectionOpening(moduleRef);
    const appReader = moduleRef.get<DatabaseClients | null>(AUDIT_READER_DATABASE, {
      strict: false,
    });
    if (appReader === null) throw new Error('the audit reader pool must be configured');
    reader = appReader;
    retryConnectionOpening(reader.writerPool);
    retryConnectionOpening(reader.readerPool);
    app = moduleRef.createNestApplication<NestFastifyApplication>(createFastifyAdapter(), {
      logger: false,
    });
    configureApiApp(app, { corsAllowedOrigins: config.CORS_ALLOWED_ORIGINS ?? [] });
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  }, 240_000);

  afterAll(async () => {
    await app?.close();
    await Promise.all([api?.close(), worker?.close(), auditReader?.close()]);
    await new Promise((resolve) => jwksServer?.close(resolve));
  });

  it('lists exactly the tenants the incident touched, with counts and no person ids (TEN-07)', async () => {
    const response = await get(
      `${ROUTE}?incidentRef=inc-2026-901&${WINDOW}&actorId=${compromised}`,
      auditor,
    );

    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    const body = response.json<{ items: Record<string, unknown>[]; nextCursor: string | null }>();
    const expected = [
      {
        tenantId: franchiseA,
        eventCount: 2,
        personCount: 2,
        firstOccurredAt: '2026-11-10T09:30:00.000Z',
        lastOccurredAt: '2026-11-11T09:30:00.000Z',
      },
      {
        tenantId: franchiseB,
        eventCount: 1,
        personCount: 1,
        firstOccurredAt: '2026-11-12T09:30:00.000Z',
        lastOccurredAt: '2026-11-12T09:30:00.000Z',
      },
      // Named only as the target of an HQ-stream event.
      {
        tenantId: franchiseC,
        eventCount: 1,
        personCount: 0,
        firstOccurredAt: '2026-11-13T09:30:00.000Z',
        lastOccurredAt: '2026-11-13T09:30:00.000Z',
      },
      {
        tenantId: HQ_TENANT_ID,
        eventCount: 1,
        personCount: 0,
        firstOccurredAt: '2026-11-13T09:30:00.000Z',
        lastOccurredAt: '2026-11-13T09:30:00.000Z',
      },
    ].sort((a, b) => a.tenantId.localeCompare(b.tenantId));
    expect(body).toEqual({ items: expected, nextCursor: null });
    expect(JSON.stringify(body)).not.toContain(people[0]);
    expect(body.items.map((item) => item.tenantId)).not.toContain(franchiseD);
  });

  it('pages by tenant id and audits every page with its incident reference (SEC-07)', async () => {
    const base = `${ROUTE}?incidentRef=inc-2026-902&${WINDOW}&actorId=${compromised}&limit=3`;
    const first = await get(base, auditor);
    const firstBody = first.json<{
      items: { tenantId: string; eventCount: number }[];
      nextCursor: string | null;
    }>();
    expect(firstBody.items).toHaveLength(3);
    expect(firstBody.nextCursor).not.toBeNull();
    const second = await get(`${base}&cursor=${firstBody.nextCursor!}`, auditor);
    const secondBody = second.json<{ items: { tenantId: string }[]; nextCursor: string | null }>();
    expect(secondBody.items).toHaveLength(1);
    expect(secondBody.nextCursor).toBeNull();
    expect([...firstBody.items, ...secondBody.items].map((item) => item.tenantId).sort()).toEqual(
      [franchiseA, franchiseB, franchiseC, HQ_TENANT_ID].sort(),
    );

    const audited = (await queryEvents(auditor.personId)).filter(
      (row) => row.reason_code === 'inc-2026-902',
    );
    expect(audited).toHaveLength(2);
    expect(JSON.parse(audited[0]!.details)).toEqual({
      actor_id: compromised,
      // Tenant ids are random, so the first page's events depend on the order.
      event_count: firstBody.items.reduce((sum, item) => sum + item.eventCount, 0),
      tenant_count: 3,
      window_from: '2026-11-01T00:00:00.000Z',
      window_to: '2026-12-01T00:00:00.000Z',
    });
    expect(JSON.parse(audited[1]!.details)).toMatchObject({
      after_tenant_id: firstBody.items[2]!.tenantId,
      tenant_count: 1,
    });
    // The grant that allowed the read is on the event.
    expect(audited[0]!.role_grant_id).not.toBeNull();
  });

  it('matches an action prefix and a subject person without leaking other events', async () => {
    const byAction = await get(
      `${ROUTE}?incidentRef=inc-2026-903&${WINDOW}&actionPrefix=core.membership`,
      auditor,
    );
    expect(
      byAction
        .json<{ items: { tenantId: string }[] }>()
        .items.map((i) => i.tenantId)
        .sort(),
    ).toEqual([franchiseC, HQ_TENANT_ID].sort());
    // `core.file` must not match an action that only starts with the same letters.
    const byPrefix = await get(
      `${ROUTE}?incidentRef=inc-2026-903&${WINDOW}&actionPrefix=core.fil`,
      auditor,
    );
    expect(byPrefix.json<{ items: unknown[] }>().items).toEqual([]);
    const bySubject = await get(
      `${ROUTE}?incidentRef=inc-2026-903&${WINDOW}&subjectPersonId=${people[2]!.toUpperCase()}`,
      auditor,
    );
    expect(bySubject.statusCode).toBe(200);
    expect(
      bySubject.json<{ items: { tenantId: string }[] }>().items.map((i) => i.tenantId),
    ).toEqual([franchiseB]);
  });

  it('never lets break-glass run the query: the database refuses the grant, the scope rule the access (TEN-05, AUD-4)', async () => {
    // First wall: an HQ break-glass grant of an inheriting role cannot exist.
    await expect(
      bootstrapGrant(DB, {
        tenantId: HQ_TENANT_ID,
        membershipId: breakGlassPerson.membershipId,
        roleCode: 'security_auditor',
        requestedBy: seeded.runbookA.personId,
        approvedBy: seeded.runbookB.personId,
        breakGlass: {
          secondApprovedBy: seeded.operator.personId,
          validTo: new Date(Date.now() + 2 * 60 * 60 * 1000),
        },
      }),
    ).rejects.toThrow(/core\.break_glass_too_wide/);

    // Second wall: a caller context carrying such a grant (as if the first
    // wall changed) is refused by the scope rule, and the refusal is audited
    // with the incident reference before the 403.
    const access = await loadCallerAccess(api.writer, breakGlassPerson.personId);
    const forged = {
      ...access,
      grants: [
        {
          id: randomUUID(),
          tenantId: HQ_TENANT_ID,
          scopeObjectId: null,
          kind: 'break_glass' as const,
          status: 'approved' as const,
          revokedAt: null,
          validFrom: new Date(Date.now() - 60_000),
          validTo: new Date(Date.now() + 60 * 60 * 1000),
          role: {
            code: 'security_auditor',
            inheritsDown: true,
            allowsGlobalScope: false,
            permissions: ['audit.event.read'],
          },
        },
      ],
    };
    const query = AffectedTenantsQuerySchema.parse({
      incidentRef: 'inc-2026-906',
      from: '2026-11-01T00:00:00Z',
      to: '2026-12-01T00:00:00Z',
      actorId: compromised,
    });
    await expect(
      findAffectedTenants(
        { auditReader: reader.reader, api: api.writer },
        { personId: breakGlassPerson.personId, sessionId: '', access: forged },
        query,
        undefined,
        new Date(),
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);

    const events = await queryEvents(breakGlassPerson.personId);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      reason_code: 'inc-2026-906',
      outcome: 'denied',
      role_grant_id: null,
    });
    expect(JSON.parse(events[0]!.details)).toEqual({
      actor_id: compromised,
      event_count: 0,
      tenant_count: 0,
      window_from: '2026-11-01T00:00:00.000Z',
      window_to: '2026-12-01T00:00:00.000Z',
    });
  });

  it('refuses every other role and reads nothing for them (fails closed, AUD-6)', async () => {
    const url = `${ROUTE}?incidentRef=inc-2026-904&${WINDOW}&actorId=${compromised}`;
    for (const caller of [franchiseAdmin, privacyOfficer]) {
      const response = await get(url, caller);
      expect([403, 404]).toContain(response.statusCode);
      expect(JSON.stringify(response.json())).not.toContain(franchiseB);
      expect(await queryEvents(caller.personId)).toEqual([]);
    }
    const operator = { ...seeded.operator } as Member;
    expect([403, 404]).toContain((await get(url, operator)).statusCode);
  });

  it('refuses a query without a selector (400) and a window that is too long (422)', async () => {
    expect((await get(`${ROUTE}?incidentRef=inc-2026-905&${WINDOW}`, auditor)).statusCode).toBe(
      400,
    );
    const long = await get(
      `${ROUTE}?incidentRef=inc-2026-905&from=2026-01-01T00:00:00Z&to=2026-12-01T00:00:00Z&actorId=${compromised}`,
      auditor,
    );
    expect(long.statusCode).toBe(422);
    expect(long.json()).toMatchObject({ code: 'security.window_too_long' });
    // A tenant id or scope in the query is refused by the strict contract (API-1).
    expect(
      (
        await get(
          `${ROUTE}?incidentRef=inc-2026-905&${WINDOW}&actorId=${compromised}&tenantId=${franchiseA}`,
          auditor,
        )
      ).statusCode,
    ).toBe(400);
  });
});
