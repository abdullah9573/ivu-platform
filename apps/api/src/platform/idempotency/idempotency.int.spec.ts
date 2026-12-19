import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { Body, Controller, HttpCode, Module, Param, Post } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { sql } from 'drizzle-orm';
import type pg from 'pg';
import { newTenantId } from '../audit/testing/audit-fixtures.js';
import {
  withTransactionContext,
  type ContextTransaction,
  type DatabaseClients,
  type TransactionContext,
} from '../db/index.js';
import { HQ_TENANT_ID } from '../db/hq-tenant.js';
import { checkCrossTenantIsolation } from '../db/testing/cross-tenant-kit.js';
import { connect, createTestClients } from '../db/testing/test-database.js';
import { LOGIN_ROLES } from '../db/roles.js';
import { writeFixtureEvent } from '../outbox/testing/outbox-fixtures.js';
import type { OutboxActor } from '../outbox/writer/outbox-writer.js';
import {
  executeIdempotent,
  IdempotencyError,
  idempotencyRequestHash,
  type IdempotencyRequest,
  type IdempotentResult,
} from './idempotency.js';
import {
  CurrentIdempotencyRequest,
  Idempotent,
  IdempotencyInterceptor,
  idempotentResponse,
} from './idempotency.interceptor.js';
import { purgeExpiredIdempotencyKeys } from './retention.js';

// Idempotency keys against a real PostgreSQL (database design D13; SRS §19;
// threat model OBX-5, OBX-6; Milestone 0 task 10). scratch_idempotency is a
// copy of the migrated database used only by this file.

const DB = 'scratch_idempotency';

function sqlState(error: unknown): string | undefined {
  let current: unknown = error;
  while (current instanceof Error) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string') return code;
    current = current.cause;
  }
  return undefined;
}

function request(key: string, body: unknown, route = 'POST /v1/fixtures'): IdempotencyRequest {
  return {
    key,
    route,
    requestHash: idempotencyRequestHash({ method: 'POST', route: route.slice(5), body }),
  };
}

function staff(tenantId: string, personId: string): TransactionContext {
  return { tenantIds: [tenantId], personId, scopeAll: false };
}

describe('idempotency keys (D13, SRS §19, OBX-5, OBX-6)', () => {
  let api: DatabaseClients;
  let worker: DatabaseClients;
  let relay: DatabaseClients;

  async function outboxCount(tenantId: string): Promise<number> {
    const { rows } = await relay.writerPool.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM core.outbox WHERE tenant_id = $1::uuid',
      [tenantId],
    );
    return rows[0]!.n;
  }

  /** The acting person of the transaction context (the outbox actor, S6). */
  async function actingPerson(tx: ContextTransaction): Promise<OutboxActor> {
    const result = await tx.execute<{ id: string }>(sql`SELECT app.person_id()::text AS id`);
    return { type: 'person', id: result.rows[0]!.id };
  }

  /** The business work of the fixture route: one outbox event by the caller. */
  function createFixture(tenantId: string, delayMs = 0) {
    return async (tx: ContextTransaction) => {
      const id = await writeFixtureEvent(tx, tenantId, await actingPerson(tx));
      if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
      const result: IdempotentResult = {
        statusCode: 201,
        resourceType: 'core.fixture',
        resourceId: id,
      };
      return { result, value: id };
    };
  }

  beforeAll(() => {
    api = createTestClients('app_api', DB);
    worker = createTestClients('app_worker', DB);
    relay = createTestClients('app_outbox_relay', DB);
  });

  afterAll(async () => {
    await api.close();
    await worker.close();
    await relay.close();
  });

  it('replays the first result for the same key and body and creates nothing new', async () => {
    const tenant = newTenantId();
    const person = randomUUID();
    const key = randomUUID();
    const scope = { tenantId: tenant, principalId: person };

    const first = await executeIdempotent(
      api.writer,
      staff(tenant, person),
      { ...request(key, { kind: 'example' }), ...scope },
      createFixture(tenant),
    );
    const replay = await executeIdempotent(
      api.writer,
      staff(tenant, person),
      // Same body with another key order and spacing: the same request.
      { ...request(key, JSON.parse('{ "kind" : "example" }')), ...scope },
      createFixture(tenant),
    );

    expect(first.replayed).toBe(false);
    expect(replay).toEqual({ replayed: true, result: first.result });
    expect(await outboxCount(tenant)).toBe(1);
  });

  it('refuses the same key with another body or route (D13: 422)', async () => {
    const tenant = newTenantId();
    const person = randomUUID();
    const key = randomUUID();
    const scope = { tenantId: tenant, principalId: person };
    await executeIdempotent(
      api.writer,
      staff(tenant, person),
      { ...request(key, { kind: 'example' }), ...scope },
      createFixture(tenant),
    );

    for (const changed of [
      request(key, { kind: 'other' }),
      request(key, { kind: 'example' }, 'POST /v1/other-fixtures'),
    ]) {
      await expect(
        executeIdempotent(
          api.writer,
          staff(tenant, person),
          { ...changed, ...scope },
          createFixture(tenant),
        ),
      ).rejects.toMatchObject({ code: 'idempotency.request_mismatch' });
    }
    expect(await outboxCount(tenant)).toBe(1);
  });

  it('scopes keys by (tenant, principal, key): another caller with the same key runs its own request and never sees the first (OBX-5)', async () => {
    const tenant = newTenantId();
    const first = randomUUID();
    const second = randomUUID();
    const key = randomUUID();
    const body = { kind: 'example' };

    await executeIdempotent(
      api.writer,
      staff(tenant, first),
      { ...request(key, body), tenantId: tenant, principalId: first },
      createFixture(tenant),
    );
    const other = await executeIdempotent(
      api.writer,
      staff(tenant, second),
      { ...request(key, body), tenantId: tenant, principalId: second },
      createFixture(tenant),
    );
    expect(other.replayed).toBe(false);
    expect(await outboxCount(tenant)).toBe(2);

    const visible = await withTransactionContext(api.writer, staff(tenant, second), (tx) =>
      tx.execute<{ principal_id: string }>(
        sql`SELECT principal_id::text FROM core.idempotency_keys WHERE tenant_id = ${tenant}::uuid`,
      ),
    );
    expect(visible.rows.map((row) => row.principal_id)).toEqual([second]);

    // A caller cannot store a key under another principal: the library
    // refuses before any work, and the database refuses a direct insert.
    await expect(
      executeIdempotent(
        api.writer,
        staff(tenant, second),
        { ...request(randomUUID(), body), tenantId: tenant, principalId: first },
        createFixture(tenant),
      ),
    ).rejects.toEqual(new IdempotencyError('idempotency.principal_mismatch'));
    await expect(
      withTransactionContext(api.writer, staff(tenant, second), (tx) =>
        tx.execute(sql`INSERT INTO core.idempotency_keys (tenant_id, principal_id, key, route,
                                                           request_hash, status_code)
                       VALUES (${tenant}::uuid, ${first}::uuid, ${randomUUID()}, 'POST /v1/x',
                               sha256('x'::bytea), 201)`),
      ),
    ).rejects.toSatisfy((error: unknown) => sqlState(error) === '42501');
  });

  it('refuses a request whose key is still in flight with in_progress, then replays it (R2-N3)', async () => {
    const tenant = newTenantId();
    const person = randomUUID();
    const input = {
      ...request(randomUUID(), { kind: 'example' }),
      tenantId: tenant,
      principalId: person,
    };

    const outcomes = await Promise.allSettled([
      executeIdempotent(api.writer, staff(tenant, person), input, createFixture(tenant, 500)),
      new Promise((resolve) => setTimeout(resolve, 100)).then(() =>
        executeIdempotent(api.writer, staff(tenant, person), input, createFixture(tenant)),
      ),
    ]);

    expect(outcomes[0]).toMatchObject({ status: 'fulfilled', value: { replayed: false } });
    expect(outcomes[1]).toMatchObject({
      status: 'rejected',
      reason: new IdempotencyError('idempotency.in_progress'),
    });
    const retry = await executeIdempotent(
      api.writer,
      staff(tenant, person),
      input,
      createFixture(tenant),
    );
    expect(retry.replayed).toBe(true);
    expect(await outboxCount(tenant)).toBe(1);
  });

  it('stores nothing for a failed request, so a retry runs it again', async () => {
    const tenant = newTenantId();
    const person = randomUUID();
    const input = {
      ...request(randomUUID(), { kind: 'example' }),
      tenantId: tenant,
      principalId: person,
    };

    await expect(
      executeIdempotent(api.writer, staff(tenant, person), input, async (tx) => {
        await writeFixtureEvent(tx, tenant, await actingPerson(tx));
        throw new Error('business rule failed');
      }),
    ).rejects.toThrow('business rule failed');
    const retry = await executeIdempotent(
      api.writer,
      staff(tenant, person),
      input,
      createFixture(tenant),
    );

    expect(retry.replayed).toBe(false);
    expect(await outboxCount(tenant)).toBe(1);
  });

  it('lets a student keep keys only on the HQ tenant and only as themselves (self scope, data model 2.19.5)', async () => {
    const student = randomUUID();
    const other = randomUUID();
    const self: TransactionContext = { tenantIds: [], personId: student, scopeAll: false };
    const noOutbox = async () => ({
      result: { statusCode: 200, resourceType: null, resourceId: null },
      value: null,
    });
    const key = randomUUID();

    const first = await executeIdempotent(
      api.writer,
      self,
      { ...request(key, {}), tenantId: HQ_TENANT_ID, principalId: student },
      noOutbox,
    );
    const replay = await executeIdempotent(
      api.writer,
      self,
      { ...request(key, {}), tenantId: HQ_TENANT_ID, principalId: student },
      noOutbox,
    );
    expect([first.replayed, replay.replayed]).toEqual([false, true]);

    const visibleToOther = await withTransactionContext(
      api.writer,
      { tenantIds: [], personId: other, scopeAll: false },
      (tx) =>
        tx.execute<{ one: number }>(
          sql`SELECT 1 AS one FROM core.idempotency_keys WHERE principal_id = ${student}::uuid`,
        ),
    );
    expect(visibleToOther.rows).toHaveLength(0);

    // Any tenant but HQ is outside a student's (empty) scope.
    await expect(
      executeIdempotent(
        api.writer,
        self,
        { ...request(randomUUID(), {}), tenantId: newTenantId(), principalId: student },
        noOutbox,
      ),
    ).rejects.toSatisfy((error: unknown) => sqlState(error) === '42501');
  });

  it('refuses a key whose principal is not the acting person, before any work', async () => {
    const tenant = newTenantId();
    for (const personId of [null, randomUUID()]) {
      await expect(
        executeIdempotent(
          api.writer,
          { tenantIds: [tenant], personId, scopeAll: false },
          { ...request(randomUUID(), {}), tenantId: tenant, principalId: randomUUID() },
          createFixture(tenant),
        ),
      ).rejects.toEqual(new IdempotencyError('idempotency.principal_mismatch'));
    }
    expect(await outboxCount(tenant)).toBe(0);
  });

  it('refuses a malformed key, route or result before writing anything', async () => {
    const tenant = newTenantId();
    const person = randomUUID();
    await expect(
      executeIdempotent(
        api.writer,
        staff(tenant, person),
        { ...request('short', {}), tenantId: tenant, principalId: person },
        createFixture(tenant),
      ),
    ).rejects.toEqual(new IdempotencyError('idempotency.key_invalid'));
    await expect(
      executeIdempotent(
        api.writer,
        staff(tenant, person),
        { ...request(randomUUID(), {}), tenantId: tenant, principalId: person },
        async () => ({
          result: { statusCode: 500, resourceType: null, resourceId: null },
          value: null,
        }),
      ),
    ).rejects.toEqual(new IdempotencyError('idempotency.result_invalid'));
    expect(await outboxCount(tenant)).toBe(0);
  });

  describe('retention (OBX-6)', () => {
    let migrator: pg.Client;

    beforeAll(async () => {
      migrator = await connect('app_migrator', DB);
      // Test-only owner policies in this scratch copy, so the test can age a
      // key; the real table has none (FORCE RLS binds the owner).
      await migrator.query(`
        CREATE POLICY test_owner_select ON core.idempotency_keys FOR SELECT TO app_migrator USING (true);
        CREATE POLICY test_owner_update ON core.idempotency_keys FOR UPDATE TO app_migrator
          USING (true) WITH CHECK (true);`);
    });

    afterAll(async () => {
      await migrator.query(`
        DROP POLICY test_owner_select ON core.idempotency_keys;
        DROP POLICY test_owner_update ON core.idempotency_keys;`);
      await migrator.end();
    });

    it('keeps a key 24 hours, then the worker purges it through the definer function only', async () => {
      const tenant = newTenantId();
      const person = randomUUID();
      const keys = [randomUUID(), randomUUID()];
      for (const key of keys) {
        await executeIdempotent(
          api.writer,
          staff(tenant, person),
          { ...request(key, {}), tenantId: tenant, principalId: person },
          createFixture(tenant),
        );
      }
      const { rows: retention } = await migrator.query<{ hours: number }>(
        `SELECT extract(epoch FROM expires_at - created_at)::int / 3600 AS hours
           FROM core.idempotency_keys WHERE tenant_id = $1::uuid`,
        [tenant],
      );
      expect(retention.map((row) => row.hours)).toEqual([24, 24]);

      await migrator.query(
        `UPDATE core.idempotency_keys
            SET created_at = now() - interval '25 hours', expires_at = now() - interval '1 hour'
          WHERE tenant_id = $1::uuid AND key = $2`,
        [tenant, keys[0]],
      );

      // app_worker has no right on the table itself.
      await expect(
        worker.writerPool.query('SELECT 1 FROM core.idempotency_keys'),
      ).rejects.toSatisfy((error: unknown) => sqlState(error) === '42501');

      expect(await purgeExpiredIdempotencyKeys(worker.writerPool)).toBeGreaterThanOrEqual(1);
      const { rows } = await migrator.query<{ key: string }>(
        'SELECT key FROM core.idempotency_keys WHERE tenant_id = $1::uuid',
        [tenant],
      );
      expect(rows.map((row) => row.key)).toEqual([keys[1]]);

      // After the purge the same key is a new request again.
      const again = await executeIdempotent(
        api.writer,
        staff(tenant, person),
        { ...request(keys[0]!, {}), tenantId: tenant, principalId: person },
        createFixture(tenant),
      );
      expect(again.replayed).toBe(false);
    });

    it('refuses a purge batch outside 1 to 10000', async () => {
      await expect(
        worker.writerPool.query('SELECT core.purge_expired_idempotency_keys(0)'),
      ).rejects.toThrow(/idempotency\.purge_limit/);
    });
  });

  describe('tenant walls (TEN-01, TEN-02; cross-tenant kit as every login role)', () => {
    let owner: pg.Client;

    beforeAll(async () => {
      owner = await connect('app_migrator', DB);
      await owner.query(`CREATE POLICY test_owner_insert ON core.status_history FOR INSERT
                           TO app_migrator WITH CHECK (true)`);
    });

    afterAll(async () => {
      await owner.query('DROP POLICY test_owner_insert ON core.status_history');
      await owner.end();
    });

    it('keeps idempotency keys, status history and outbox rows inside their tenant', async () => {
      const own = newTenantId();
      const other = newTenantId();
      const person = randomUUID();
      for (const tenant of [own, other]) {
        await executeIdempotent(
          api.writer,
          staff(tenant, person),
          { ...request(randomUUID(), {}), tenantId: tenant, principalId: person },
          createFixture(tenant),
        );
        // App roles cannot write status history (S6); the owner plants it
        // through a test-only policy in this scratch copy.
        await owner.query(
          `INSERT INTO core.status_history (tenant_id, entity_type, entity_id, from_status,
                                            to_status, effective_at, actor_type)
           VALUES ($1::uuid, 'core.fixture', $2::uuid, 'draft', 'active', now(), 'system')`,
          [tenant, randomUUID()],
        );
      }

      const violations = [
        ...(await checkCrossTenantIsolation({
          database: DB,
          table: 'core.idempotency_keys',
          tenantColumn: 'tenant_id',
          own,
          other,
          updateColumn: 'route',
          insertProbe: (tenantId) =>
            sql`INSERT INTO core.idempotency_keys (tenant_id, principal_id, key, route,
                                                    request_hash, status_code)
                VALUES (${tenantId}::uuid, ${person}::uuid, ${randomUUID()}, 'POST /v1/x',
                        sha256('x'::bytea), 201)`,
        })),
        ...(await checkCrossTenantIsolation({
          database: DB,
          table: 'core.status_history',
          tenantColumn: 'tenant_id',
          own,
          other,
          updateColumn: 'to_status',
          readers: ['app_api', 'app_worker'],
          insertProbe: (tenantId) =>
            sql`INSERT INTO core.status_history (tenant_id, entity_type, entity_id, to_status,
                                                 effective_at, actor_type)
                VALUES (${tenantId}::uuid, 'core.fixture', ${randomUUID()}::uuid, 'active',
                        now(), 'system')`,
        })),
        // The relay reads every tenant's events by design (D13, D17).
        ...(await checkCrossTenantIsolation({
          database: DB,
          table: 'core.outbox',
          tenantColumn: 'tenant_id',
          own,
          other,
          updateColumn: 'event_type',
          roles: LOGIN_ROLES.filter((role) => role !== 'app_outbox_relay'),
          insertProbe: (tenantId) =>
            sql`INSERT INTO core.outbox (tenant_id, actor_type, event_type, aggregate_type,
                                         aggregate_id, payload)
                VALUES (${tenantId}::uuid, 'system', 'core.fixture.happened', 'core.fixture',
                        ${randomUUID()}::uuid, '{}'::jsonb)`,
        })),
      ];

      expect(violations).toEqual([]);
    });
  });

  describe('HTTP interceptor (SRS §19)', () => {
    let app: NestFastifyApplication;
    const tenant = newTenantId();
    const person = randomUUID();

    @Controller(':tenant/fixtures')
    class FixtureController {
      @Post()
      @HttpCode(201)
      @Idempotent()
      async create(
        @Param('tenant') tenantId: string,
        @Body() _body: unknown,
        @CurrentIdempotencyRequest() idempotency: IdempotencyRequest,
      ) {
        const outcome = await executeIdempotent(
          api.writer,
          staff(tenantId, person),
          { ...idempotency, tenantId, principalId: person },
          createFixture(tenantId),
        );
        // A replay rebuilds its body from the stored resource id (no body is stored).
        return idempotentResponse(outcome, { id: outcome.result.resourceId });
      }

      @Post('plain')
      plain() {
        return { ok: true };
      }

      @Post(':slot')
      @HttpCode(201)
      @Idempotent()
      async createInSlot(
        @Param('tenant') tenantId: string,
        @CurrentIdempotencyRequest() idempotency: IdempotencyRequest,
      ) {
        return this.create(tenantId, undefined, idempotency);
      }
    }

    @Module({
      controllers: [FixtureController],
      providers: [{ provide: APP_INTERCEPTOR, useClass: IdempotencyInterceptor }],
    })
    class FixtureModule {}

    beforeAll(async () => {
      const moduleRef = await Test.createTestingModule({ imports: [FixtureModule] }).compile();
      app = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
      await app.init();
      await app.getHttpAdapter().getInstance().ready();
    });

    afterAll(async () => {
      await app.close();
    });

    async function post(key: string | undefined, body: unknown) {
      return app.inject({
        method: 'POST',
        url: `/${tenant}/fixtures`,
        headers: {
          'content-type': 'application/json',
          ...(key === undefined ? {} : { 'idempotency-key': key }),
        },
        payload: JSON.stringify(body),
      });
    }

    it('returns the first result again for a replay, marked as replayed, and creates nothing new', async () => {
      const key = randomUUID();
      const before = await outboxCount(tenant);

      const first = await post(key, { kind: 'example' });
      const replay = await post(key, { kind: 'example' });

      expect(first.statusCode).toBe(201);
      expect(first.headers['idempotency-replayed']).toBe('false');
      expect(replay.statusCode).toBe(201);
      expect(replay.headers['idempotency-replayed']).toBe('true');
      expect(replay.json()).toEqual(first.json());
      expect(await outboxCount(tenant)).toBe(before + 1);
    });

    it('answers 422 for the same key with a different body', async () => {
      const key = randomUUID();
      await post(key, { kind: 'example' });

      const changed = await post(key, { kind: 'other' });

      expect(changed.statusCode).toBe(422);
      expect(changed.json()).toMatchObject({ code: 'idempotency.request_mismatch' });
    });

    it('answers 422 for the same key and body on another object or with another query (B1)', async () => {
      const key = randomUUID();
      const send = (url: string) =>
        app.inject({
          method: 'POST',
          url,
          headers: { 'content-type': 'application/json', 'idempotency-key': key },
          payload: JSON.stringify({ kind: 'example' }),
        });
      expect((await send(`/${tenant}/fixtures/slot-a`)).statusCode).toBe(201);
      expect((await send(`/${tenant}/fixtures/slot-a`)).headers['idempotency-replayed']).toBe(
        'true',
      );
      expect((await send(`/${tenant}/fixtures/slot-b`)).statusCode).toBe(422);
      expect((await send(`/${tenant}/fixtures/slot-a?mode=other`)).statusCode).toBe(422);
    });

    it('answers 409 while a request with the same key is in flight (R2-N3)', async () => {
      const key = randomUUID();
      const holder = await connect('app_api', DB);
      try {
        // Hold the key's lock as an in-flight request would.
        await holder.query('BEGIN');
        await holder.query(
          'SELECT pg_catalog.pg_advisory_xact_lock(7386855, pg_catalog.hashtext($1))',
          [`${tenant}/${person}/${key}`],
        );
        const busy = await post(key, { kind: 'example' });
        expect(busy.statusCode).toBe(409);
        expect(busy.json()).toMatchObject({ code: 'idempotency.in_progress' });
      } finally {
        await holder.query('ROLLBACK');
        await holder.end();
      }
      expect((await post(key, { kind: 'example' })).statusCode).toBe(201);
    });

    it('answers 400 without a valid key on an idempotent route, and ignores routes without @Idempotent()', async () => {
      expect((await post(undefined, {})).statusCode).toBe(400);
      expect((await post('has spaces in it', {})).statusCode).toBe(400);
      const plain = await app.inject({ method: 'POST', url: `/${tenant}/fixtures/plain` });
      expect(plain.statusCode).toBe(201);
    });
  });
});
