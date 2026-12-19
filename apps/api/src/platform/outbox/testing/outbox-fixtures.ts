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
