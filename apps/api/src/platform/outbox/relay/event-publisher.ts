// The message bus behind one interface (AGENTS.md section 4: every outside
// service sits behind one interface, with a fake until the real one is
// chosen). The relay hands it committed outbox events in (writer_xid, id)
// order; the SNS implementation publishes them to the domain-events topic,
// the in-memory fake (testing/) keeps them for assertions.

/**
 * A published domain event (database design D13): thin, IDs and codes only.
 * Consumers deduplicate on `id` (delivery is at least once, threat model OBX-4).
 */
export interface OutboxEnvelope {
  /** The outbox row id (UUIDv7): the deduplication key for every consumer. */
  readonly id: string;
  readonly tenantId: string;
  readonly eventType: string;
  readonly schemaVersion: number;
  readonly aggregateType: string;
  readonly aggregateId: string;
  readonly actorType: string;
  readonly actorId: string | null;
  readonly correlationId: string | null;
  /** IDs and codes only (app.outbox_insert_guard, OUTBOX_EVENT_SCHEMAS). */
  readonly payload: Readonly<Record<string, string | number | boolean | null>>;
  /** When the event was written: the time inside its UUIDv7 id, ISO 8601 UTC. */
  readonly occurredAt: string;
}

/** Limits of one publish call. */
export interface PublishOptions {
  /**
   * Wall-clock time (epoch ms) by which the call must return. A publisher
   * stops before it and returns the prefix confirmed so far (review R2-S1).
   */
  readonly deadline?: number;
}

/** Where the relay sends events. */
export interface EventPublisher {
  /**
   * Publishes the events in the given order and returns how many of the
   * leading events the bus confirmed (all of them on success). It never
   * skips one: when event n fails, events after n are not counted, so the
   * relay moves its cursor only over a gap-free prefix. It may throw instead
   * of returning a short count; the relay then publishes the whole batch
   * again later (at least once).
   */
  publish(events: readonly OutboxEnvelope[], options?: PublishOptions): Promise<number>;
}

/** The time inside a UUIDv7 (its first 48 bits, milliseconds since the epoch). */
export function uuidv7Time(id: string): Date {
  return new Date(Number.parseInt(id.replace(/-/g, '').slice(0, 12), 16));
}
