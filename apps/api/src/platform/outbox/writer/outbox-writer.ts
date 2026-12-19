import { bigint, jsonb, pgSchema, text, uuid } from 'drizzle-orm/pg-core';
import type { ContextTransaction } from '../../db/index.js';
import { getCorrelationId } from '../../context/correlation-context.js';
import {
  OUTBOX_EVENT_SCHEMAS,
  validateOutboxPayload,
  type OutboxEventSchema,
  type OutboxPayload,
} from './event-schemas.js';

// The outbox write (database design D9, D13): one INSERT into the module's
// own outbox, inside the caller's business transaction, so the event commits
// or rolls back with the business data. It is a same-schema write, so the
// cross-module guard (D9) treats it like any other write of the module.
//
// The Drizzle table lists only the columns writers may set (column grants,
// data model 2.19.6): id, writer_xid and created_at are not declared, so
// their database defaults always apply. No RETURNING: app roles cannot read
// the outbox (only the relay can).

const core = pgSchema('core');

/** Insert-only view of core.outbox. Never add id, writer_xid or created_at. */
export const coreOutboxInsert = core.table('outbox', {
  tenantId: uuid('tenant_id').notNull(),
  actorType: text('actor_type').notNull(),
  actorId: uuid('actor_id'),
  eventType: text('event_type').notNull(),
  schemaVersion: bigint('schema_version', { mode: 'number' }).notNull(),
  aggregateType: text('aggregate_type').notNull(),
  aggregateId: uuid('aggregate_id').notNull(),
  payload: jsonb('payload').notNull(),
  correlationId: uuid('correlation_id'),
});

/** Who caused an event: a person, a service principal, an agent or the system. */
export type OutboxActor =
  | { readonly type: 'person' | 'service' | 'agent'; readonly id: string }
  | { readonly type: 'system'; readonly id?: null };

/** One event to write. The tenant must be in the transaction's scope (RLS). */
export interface OutboxEventInput {
  readonly tenantId: string;
  readonly actor: OutboxActor;
  readonly eventType: string;
  readonly schemaVersion?: number;
  readonly aggregateType: string;
  readonly aggregateId: string;
  /** IDs and codes only, exactly the registered keys (OUTBOX_EVENT_SCHEMAS). */
  readonly payload: OutboxPayload;
  /** Defaults to the correlation ID of the current request or job. */
  readonly correlationId?: string | null;
}

/** Options of writeOutboxEvent. */
export interface OutboxWriterOptions {
  /** The registry to validate against; tests pass fixture event types. */
  readonly schemas?: Readonly<Record<string, OutboxEventSchema>>;
}

/**
 * Writes one outbox event inside the caller's transaction (the one that set
 * the tenant context with withTransactionContext). Throws
 * OutboxPayloadError before touching the database when the event breaks its
 * registered schema.
 */
export async function writeOutboxEvent(
  tx: ContextTransaction,
  input: OutboxEventInput,
  options: OutboxWriterOptions = {},
): Promise<void> {
  const schemaVersion = input.schemaVersion ?? 1;
  validateOutboxPayload(
    input.eventType,
    schemaVersion,
    input.aggregateType,
    input.payload,
    options.schemas ?? OUTBOX_EVENT_SCHEMAS,
  );
  await tx.insert(coreOutboxInsert).values({
    tenantId: input.tenantId,
    actorType: input.actor.type,
    actorId: input.actor.type === 'system' ? null : input.actor.id,
    eventType: input.eventType,
    schemaVersion,
    aggregateType: input.aggregateType,
    aggregateId: input.aggregateId,
    payload: { ...input.payload },
    correlationId:
      input.correlationId === undefined ? (getCorrelationId() ?? null) : input.correlationId,
  });
}
