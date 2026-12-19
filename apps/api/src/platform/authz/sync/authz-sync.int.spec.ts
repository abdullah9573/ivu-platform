import { randomBytes } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { PersonPrincipal } from '../../auth/principal.js';
import { MemoryCacheStore } from '../../cache/testing/memory-cache-store.js';
import type { DatabaseClients } from '../../db/clients.js';
import { withTransactionContext } from '../../db/context/transaction-context.js';
import { HQ_TENANT_ID } from '../../db/hq-tenant.js';
import {
  bootstrapGrant,
  createNetworkTenant,
  failureOf,
  joinTenant,
  registerFakePerson,
  seedOperator,
  seedTestCountry,
  staffContext,
  type FakePerson,
} from '../../db/testing/identity-fixtures.js';
import { connect, createTestClients } from '../../db/testing/test-database.js';
import { LocalKeyStore } from '../../key-store/testing/local-key-store.js';
import { loadCallerAccess } from '../caller-access.js';
import { AuthContextCache, MAX_CONTEXT_TTL_MS } from '../context/auth-context-cache.js';
import { AuthzAuditWriter } from '../guard/authz-audit.js';
import { PERMISSION_REGISTRY } from '../guard/permission-registry.js';
import { OpenFgaChecker, OpenFgaTupleStore } from '../openfga/openfga-clients.js';
import {
  TEST_LIST_OBJECTS_MAX_RESULTS,
  createTestStore,
  startOpenFga,
  type StartedOpenFga,
} from '../testing/openfga-container.js';
import { AuthzTupleSync, type AuthzSyncAlert } from './authz-tuple-sync.js';

// The tuple sync, the drift check and revocation against a real database
// and a real OpenFGA (database design D16; threat model FGA-1, FGA-3, FGA-5,
// TOP-5; Milestone 0 task 13 "Done when": a revoked grant is denied within
// 60 seconds; injected drift is repaired).

const DB = 'scratch_authz';
const MANAGE = 'core.membership.manage';

describe('OpenFGA tuple sync and drift check (D16, TOP-5)', () => {
  const keyStore = new LocalKeyStore({ nodeEnv: 'test' });
  let fga: StartedOpenFga;
  let api: DatabaseClients;
  let worker: DatabaseClients;
  let checker: OpenFgaChecker;
  let store: OpenFgaTupleStore;
  let sync: AuthzTupleSync;
  let alerts: AuthzSyncAlert[];
  let franchiseA: string;
  let centreA: string;
  let franchiseB: string;
  let operator: FakePerson;
  let admin: FakePerson;
  let adminGrant: string;

  function principal(person: FakePerson): PersonPrincipal {
    return {
      kind: 'person',
      accountId: '01900000-0000-7000-8000-0000000000e1',
      personId: person.personId,
      issuer: 'http://localhost:8180/realms/ivu',
      subject: person.subject ?? 'example-subject',
      sessionId: 'example-session',
      clientId: 'ivu-staff',
      authenticationLevel: 'mfa',
      authenticatedAt: undefined,
    };
  }

  async function mayManage(personId: string, tenantId: string, liveGrantIds: string[]) {
    return checker.check({
      personId,
      permission: MANAGE,
      object: { type: 'tenant', id: tenantId },
      liveGrantIds,
      now: new Date(),
    });
  }

  beforeAll(async () => {
    fga = await startOpenFga();
    const settings = await createTestStore(fga);
    checker = new OpenFgaChecker(settings.api, TEST_LIST_OBJECTS_MAX_RESULTS);
    store = new OpenFgaTupleStore(settings.sync);
    api = createTestClients('app_api', DB);
    worker = createTestClients('app_worker', DB);
    alerts = [];
    sync = new AuthzTupleSync({ db: worker.writer, store, alert: (alert) => alerts.push(alert) });

    await seedTestCountry(DB);
    const seeded = await seedOperator(DB, api, keyStore);
    operator = seeded.operator;
    franchiseA = await createNetworkTenant(DB, 'franchise', HQ_TENANT_ID, 'Example Franchise A');
    centreA = await createNetworkTenant(DB, 'centre', franchiseA, 'Example Centre A');
    franchiseB = await createNetworkTenant(DB, 'franchise', HQ_TENANT_ID, 'Example Franchise B');

    admin = await registerFakePerson(api, keyStore);
    const operatorAccess = await loadCallerAccess(api.writer, operator.personId);
    const membershipId = await joinTenant(
      api,
      staffContext(operator.personId, operatorAccess.tenantIds),
      api,
      keyStore,
      admin,
      franchiseA,
    );
    adminGrant = await bootstrapGrant(DB, {
      tenantId: franchiseA,
      membershipId,
      roleCode: 'franchise_admin',
      requestedBy: seeded.runbookA.personId,
      approvedBy: seeded.runbookB.personId,
    });
    for (const tenant of [franchiseA, centreA, franchiseB]) await sync.syncTenant(tenant);
  }, 240_000);

  afterAll(async () => {
    await api?.close();
    await worker?.close();
    await fga?.container.stop();
  });

  it('writes a person’s tuples from their grants, so the model decides from core', async () => {
    const result = await sync.syncPerson(admin.personId);

    expect(result).toMatchObject({ written: 2, deleted: 0, skipped: [] });
    expect(await mayManage(admin.personId, franchiseA, [adminGrant])).toBe(true);
    expect(await mayManage(admin.personId, centreA, [adminGrant])).toBe(true);
    expect(await mayManage(admin.personId, franchiseB, [adminGrant])).toBe(false);
    // A second run finds nothing to change (retries are safe).
    expect(await sync.syncPerson(admin.personId)).toMatchObject({ written: 0, deleted: 0 });
  });

  it('denies a revoked grant within 60 seconds, even before its tuples are deleted (TEN-04)', async () => {
    await sync.syncPerson(admin.personId);
    let now = new Date();
    const contexts = new AuthContextCache({
      cache: new MemoryCacheStore(() => now),
      load: (personId) => loadCallerAccess(api.writer, personId),
      signingKey: randomBytes(32),
      now: () => now,
    });
    const live = async () => (await contexts.load(principal(admin))).grants.map((g) => g.id);
    expect(await mayManage(admin.personId, franchiseA, await live())).toBe(true);

    const operatorAccess = await loadCallerAccess(api.writer, operator.personId);
    await withTransactionContext(
      api.writer,
      staffContext(operator.personId, operatorAccess.tenantIds),
      (tx) =>
        tx.execute(
          sql`SELECT * FROM core.revoke_role_grant(${franchiseA}::uuid, ${adminGrant}::uuid,
                                                   'example_offboarding')`,
        ),
    );
    now = new Date(now.getTime() + MAX_CONTEXT_TTL_MS);

    expect(await mayManage(admin.personId, franchiseA, await live())).toBe(false);
    // The revocation event's sync then removes the tuples themselves.
    expect(await sync.syncPerson(admin.personId)).toMatchObject({ written: 0, deleted: 2 });
    expect(await store.read({ object: `grant:${adminGrant}` })).toEqual([]);
  });

  it('repairs injected drift, records the run and alerts (FGA-1, D16)', async () => {
    const intruder = '01900000-0000-7000-8000-0000000000aa';
    const operatorGrant = (await loadCallerAccess(api.writer, operator.personId)).grants[0]!.id;
    await sync.checkDrift();
    alerts.length = 0;
    // A tuple written outside the sync path, and an expected one removed.
    await store.apply({
      writes: [{ user: `tenant:${franchiseB}`, relation: 'parent', object: `tenant:${intruder}` }],
      deletes: [
        { user: `tenant:${HQ_TENANT_ID}`, relation: 'parent', object: `tenant:${franchiseA}` },
      ],
    });
    expect(await mayManage(operator.personId, centreA, [operatorGrant])).toBe(false);

    const repaired = await sync.checkDrift();
    const again = await sync.checkDrift();

    expect(repaired).toMatchObject({ status: 'repaired', missing: 1, extra: 1, repaired: 2 });
    expect(again).toMatchObject({ status: 'in_sync', missing: 0, extra: 0 });
    expect(await mayManage(operator.personId, centreA, [operatorGrant])).toBe(true);
    expect(alerts.map((alert) => alert.code)).toEqual(['authz-drift-repaired']);
    const runs = await worker.writer.execute<{ status: string; missing: string; extra: string }>(
      sql`SELECT status, missing::text, extra::text FROM core.authz_sync_runs
           ORDER BY finished_at DESC, id DESC LIMIT 2`,
    );
    expect(runs.rows).toEqual([
      { status: 'in_sync', missing: '0', extra: '0' },
      { status: 'repaired', missing: '1', extra: '1' },
    ]);
  });

  it('deletes and alerts a planted object-to-tenant tuple: no module owns one in Milestone 0 (review P2, FGA-1)', async () => {
    const section = '01900000-0000-7000-8000-0000000000dd';
    // Start in sync, then plant a forged tuple putting a section under a
    // franchise: with a grant on that franchise it would reach the section
    // through `acts from tenant`.
    await sync.checkDrift();
    alerts.length = 0;
    await store.apply({
      writes: [{ user: `tenant:${franchiseA}`, relation: 'tenant', object: `section:${section}` }],
      deletes: [],
    });

    const run = await sync.checkDrift();

    expect(run).toMatchObject({ status: 'repaired', extra: 1, missing: 0 });
    expect(await store.read({ object: `section:${section}` })).toEqual([]);
    expect(alerts.map((alert) => alert.code).sort()).toEqual([
      'authz-drift-repaired',
      'authz-foreign-tuple',
    ]);
    expect(alerts.find((alert) => alert.code === 'authz-foreign-tuple')?.message).toContain(
      `section:${section}#tenant@tenant:${franchiseA}`,
    );
  });

  it('reports many foreign tuples in one capped alert (review R3-S3)', async () => {
    await sync.checkDrift();
    alerts.length = 0;
    const planted = Array.from({ length: 25 }, (_, index) => ({
      user: `tenant:${franchiseA}`,
      relation: 'tenant',
      object: `section:01900000-0000-7000-8000-${(0xe00 + index).toString(16).padStart(12, '0')}`,
    }));
    await store.apply({ writes: planted, deletes: [] });

    const run = await sync.checkDrift();

    expect(run).toMatchObject({ extra: 25 });
    const foreign = alerts.filter((alert) => alert.code === 'authz-foreign-tuple');
    expect(foreign).toHaveLength(1);
    expect(foreign[0]!.message).toMatch(
      /^Deleted 25 tuple\(s\) written outside the sync \(first 20 shown\)/,
    );
    expect(foreign[0]!.message.split('section:')).toHaveLength(21);
  });

  it('records a failed drift check when OpenFGA cannot be reached, and alerts', async () => {
    const broken = new AuthzTupleSync({
      db: worker.writer,
      store: {
        read: () => Promise.reject(new Error('unreachable')),
        apply: () => Promise.resolve(),
      },
      alert: (alert) => alerts.push(alert),
    });
    alerts.length = 0;

    expect(await broken.checkDrift()).toMatchObject({
      status: 'failed',
      errorCode: 'drift_check_error',
    });
    expect(alerts.map((alert) => alert.code)).toEqual(['authz-drift-check-failed']);
  });

  it('lets only the worker read the grant facts (cross-tenant read, D3)', async () => {
    const failure = await failureOf(
      api.writer.execute(sql`SELECT * FROM core.authz_grant_facts(NULL)`),
    );
    expect(failure.code).toBe('42501');
  });

  it('declares only permission codes that exist in the catalog', async () => {
    const rows = await api.writer.execute<{ code: string }>(sql`SELECT code FROM core.permissions`);
    const catalog = new Set(rows.rows.map((row) => row.code));
    const declared = Object.entries(PERMISSION_REGISTRY)
      .filter(([, definition]) => !definition.self)
      .map(([code]) => code);

    expect(declared.filter((code) => !catalog.has(code))).toEqual([]);
  });

  it('writes denied checks and all-tenant scope use to the HQ audit stream (FGA-5, D3)', async () => {
    const audit = new AuthzAuditWriter(api.writer);
    const before = await auditCount();
    await audit.denied({
      principal: principal(admin),
      permission: MANAGE,
      reason: 'not_permitted',
      object: { type: 'tenant', id: franchiseB },
      route: '/v1/tenants/:id',
      occurredAt: new Date(),
    });
    await audit.globalScopeUsed({
      principal: principal(operator),
      permission: 'sis.record.manage',
      grantId: (await loadCallerAccess(api.writer, operator.personId)).grants[0]!.id,
      occurredAt: new Date(),
    });

    expect((await auditCount()) - before).toBe(2);
  });

  async function auditCount(): Promise<number> {
    // The sealer reads every stream (its own policy); RLS hides them from the owner.
    const owner = await connect('app_audit_sealer', DB);
    try {
      const result = await owner.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM audit.events
          WHERE tenant_id = $1 AND action IN ('core.authz.denied', 'core.global_scope.used')`,
        [HQ_TENANT_ID],
      );
      return Number(result.rows[0]!.n);
    } finally {
      await owner.end();
    }
  }
});
