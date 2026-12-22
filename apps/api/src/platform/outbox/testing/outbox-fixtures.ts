import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import {
  withTransactionContext,
  type ContextTransaction,
  type DatabaseClients,
} from '../../db/index.js';
import type { OutboxEventSchema } from '../writer/event-schemas.js';
import { writeOutboxEvent, type OutboxActor } from '../writer/outbox-writer.js';

// Test helpers for the outbox tests. Fake data only.

/** A fixture event type, registered only for tests. */
export const FIXTURE_EVENT_SCHEMAS: Readonly<Record<string, OutboxEventSchema>> = {
  'core.fixture.happened@1': {
    eventType: 'core.fixture.happened',
    schemaVersion: 1,
    aggregateType: 'core.fixture',
    fields: { thing_id: 'uuid', kind: 'code' },
  },
};

/**
 * Writes one fixture event in `tx`; returns its aggregate id. The actor must
 * match the session (review S6): `system` for app_worker, the context's
 * person for app_api.
 */
export async function writeFixtureEvent(
  tx: ContextTransaction,
  tenantId: string,
  actor: OutboxActor = { type: 'system' },
  aggregateId: string = randomUUID(),
): Promise<string> {
  await writeOutboxEvent(
    tx,
    {
      tenantId,
      actor,
      eventType: 'core.fixture.happened',
      aggregateType: 'core.fixture',
      aggregateId,
      payload: { thing_id: aggregateId, kind: 'example' },
    },
    { schemas: FIXTURE_EVENT_SCHEMAS },
  );
  return aggregateId;
}

/** Writes one fixture event as app_worker in its own committed transaction. */
export async function commitFixtureEvent(
  worker: DatabaseClients,
  tenantId: string,
): Promise<string> {
  return withTransactionContext(
    worker.writer,
    { tenantIds: [tenantId], personId: null, scopeAll: false },
    (tx) => writeFixtureEvent(tx, tenantId),
  );
}

/** Outbox rows of some aggregates, as the relay role sees them, in relay order. */
export async function outboxRows(
  relayPool: pg.Pool,
  aggregateIds: readonly string[],
): Promise<{ id: string; tenant_id: string; aggregate_id: string; event_type: string }[]> {
  const { rows } = await relayPool.query<{
    id: string;
    tenant_id: string;
    aggregate_id: string;
    event_type: string;
  }>(
    `SELECT id::text, tenant_id::text, aggregate_id::text, event_type
       FROM core.outbox WHERE aggregate_id = ANY($1::uuid[]) ORDER BY writer_xid, id`,
    [aggregateIds],
  );
  return rows;
}

/** How long {@link waitForRelayableEvents} waits before it fails the test. */
export const RELAYABLE_WAIT_TIMEOUT_MS = 30_000;

/**
 * Waits until every outbox event committed so far in this database is below
 * the transaction horizon, so that the next relay run can see all of them.
 *
 * The relay reads only rows whose `writer_xid` is below
 * `pg_snapshot_xmin(pg_current_snapshot())` (D13). That horizon is
 * cluster-wide: xids are shared by every database of the PostgreSQL server,
 * so any transaction still open anywhere on the shared test container
 * (OpenFGA's `openfga` database, autovacuum's analyze, other work) holds it
 * back for a moment, and a run made just then correctly publishes nothing.
 * Tests that assert what one run publishes wait here first; the test fails
 * if the horizon does not pass within the timeout.
 *
 * @param relayPool - A pool of app_outbox_relay, which reads every tenant's rows.
 */
export async function waitForRelayableEvents(
  relayPool: pg.Pool,
  timeoutMs = RELAYABLE_WAIT_TIMEOUT_MS,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const { rows } = await relayPool.query<{ ready: boolean }>(
      `SELECT coalesce(max(writer_xid) < pg_catalog.pg_snapshot_xmin(pg_catalog.pg_current_snapshot()),
                       true) AS ready
         FROM core.outbox`,
    );
    if (rows[0]?.ready === true) return;
    if (Date.now() > deadline) {
      throw new Error(`the transaction horizon did not pass the outbox events in ${timeoutMs} ms`);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
