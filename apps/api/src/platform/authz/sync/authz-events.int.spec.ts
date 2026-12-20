import { randomBytes, randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type pg from 'pg';
import type { OperationalAlert } from '../../alerts/alerts.js';
import type { PersonPrincipal } from '../../auth/principal.js';
import { principalCacheKey } from '../../cache/cache-keys.js';
import { ValkeyCacheStore } from '../../cache/valkey-cache-store.js';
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
import {
  approvedDataHash,
  loadRefdata,
  readRefdataFiles,
  REFDATA_FIXTURES_DIR,
  validateRefdata,
} from '../../refdata/refdata-files.js';
import { applyRefdata } from '../../refdata/refdata-sync.js';
import { executeIdempotent, idempotencyRequestHash } from '../../idempotency/idempotency.js';
import {
  DomainEventConsumer,
  type EventSource,
  type ReceivedMessage,
} from '../../jobs/domain-event-consumer.js';
import { TenantJobQueue } from '../../jobs/tenant-job-queue.js';
import { TenantJobWorker } from '../../jobs/tenant-job-worker.js';
import { valkeyApiInfo, valkeyInfo } from '../../jobs/testing/valkey-container.js';
import { bullConnection } from '../../jobs/valkey-connection.js';
import { LocalKeyStore } from '../../key-store/testing/local-key-store.js';
import type { OutboxEnvelope } from '../../outbox/relay/event-publisher.js';
import { writeOutboxEvent } from '../../outbox/writer/outbox-writer.js';
import { loadCallerAccess } from '../caller-access.js';
import { AuthContextCache, MAX_CONTEXT_TTL_MS } from '../context/auth-context-cache.js';
import { liveGrantIdsFor } from '../guard/policy.guard.js';
import { MemoryCacheStore } from '../../cache/testing/memory-cache-store.js';
import { OpenFgaChecker, OpenFgaTupleStore } from '../openfga/openfga-clients.js';
import {
  createTestStore,
  startOpenFga,
  type StartedOpenFga,
} from '../testing/openfga-container.js';
import { AUTHZ_SYNC_JOBS, AUTHZ_SYNC_SUBSCRIPTIONS, authzSyncHandlers } from './authz-sync-jobs.js';
import { AuthzTupleSync } from './authz-tuple-sync.js';

// The tuple sync through the outbox (database design D13, D16; data model
// 4.3; threat model FGA-1, FGA-3, VK-1, VK-2, OBX-1; Milestone 0 task 13):
// the identity triggers write membership and grant events in the business
// transaction, the task-10 consumer turns them into tenant jobs on Valkey,
// and the job re-reads its source row under RLS before the sync rebuilds
// the person's tuples in a real OpenFGA. Also: a service principal writes
// outbox events and idempotency keys only as itself, and the signed context
// cache works on Valkey as the `api` ACL user.

const DB = 'scratch_authz_events';
const MANAGE = 'core.membership.manage';
/** franchise_admin in the starter catalog (fixed id, 20261219001200). */
const FRANCHISE_ADMIN_ROLE = '019b2a00-0000-7000-8000-000000000106';

function examplePrincipal(): PersonPrincipal {
  return {
    kind: 'person',
    accountId: randomUUID(),
    personId: randomUUID(),
    issuer: 'http://localhost:8180/realms/ivu',
    subject: 'example-subject',
    sessionId: 'example-session',
    clientId: 'ivu-staff',
    authenticationLevel: 'mfa',
    authenticatedAt: undefined,
  };
}

async function waitFor(check: () => Promise<boolean>, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error('timed out waiting for the condition');
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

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

interface OutboxRow {
  id: string;
  tenant_id: string;
  event_type: string;
  schema_version: string;
  aggregate_type: string;
  aggregate_id: string;
  actor_type: OutboxEnvelope['actorType'];
  actor_id: string | null;
  correlation_id: string | null;
  payload: Record<string, string>;
}

describe('OpenFGA sync from outbox events (D13, D16, TOP-5)', () => {
  const keyStore = new LocalKeyStore({ nodeEnv: 'test' });
  let fga: StartedOpenFga;
  let api: DatabaseClients;
  let worker: DatabaseClients;
  let relay: pg.Client;
  let store: OpenFgaTupleStore;
  let settings: Awaited<ReturnType<typeof createTestStore>>;
  let queue: TenantJobQueue;
  let jobWorker: TenantJobWorker;
  let consumer: DomainEventConsumer;
  const source = new FakeEventSource();
  const alerts: OperationalAlert[] = [];
  let franchiseA: string;
  let franchiseB: string;
  let operator: FakePerson;
  let runbook: { a: FakePerson; b: FakePerson };

  /** The outbox rows of one aggregate, read as the relay (the only reader, D13). */
  async function events(aggregateId: string): Promise<OutboxRow[]> {
    const result = await relay.query<OutboxRow>(
      `SELECT id::text, tenant_id::text, event_type, schema_version::text, aggregate_type,
              aggregate_id::text, actor_type, actor_id::text, correlation_id::text, payload
         FROM core.outbox WHERE aggregate_id = $1 ORDER BY id`,
      [aggregateId],
    );
    return result.rows;
  }

  function envelope(row: OutboxRow): OutboxEnvelope {
    return {
      id: row.id,
      tenantId: row.tenant_id,
      eventType: row.event_type,
      schemaVersion: Number(row.schema_version),
      aggregateType: row.aggregate_type,
      aggregateId: row.aggregate_id,
      actorType: row.actor_type,
      actorId: row.actor_id,
      correlationId: row.correlation_id,
      payload: row.payload,
      occurredAt: new Date().toISOString(),
    };
  }

  async function holderTuples(grantId: string) {
    return store.read({ object: `grant:${grantId}` });
  }

  async function newAdmin(tenantId: string): Promise<{ person: FakePerson; grantId: string }> {
    const person = await registerFakePerson(api, keyStore);
    const operatorAccess = await loadCallerAccess(api.writer, operator.personId);
    const membershipId = await joinTenant(
      api,
      staffContext(operator.personId, operatorAccess.tenantIds),
      api,
      keyStore,
      person,
      tenantId,
    );
    const grantId = await bootstrapGrant(DB, {
      tenantId,
      membershipId,
      roleCode: 'franchise_admin',
      requestedBy: runbook.a.personId,
      approvedBy: runbook.b.personId,
    });
    return { person, grantId };
  }

  beforeAll(async () => {
    fga = await startOpenFga();
    settings = await createTestStore(fga);
    store = new OpenFgaTupleStore(settings.sync);
    api = createTestClients('app_api', DB);
    worker = createTestClients('app_worker', DB);
    relay = await connect('app_outbox_relay', DB);
    const sync = new AuthzTupleSync({ db: worker.writer, store, alert: () => undefined });
    queue = new TenantJobQueue(
      `authz-sync-test-${randomUUID().slice(0, 8)}`,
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
        alert: (alert) => alerts.push(alert),
      },
    );
    void jobWorker.run();
    consumer = new DomainEventConsumer(source, queue, AUTHZ_SYNC_SUBSCRIPTIONS, {
      alert: (alert) => alerts.push(alert),
    });

    await seedTestCountry(DB);
    const seeded = await seedOperator(DB, api, keyStore);
    operator = seeded.operator;
    runbook = { a: seeded.runbookA, b: seeded.runbookB };
    franchiseA = await createNetworkTenant(DB, 'franchise', HQ_TENANT_ID, 'Example Franchise A');
    franchiseB = await createNetworkTenant(DB, 'franchise', HQ_TENANT_ID, 'Example Franchise B');
  }, 240_000);

  afterAll(async () => {
    await jobWorker?.close();
    await queue?.close();
    await relay?.end();
    await api?.close();
    await worker?.close();
    await fga?.container.stop();
  });

  it('writes the membership and grant events in the same transaction, IDs and codes only', async () => {
    const { person, grantId } = await newAdmin(franchiseA);

    const grantEvents = await events(grantId);
    expect(grantEvents).toHaveLength(1);
    expect(grantEvents[0]).toMatchObject({
      tenant_id: franchiseA,
      event_type: 'core.role_grant.approved',
      aggregate_type: 'core.role_grant',
      payload: {
        grant_id: grantId,
        person_id: person.personId,
        role_code: 'franchise_admin',
        status: 'approved',
      },
    });
    const membershipId = grantEvents[0]!.payload['membership_id']!;
    expect((await events(membershipId)).map((row) => row.event_type)).toEqual([
      'core.membership.created',
    ]);
  });

  it('turns the events into tuples through the consumer and a tenant job, and removes them on revocation', async () => {
    const { person, grantId } = await newAdmin(franchiseA);
    for (const row of await events(grantId)) source.deliver(envelope(row));

    await consumer.pollOnce();
    await waitFor(async () => (await holderTuples(grantId)).length === 1);
    expect(await store.read({ user: `grant:${grantId}#holder`, object: 'tenant:' })).toMatchObject([
      { relation: 'acts_down', object: `tenant:${franchiseA}` },
    ]);

    const operatorAccess = await loadCallerAccess(api.writer, operator.personId);
    await withTransactionContext(
      api.writer,
      staffContext(operator.personId, operatorAccess.tenantIds),
      (tx) =>
        tx.execute(
          sql`SELECT * FROM core.revoke_role_grant(${franchiseA}::uuid, ${grantId}::uuid,
                                                   'example_offboarding')`,
        ),
    );
    const revoked = (await events(grantId)).filter(
      (row) => row.event_type === 'core.role_grant.revoked',
    );
    expect(revoked).toHaveLength(1);
    expect(revoked[0]).toMatchObject({ actor_type: 'person', actor_id: operator.personId });
    source.deliver(envelope(revoked[0]!));

    await consumer.pollOnce();
    await waitFor(async () => (await holderTuples(grantId)).length === 0);
    expect(person.personId).toBeDefined();
  });

  it('denies a permission removed from a role within 60 s before any sync, then re-syncs the holders (review S1)', async () => {
    const { person, grantId } = await newAdmin(franchiseA);
    for (const row of await events(grantId)) source.deliver(envelope(row));
    await consumer.pollOnce();
    await waitFor(async () => (await holderTuples(grantId)).length === 1);
    let now = new Date();
    const contexts = new AuthContextCache({
      cache: new MemoryCacheStore(() => now),
      load: (personId) => loadCallerAccess(api.writer, personId),
      signingKey: randomBytes(32),
      now: () => now,
    });
    const checker = new OpenFgaChecker(settings.api, 50);
    const principal = { ...examplePrincipal(), personId: person.personId };
    const mayManage = async () =>
      checker.check({
        personId: person.personId,
        permission: MANAGE,
        object: { type: 'tenant', id: franchiseA },
        liveGrantIds: liveGrantIdsFor(await contexts.load(principal), MANAGE),
        now,
      });
    expect(await mayManage()).toBe(true);

    // The control plane removes the permission from the role (app_refdata_sync).
    const refdata = await connect('app_refdata_sync', DB);
    try {
      await refdata.query(
        `DELETE FROM core.role_permissions
          WHERE permission_code = $1
            AND role_id = (SELECT id FROM core.roles WHERE code = 'franchise_admin')`,
        [MANAGE],
      );
      now = new Date(now.getTime() + MAX_CONTEXT_TTL_MS);
      // Tuples still name the permission; the reloaded context does not.
      expect(await mayManage()).toBe(false);

      const roleEvents = (await events(FRANCHISE_ADMIN_ROLE)).filter(
        (row) => row.event_type === 'core.role.access_changed',
      );
      expect(roleEvents.at(-1)).toMatchObject({
        tenant_id: HQ_TENANT_ID,
        actor_type: 'system',
        payload: { role_id: FRANCHISE_ADMIN_ROLE },
      });
      source.deliver(envelope(roleEvents.at(-1)!));
      await consumer.pollOnce();
      await waitFor(async () => {
        const [binding] = await store.read({ user: `grant:${grantId}#holder`, object: 'tenant:' });
        const permissions = (binding?.condition?.context['role_permissions'] ?? []) as string[];
        return binding !== undefined && !permissions.includes(MANAGE);
      });
    } finally {
      await refdata.query(
        `INSERT INTO core.role_permissions (role_id, permission_code)
         SELECT id, $1 FROM core.roles WHERE code = 'franchise_admin' ON CONFLICT DO NOTHING`,
        [MANAGE],
      );
      await refdata.end();
    }
  });

  it('follows a role-catalog change applied by the reference-data sync (Milestone 1 task 1)', async () => {
    const { grantId } = await newAdmin(franchiseA);
    for (const row of await events(grantId)) source.deliver(envelope(row));
    await consumer.pollOnce();
    await waitFor(async () => (await holderTuples(grantId)).length === 1);
    const permissionsOf = async () => {
      const [binding] = await store.read({ user: `grant:${grantId}#holder`, object: 'tenant:' });
      return (binding?.condition?.context['role_permissions'] ?? []) as string[];
    };
    expect(await permissionsOf()).toContain(MANAGE);

    // A reviewed change to the files (with its approver record) removes the
    // permission from franchise_admin; the sync applies it as app_refdata_sync.
    const files = structuredClone(await readRefdataFiles());
    const catalog = files['role-catalog.json'] as {
      roles: { code: string; permissions: string[] }[];
      approvals: unknown[];
    };
    const admin = catalog.roles.find((role) => role.code === 'franchise_admin')!;
    admin.permissions = admin.permissions.filter((code) => code !== MANAGE);
    catalog.approvals.push({
      id: 'example-change',
      summary: 'Example change for a test',
      preparedBy: 'lead_agent',
      approver: 'owner',
      pullRequest: 1,
      dataSha256: approvedDataHash(catalog as unknown as Record<string, unknown>),
    });
    const sync = createTestClients('app_refdata_sync', DB);
    try {
      const before = (await events(FRANCHISE_ADMIN_ROLE)).length;
      await applyRefdata(
        sync.writerPool,
        validateRefdata(files, await readRefdataFiles(REFDATA_FIXTURES_DIR)),
      );
      const roleEvents = (await events(FRANCHISE_ADMIN_ROLE)).slice(before);
      expect(roleEvents.map((row) => row.event_type)).toEqual(['core.role.access_changed']);

      source.deliver(envelope(roleEvents[0]!));
      await consumer.pollOnce();
      await waitFor(async () => !(await permissionsOf()).includes(MANAGE));
    } finally {
      // Back to the committed catalog for the other tests.
      await applyRefdata(sync.writerPool, await loadRefdata({ fixtures: { nodeEnv: 'test' } }));
      await sync.close();
    }
  });

  it('emits one role event per changed role and statement, also from a migration session (R2-N3, R2-DN3)', async () => {
    const board = '019b2a00-0000-7000-8000-00000000010d';
    const privacy = '019b2a00-0000-7000-8000-00000000010e';
    const before = (await events(board)).length + (await events(privacy)).length;
    const owner = await connect('app_migrator', DB);
    try {
      // One statement changing two roles twice over (status, then back).
      await owner.query(`UPDATE core.roles SET status = 'retired' WHERE id = ANY ($1::uuid[])`, [
        [board, privacy],
      ]);
      await owner.query(`UPDATE core.roles SET status = 'active' WHERE id = ANY ($1::uuid[])`, [
        [board, privacy],
      ]);
      // A change that does not affect access emits nothing. (A no-op update
      // is refused by the reference-row guard, so the name really changes.)
      await owner.query(`UPDATE core.roles SET name = name || ' (example)' WHERE id = $1`, [board]);
      await owner.query(
        `UPDATE core.roles SET name = pg_catalog.replace(name, ' (example)', '') WHERE id = $1`,
        [board],
      );
    } finally {
      await owner.end();
    }
    const after = [...(await events(board)), ...(await events(privacy))];

    expect(after.length - before).toBe(4);
    expect(new Set(after.map((row) => row.event_type))).toEqual(
      new Set(['core.role.access_changed']),
    );
  });

  it('runs many role re-syncs at once without exhausting the job pool, and other sync jobs still run (R3-S1)', async () => {
    // A worker with more concurrent jobs than its pool has connections
    // (2): a role job that re-synced inside its own transaction would wait
    // for a connection it could never get.
    const pool = createTestClients('app_worker', DB);
    const busyQueue = new TenantJobQueue(
      `authz-sync-roles-${randomUUID().slice(0, 8)}`,
      bullConnection(valkeyInfo()),
      { attempts: 1 },
    );
    const sync = new AuthzTupleSync({ db: pool.writer, store, alert: () => undefined });
    const busyWorker = new TenantJobWorker(
      busyQueue,
      bullConnection(valkeyInfo()),
      pool.writer,
      authzSyncHandlers(sync),
      { concurrency: 6, alert: (alert) => alerts.push(alert) },
    );
    void busyWorker.run();
    try {
      const { grantId } = await newAdmin(franchiseA);
      const roles = ['103', '104', '106', '109', '10a', '10d'].map(
        (suffix) => `019b2a00-0000-7000-8000-000000000${suffix}`,
      );
      for (const role of roles) {
        await busyQueue.add(AUTHZ_SYNC_JOBS.role, { tenantId: HQ_TENANT_ID, sourceId: role });
      }
      await busyQueue.add(AUTHZ_SYNC_JOBS.grant, { tenantId: franchiseA, sourceId: grantId });

      await waitFor(async () => {
        const counts = await busyQueue.queue.getJobCounts('completed', 'failed');
        return (counts.completed ?? 0) + (counts.failed ?? 0) === roles.length + 1;
      }, 60_000);

      const counts = await busyQueue.queue.getJobCounts('completed', 'failed');
      expect(counts).toMatchObject({ completed: roles.length + 1, failed: 0 });
      expect(await holderTuples(grantId)).toHaveLength(1);
    } finally {
      await busyWorker.close();
      await busyQueue.close();
      await pool.close();
    }
  });

  it('refuses a forged job whose tenant does not own the grant, and writes nothing (VK-2)', async () => {
    const { grantId } = await newAdmin(franchiseA);
    alerts.length = 0;

    await queue.add(AUTHZ_SYNC_JOBS.grant, { tenantId: franchiseB, sourceId: grantId });

    await waitFor(async () => alerts.some((alert) => alert.code === 'job-tenant-mismatch'));
    expect(await holderTuples(grantId)).toEqual([]);
  });

  it('binds a service principal’s outbox events and idempotency keys to that service (OBX-1)', async () => {
    const service = '01900000-0000-7000-8000-0000000000f1';
    const other = '01900000-0000-7000-8000-0000000000f2';
    const context = {
      tenantIds: [franchiseA],
      personId: null,
      servicePrincipalId: service,
      scopeAll: false,
    };
    const event = (actorId: string) => ({
      tenantId: franchiseA,
      actor: { type: 'service' as const, id: actorId },
      eventType: 'core.membership.changed',
      aggregateType: 'core.membership',
      aggregateId: randomUUID(),
      payload: { membership_id: randomUUID(), person_id: randomUUID(), status: 'active' },
    });

    await withTransactionContext(api.writer, context, (tx) => writeOutboxEvent(tx, event(service)));
    expect(
      (
        await failureOf(
          withTransactionContext(api.writer, context, (tx) => writeOutboxEvent(tx, event(other))),
        )
      ).code,
    ).toBe('42501');
    expect(
      (
        await failureOf(
          withTransactionContext(api.writer, staffContext(operator.personId, [franchiseA]), (tx) =>
            writeOutboxEvent(tx, event(service)),
          ),
        )
      ).code,
    ).toBe('42501');

    const request = {
      tenantId: franchiseA,
      principalId: service,
      key: `example-key-${randomUUID().slice(0, 8)}`,
      route: 'POST /v1/example',
      requestHash: idempotencyRequestHash({ method: 'POST', route: '/v1/example', body: {} }),
    };
    const run = () =>
      executeIdempotent(api.writer, context, request, async () => ({
        result: { statusCode: 201, resourceType: 'example', resourceId: randomUUID() },
        value: 'ran',
      }));
    const first = await run();
    const second = await run();
    expect(first.replayed).toBe(false);
    expect(second.replayed).toBe(true);
  });

  it('keeps the signed auth context on Valkey as the api user, under ivu:api: keys only (VK-1)', async () => {
    const cache = new ValkeyCacheStore(valkeyApiInfo());
    try {
      const principal: PersonPrincipal = {
        kind: 'person',
        accountId: randomUUID(),
        personId: operator.personId,
        issuer: 'http://localhost:8180/realms/ivu',
        subject: 'example-subject',
        sessionId: 'example-session',
        clientId: 'ivu-staff',
        authenticationLevel: 'mfa',
        authenticatedAt: undefined,
      };
      const loads: string[] = [];
      const contexts = new AuthContextCache({
        cache,
        load: (personId) => {
          loads.push(personId);
          return loadCallerAccess(api.writer, personId);
        },
        signingKey: randomBytes(32),
      });

      const first = await contexts.load(principal);
      const second = await contexts.load(principal);

      expect(loads).toHaveLength(1);
      expect(second.tenantIds).toEqual(first.tenantIds);
      expect(await cache.get(principalCacheKey(principal, 'authz-context-v2'))).toMatch(
        /^[\w-]+\./,
      );
    } finally {
      await cache.close();
    }
  });
});
