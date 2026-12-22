import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type pg from 'pg';
import type { OperationalAlert } from '../alerts/alerts.js';
import { newTenantId } from '../audit/testing/audit-fixtures.js';
import { withTransactionContext, type DatabaseClients } from '../db/index.js';
import { HQ_TENANT_ID } from '../db/hq-tenant.js';
import { hqGlobalScope } from '../db/testing/tenancy-fixtures.js';
import { connect, createTestClients } from '../db/testing/test-database.js';
import { OutboxRelay } from './relay/outbox-relay.js';
import { InMemoryEventPublisher } from './testing/in-memory-event-publisher.js';
import {
  commitFixtureEvent,
  outboxRows,
  waitForRelayableEvents,
  writeFixtureEvent,
} from './testing/outbox-fixtures.js';

// The transactional outbox and its relay against a real PostgreSQL (database
// design D10, D12, D13; threat model OBX-1 to OBX-4; Milestone 0 task 10).
// scratch_outbox is a copy of the migrated database used only by this file.

const DB = 'scratch_outbox';

function sqlState(error: unknown): string | undefined {
  let current: unknown = error;
  while (current instanceof Error) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string') return code;
    current = current.cause;
  }
  return undefined;
}

async function failure(work: Promise<unknown>): Promise<{ code?: string; message: string }> {
  try {
    await work;
  } catch (error) {
    let message = error instanceof Error ? error.message : String(error);
    let current: unknown = error;
    while (current instanceof Error && current.cause instanceof Error) {
      const cause: Error = current.cause;
      message = `${message} | ${cause.message}`;
      current = cause;
    }
    return { code: sqlState(error), message };
  }
  throw new Error('expected the statement to fail');
}

/** Opens a transaction that writes one event and stays open until commit(). */
function openTransaction(
  worker: DatabaseClients,
  tenantId: string,
): { written: Promise<string>; commit: () => Promise<string> } {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let announce!: (id: string) => void;
  const written = new Promise<string>((resolve) => {
    announce = resolve;
  });
  const done = withTransactionContext(
    worker.writer,
    { tenantIds: [tenantId], personId: null, scopeAll: false },
    async (tx) => {
      const id = await writeFixtureEvent(tx, tenantId);
      announce(id);
      await gate;
      return id;
    },
  );
  return {
    written,
    commit: async () => {
      release();
      return done;
    },
  };
}

describe('transactional outbox (D13, OBX-1 to OBX-4)', () => {
  let worker: DatabaseClients;
  let relayClients: DatabaseClients;
  let relayPool: pg.Pool;
  let migrator: pg.Client;

  function relay(
    publisher: InMemoryEventPublisher,
    options: Partial<{
      now: () => Date;
      alerts: OperationalAlert[];
      name: string;
      publishBudgetMs: number;
    }> = {},
  ): OutboxRelay {
    return new OutboxRelay(relayPool, {
      relayName: options.name ?? `test-${randomUUID().slice(0, 8)}`,
      publisher,
      alert: (alert) => options.alerts?.push(alert),
      ...(options.now === undefined ? {} : { now: options.now }),
      ...(options.publishBudgetMs === undefined
        ? {}
        : { publishBudgetMs: options.publishBudgetMs }),
    });
  }

  beforeAll(async () => {
    worker = createTestClients('app_worker', DB);
    relayClients = createTestClients('app_outbox_relay', DB);
    relayPool = relayClients.writerPool;
    migrator = await connect('app_migrator', DB);
  });

  afterAll(async () => {
    await worker.close();
    await relayClients.close();
    await migrator.end();
  });

  describe('writing', () => {
    it('writes the event in the business transaction and leaves nothing when it rolls back', async () => {
      const tenant = newTenantId();
      const committed = await commitFixtureEvent(worker, tenant);
      let rolledBack = '';
      await expect(
        withTransactionContext(
          worker.writer,
          { tenantIds: [tenant], personId: null, scopeAll: false },
          async (tx) => {
            rolledBack = await writeFixtureEvent(tx, tenant);
            throw new Error('business rule failed');
          },
        ),
      ).rejects.toThrow('business rule failed');

      const rows = await outboxRows(relayPool, [committed, rolledBack]);
      expect(rows.map((row) => row.aggregate_id)).toEqual([committed]);
      expect(rows[0]!.tenant_id).toBe(tenant);
    });

    it('refuses an event for a tenant outside the transaction scope (TEN-01)', async () => {
      const own = newTenantId();
      const other = newTenantId();
      const result = await failure(
        withTransactionContext(
          worker.writer,
          { tenantIds: [own], personId: null, scopeAll: false },
          (tx) => writeFixtureEvent(tx, other),
        ),
      );
      expect(result.code).toBe('42501');
    });

    it('binds the actor to the caller and refuses tenant-tree events from app roles (OBX-1, S6, SF-2)', async () => {
      const tenant = newTenantId();
      const insert = (actorType: string, actorId: string | null, eventType: string) =>
        failure(
          withTransactionContext(
            worker.writer,
            { tenantIds: [tenant], personId: null, scopeAll: false },
            (tx) =>
              tx.execute(
                sql`INSERT INTO core.outbox (tenant_id, actor_type, actor_id, event_type,
                                             aggregate_type, aggregate_id, payload)
                    VALUES (${tenant}::uuid, ${actorType}, ${actorId}::uuid, ${eventType},
                            'core.tenant', ${randomUUID()}::uuid, '{}'::jsonb)`,
              ),
          ),
        );
      // app_worker writes only as the system.
      expect((await insert('person', randomUUID(), 'core.fixture.happened')).code).toBe('42501');
      expect((await insert('service', randomUUID(), 'core.fixture.happened')).code).toBe('42501');
      // Tree events come only from the tree functions.
      expect((await insert('system', null, 'core.tenant.created')).code).toBe('42501');
    });

    it('sets id and writer_xid only by their defaults (D12 rule on insert-time columns)', async () => {
      const tenant = newTenantId();
      for (const column of ['id', 'writer_xid', 'created_at']) {
        const value =
          column === 'writer_xid'
            ? sql`pg_current_xact_id()`
            : column === 'id'
              ? sql`app.uuidv7()`
              : sql`now()`;
        const result = await failure(
          withTransactionContext(
            worker.writer,
            { tenantIds: [tenant], personId: null, scopeAll: false },
            (tx) =>
              tx.execute(
                sql`INSERT INTO core.outbox (tenant_id, ${sql.identifier(column)}, actor_type,
                                             event_type, aggregate_type, aggregate_id, payload)
                    VALUES (${tenant}::uuid, ${value}, 'system', 'core.fixture.happened',
                            'core.fixture', ${randomUUID()}::uuid, '{}'::jsonb)`,
              ),
          ),
        );
        expect(result.code, column).toBe('42501');
      }
    });

    it('refuses free text, nested values and unknown shapes in the payload (OBX-2, TOP-8)', async () => {
      const tenant = newTenantId();
      for (const payload of [
        '{"name": "Example Person"}',
        '{"contact": "someone@example.com"}',
        '{"nested": {"a": "b"}}',
        '{"list": ["a"]}',
        '"not an object"',
        '{"Bad Key": "x"}',
      ]) {
        const result = await failure(
          withTransactionContext(
            worker.writer,
            { tenantIds: [tenant], personId: null, scopeAll: false },
            (tx) =>
              tx.execute(
                sql`INSERT INTO core.outbox (tenant_id, actor_type, event_type, aggregate_type,
                                             aggregate_id, payload)
                    VALUES (${tenant}::uuid, 'system', 'core.fixture.happened', 'core.fixture',
                            ${randomUUID()}::uuid, ${payload}::jsonb)`,
              ),
          ),
        );
        expect(result.code, payload).toBe('23514');
        expect(result.message, payload).toMatch(/outbox\.payload_/);
      }
    });

    it('is append-only: the relay cannot change rows and even the owner cannot truncate (D8)', async () => {
      const tenant = newTenantId();
      await commitFixtureEvent(worker, tenant);

      const update = await failure(
        relayPool.query(`UPDATE core.outbox SET event_type = 'core.fixture.changed'`),
      );
      expect(update.code).toBe('42501');
      const remove = await failure(relayPool.query('DELETE FROM core.outbox'));
      expect(remove.code).toBe('42501');

      const truncate = await failure(migrator.query('TRUNCATE core.outbox'));
      expect(truncate.message).toMatch(/append-only/);
      const { rows } = await migrator.query<{ child: string }>(
        `SELECT inhrelid::regclass::text AS child FROM pg_catalog.pg_inherits
          WHERE inhparent = 'core.outbox'::regclass ORDER BY 1 LIMIT 1`,
      );
      const child = await failure(migrator.query(`TRUNCATE ${rows[0]!.child}`));
      expect(child.message).toMatch(/append-only/);
    });
  });

  describe('relay', () => {
    it('publishes in (writer_xid, id) order and never skips a transaction that commits late (OBX-3)', async () => {
      const tenant = newTenantId();
      const publisher = new InMemoryEventPublisher();
      const relayer = relay(publisher);
      // Publish everything written before this test, so the run below sees only ours.
      await waitForRelayableEvents(relayPool);
      while (((await relayer.relayOnce()) as { published: number }).published > 0) {
        /* drain */
      }
      publisher.delivered.length = 0;

      const late = openTransaction(worker, tenant);
      const lateId = await late.written;
      const early = await commitFixtureEvent(worker, tenant);

      // The early event committed, but a transaction with a lower xid is
      // still open: the horizon holds the relay before both. No wait here:
      // it would never end while that transaction is open.
      await relayer.relayOnce();
      expect(publisher.delivered.map((event) => event.aggregateId)).toEqual([]);

      await late.commit();
      await waitForRelayableEvents(relayPool);
      await relayer.relayOnce();
      expect(publisher.delivered.map((event) => event.aggregateId)).toEqual([lateId, early]);

      // Each event is published once: a further run sends nothing again.
      await relayer.relayOnce();
      expect(publisher.delivered).toHaveLength(2);
      expect(publisher.delivered[0]).toMatchObject({
        tenantId: tenant,
        eventType: 'core.fixture.happened',
        aggregateType: 'core.fixture',
        actorType: 'system',
        payload: { thing_id: lateId, kind: 'example' },
      });
    });

    it('delivers at least once: a failed or unconfirmed publish is sent again, never skipped (OBX-4)', async () => {
      const publisher = new InMemoryEventPublisher();
      const alerts: OperationalAlert[] = [];
      const relayer = relay(publisher, { alerts });
      await waitForRelayableEvents(relayPool);
      while (((await relayer.relayOnce()) as { published: number }).published > 0) {
        /* drain */
      }
      publisher.delivered.length = 0;
      // Draining may raise `outbox-lag` for events the migrations wrote (the
      // role-catalog events of 20261219002700, task 14); only the alerts of
      // this test's own events count.
      alerts.length = 0;
      const tenant = newTenantId();
      const ids = [
        await commitFixtureEvent(worker, tenant),
        await commitFixtureEvent(worker, tenant),
        await commitFixtureEvent(worker, tenant),
      ];
      await waitForRelayableEvents(relayPool);

      publisher.failNext = true;
      expect(await relayer.relayOnce()).toMatchObject({ status: 'done', published: 0 });
      publisher.confirmAtMost = 1;
      expect(await relayer.relayOnce()).toMatchObject({ published: 1, unconfirmed: 2 });
      // A lost acknowledgement: the bus got the events, the cursor did not move.
      publisher.dropAcks = true;
      expect(await relayer.relayOnce()).toMatchObject({ published: 0, unconfirmed: 2 });
      expect(await relayer.relayOnce()).toMatchObject({ published: 2, unconfirmed: 0 });

      const delivered = publisher.delivered.map((event) => event.aggregateId);
      expect(delivered).toEqual([ids[0], ids[1], ids[2], ids[1], ids[2]]);
      // Duplicates carry the same event id, which consumers deduplicate on.
      expect(new Set(publisher.ids()).size).toBe(3);
      expect(alerts.map((alert) => alert.code)).toEqual([
        'outbox-publish-failed',
        'outbox-publish-partial',
        'outbox-publish-partial',
      ]);
    });

    it('keeps each pass inside its time budget and moves the cursor over what a slow bus confirmed (R2-S1)', async () => {
      const publisher = new InMemoryEventPublisher();
      const relayer = relay(publisher, { publishBudgetMs: 500 });
      await waitForRelayableEvents(relayPool);
      while (((await relayer.relayOnce()) as { published: number }).published > 0) {
        /* drain */
      }
      publisher.delivered.length = 0;
      const tenant = newTenantId();
      const ids: string[] = [];
      for (let index = 0; index < 6; index += 1) ids.push(await commitFixtureEvent(worker, tenant));
      await waitForRelayableEvents(relayPool);

      publisher.delayPerEventMs = 200;
      const started = Date.now();
      const first = await relayer.relayOnce();
      expect(Date.now() - started).toBeLessThan(2_000);
      expect(first).toMatchObject({ status: 'done', published: 2, unconfirmed: 4 });

      publisher.delayPerEventMs = 0;
      await relayer.relayOnce();
      expect(publisher.delivered.map((event) => event.aggregateId)).toEqual(ids);
    });

    it('raises an outbox-lag alert when the oldest unpublished event is older than 30 s (D16)', async () => {
      const publisher = new InMemoryEventPublisher();
      const alerts: OperationalAlert[] = [];
      await commitFixtureEvent(worker, newTenantId());
      const relayer = relay(publisher, { alerts, now: () => new Date(Date.now() + 3_600_000) });
      await waitForRelayableEvents(relayPool);

      await relayer.relayOnce();

      expect(alerts.map((alert) => alert.code)).toContain('outbox-lag');
    });

    it('lets only one relay run at a time (advisory lock 4) and alerts when the lock stays busy (SF-4)', async () => {
      const holder = await connect('app_outbox_relay', DB);
      const alerts: OperationalAlert[] = [];
      let now = Date.now();
      const relayer = relay(new InMemoryEventPublisher(), { alerts, now: () => new Date(now) });
      try {
        await holder.query('BEGIN');
        await holder.query('SELECT pg_catalog.pg_advisory_xact_lock(738685, 4)');
        expect(await relayer.relayOnce()).toEqual({ status: 'busy' });
        now += 29_000;
        await relayer.relayOnce();
        expect(alerts).toEqual([]);
        now += 2_000;
        await relayer.relayOnce();
        now += 60_000;
        await relayer.relayOnce();
        expect(alerts.map((alert) => alert.code)).toEqual(['outbox-relay-stuck']);
        await holder.query('ROLLBACK');
        expect((await relayer.relayOnce()).status).toBe('done');
      } finally {
        await holder.end();
      }
    });
  });

  describe('tenant-tree events (D3 rule 5, task 8 review SF-1)', () => {
    let hq: DatabaseClients;

    beforeAll(async () => {
      const sync = await connect('app_refdata_sync', DB);
      try {
        await sync.query(`
          INSERT INTO ref.currencies (code, name, minor_unit_exponent) VALUES ('XTS', 'Test currency', 2)
          ON CONFLICT DO NOTHING;
          INSERT INTO ref.countries (code, name, default_currency, default_timezone) VALUES
            ('XA', 'Example Country A', 'XTS', 'UTC')
          ON CONFLICT DO NOTHING;`);
      } finally {
        await sync.end();
      }
      hq = createTestClients('app_api_hq', DB);
    });

    afterAll(async () => {
      await hq.close();
    });

    async function create(
      person: string,
      type: string,
      parentId: string,
      fail = false,
    ): Promise<string> {
      return withTransactionContext(
        hq.writer,
        { tenantIds: [], personId: person, scopeAll: true, globalScope: hqGlobalScope() },
        async (tx) => {
          const result = await tx.execute<{ id: string }>(
            sql`SELECT core.create_tenant(${type}, ${parentId}::uuid, 'Example Tenant', NULL, NULL,
                                          NULL, ${type === 'country' ? 'XA' : null}, 'UTC') AS id`,
          );
          if (fail) throw new Error(`rolled back ${result.rows[0]!.id}`);
          return result.rows[0]!.id;
        },
      );
    }

    it('writes core.tenant.created and core.tenant.reparented in the same transaction, on the HQ tenant', async () => {
      const person = newTenantId();
      const from = await create(person, 'region', HQ_TENANT_ID);
      const to = await create(person, 'region', HQ_TENANT_ID);
      const country = await create(person, 'country', from);
      await withTransactionContext(
        hq.writer,
        { tenantIds: [], personId: person, scopeAll: true, globalScope: hqGlobalScope() },
        (tx) => tx.execute(sql`SELECT core.reparent_tenant(${country}::uuid, ${to}::uuid, now())`),
      );

      const { rows } = await relayPool.query<{
        tenant_id: string;
        event_type: string;
        actor_type: string;
        actor_id: string;
        aggregate_type: string;
        payload: Record<string, string>;
      }>(
        `SELECT tenant_id::text, event_type, actor_type, actor_id::text, aggregate_type, payload
           FROM core.outbox WHERE aggregate_id = $1::uuid ORDER BY writer_xid, id`,
        [country],
      );
      expect(rows).toEqual([
        {
          tenant_id: HQ_TENANT_ID,
          event_type: 'core.tenant.created',
          actor_type: 'person',
          actor_id: person,
          aggregate_type: 'core.tenant',
          payload: { tenant_id: country, parent_tenant_id: from, tenant_type: 'country' },
        },
        {
          tenant_id: HQ_TENANT_ID,
          event_type: 'core.tenant.reparented',
          actor_type: 'person',
          actor_id: person,
          aggregate_type: 'core.tenant',
          payload: { tenant_id: country, old_parent_tenant_id: from, new_parent_tenant_id: to },
        },
      ]);
    });

    it('leaves no event when the create rolls back', async () => {
      const error = await failure(create(newTenantId(), 'region', HQ_TENANT_ID, true));
      const id = /rolled back ([0-9a-f-]{36})/.exec(error.message)![1]!;
      expect(await outboxRows(relayPool, [id])).toEqual([]);
    });

    it('refuses an outbox insert by the tree owner for any other event (policy outbox_insert_tenancy)', async () => {
      const { rows } = await migrator.query<{ with_check: string }>(
        `SELECT with_check FROM pg_catalog.pg_policies
          WHERE schemaname = 'core' AND tablename = 'outbox' AND policyname = 'outbox_insert_tenancy'`,
      );
      expect(rows[0]!.with_check).toMatch(/core\.tenant\.created/);
      expect(rows[0]!.with_check).toMatch(/hq_tenant_id/);
    });
  });

  describe('partition removal (D10: only when every relay cursor is past it)', () => {
    it('skips and counts a partition whose lock stays busy instead of waiting (S2, R2-D3)', async () => {
      const { rows } = await migrator.query<{ child: string }>(
        `SELECT inhrelid::regclass::text AS child FROM pg_catalog.pg_inherits
          WHERE inhparent = 'core.outbox'::regclass ORDER BY 1 LIMIT 1`,
      );
      // The oldest partition is older than the keep period, so only the busy
      // lock keeps it.
      expect(rows[0]!.child).toMatch(/_p\d{8}$/);
      const holder = await connect('app_migrator', DB);
      try {
        await holder.query('BEGIN');
        // Any reader of the parent (the relay, for example) blocks the drop.
        await holder.query('LOCK TABLE core.outbox IN ACCESS SHARE MODE');
        const started = Date.now();
        const result = await migrator.query<{ dropped: number; skipped: number }>(
          `SELECT dropped, skipped FROM core.drop_published_outbox_partitions(interval '1 day', 100)`,
        );
        // Three short tries on the first partition, then the rest is skipped
        // without waiting; every skip is counted for the runner (R2-D3).
        expect(Date.now() - started).toBeLessThan(2_000);
        expect(result.rows[0]!.dropped).toBe(0);
        expect(result.rows[0]!.skipped).toBeGreaterThanOrEqual(1);
        expect(
          (
            await migrator.query(`SELECT pg_catalog.to_regclass($1) IS NOT NULL AS present`, [
              rows[0]!.child,
            ])
          ).rows[0].present,
        ).toBe(true);
      } finally {
        await holder.query('ROLLBACK');
        await holder.end();
      }
    });

    it('keeps an old partition with an unpublished row and drops it once the relay passed it', async () => {
      // An event dated 3 days ago, planted by the owner straight into its
      // partition (the insert guard, which refuses old ids for every writer,
      // is switched off on that one partition for the plant only).
      // The partition whose range holds an id from 3 days ago.
      const { rows: target } = await migrator.query<{ child: string; id: string }>(
        `WITH planted AS (SELECT pg_catalog.uuidv7(interval '-3 days') AS id)
         SELECT c.oid::regclass::text AS child, p.id::text AS id
           FROM planted p, pg_catalog.pg_inherits i JOIN pg_catalog.pg_class c ON c.oid = i.inhrelid
          WHERE i.inhparent = 'core.outbox'::regclass
            AND p.id >= pg_catalog.substring(pg_catalog.pg_get_expr(c.relpartbound, c.oid),
                                             'FROM \\(''([0-9a-f-]{36})''\\)')::uuid
            AND p.id < pg_catalog.substring(pg_catalog.pg_get_expr(c.relpartbound, c.oid),
                                            'TO \\(''([0-9a-f-]{36})''\\)')::uuid`,
      );
      expect(target).toHaveLength(1);
      const { child, id } = target[0]!;
      const tenant = newTenantId();
      await migrator.query(`ALTER TABLE ${child} DISABLE TRIGGER outbox_insert_guard`);
      try {
        await migrator.query(
          `INSERT INTO ${child} (tenant_id, id, actor_type, event_type, aggregate_type, aggregate_id, payload)
           VALUES ($1, $2, 'system', 'core.fixture.happened', 'core.fixture', $2, '{}')`,
          [tenant, id],
        );
      } finally {
        await migrator.query(`ALTER TABLE ${child} ENABLE TRIGGER outbox_insert_guard`);
      }
      await migrator.query('DELETE FROM core.outbox_relay_state');

      // The runner's loop (db/migrations/maintenance.ts): maintenance, then
      // one drop per transaction until nothing more goes.
      const maintain = async (): Promise<void> => {
        let dropped = Number(
          (await migrator.query(`SELECT dropped AS n FROM core.maintain_outbox(interval '1 day')`))
            .rows[0].n,
        );
        while (dropped > 0) {
          dropped = Number(
            (
              await migrator.query(
                `SELECT dropped AS n FROM core.drop_published_outbox_partitions(interval '1 day', 1)`,
              )
            ).rows[0].n,
          );
        }
      };
      const exists = async (): Promise<boolean> =>
        (await migrator.query(`SELECT pg_catalog.to_regclass($1) IS NOT NULL AS present`, [child]))
          .rows[0].present as boolean;

      const partitions = async (): Promise<number> =>
        Number(
          (
            await migrator.query(
              `SELECT count(*)::int AS n
                 FROM pg_catalog.pg_inherits i JOIN pg_catalog.pg_class c ON c.oid = i.inhrelid
                WHERE i.inhparent = 'core.outbox'::regclass
                  AND pg_catalog.substring(pg_catalog.pg_get_expr(c.relpartbound, c.oid),
                                           'TO \\(''([0-9a-f-]{36})''\\)')::uuid
                      > pg_catalog.uuidv7(interval '-1 day')`,
            )
          ).rows[0].n,
        );
      const before = await partitions();

      // No relay has run: rows are unpublished, the partition stays; so do
      // all partitions newer than the keep period, empty or not.
      await maintain();
      expect(await exists()).toBe(true);
      expect(await partitions()).toBe(before);
      expect(before).toBeGreaterThanOrEqual(3);

      // A relay below the row keeps it too.
      await migrator.query(
        `INSERT INTO core.outbox_relay_state (relay_name, last_xid, last_id)
         VALUES ('test-behind', '0', '00000000-0000-0000-0000-000000000000')`,
      );
      await maintain();
      expect(await exists()).toBe(true);

      // Once every relay is past it, the partition is dropped.
      await migrator.query('DELETE FROM core.outbox_relay_state');
      const publisher = new InMemoryEventPublisher();
      const relayer = relay(publisher, { name: 'test-drop' });
      await waitForRelayableEvents(relayPool);
      while (((await relayer.relayOnce()) as { published: number }).published > 0) {
        /* drain */
      }
      expect(publisher.ids()).toContain(id);
      await maintain();
      expect(await exists()).toBe(false);

      // Partitions inside the keep period and ahead are never removed.
      expect(await partitions()).toBe(before);
    });

    it('refuses a keep period under one day', async () => {
      const result = await failure(
        migrator.query(`SELECT core.maintain_outbox(interval '1 hour')`),
      );
      expect(result.message).toMatch(/outbox\.keep_too_short/);
    });
  });
});
