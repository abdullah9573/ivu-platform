import * as z from 'zod';
import { loggingAlertSink, type AlertSink } from '../alerts/alerts.js';
import type { OutboxEnvelope } from '../outbox/relay/event-publisher.js';
import { OutboxPayloadError, validateOutboxPayload } from '../outbox/writer/event-schemas.js';
import {
  PING_TIMEOUT_MS,
  TenantJobInputError,
  TenantQueueFullError,
  type TenantJobQueue,
} from './tenant-job-queue.js';

// The consuming side of domain events (database design D13; threat model
// OBX-1, OBX-4, VK-2). Delivery from SNS/SQS is at least once, so the same
// event can arrive twice; each subscription turns an event into a tenant job
// whose BullMQ job id is `<consumer>--<event id>`, and BullMQ ignores a job
// whose id it already holds (pending, or kept for 8 days when finished). So a
// handler usually runs once per event and consumer, but handlers must still
// be idempotent.
//
// Each message is handled on its own, and a valid event never reaches the
// dead-letter queue (reviews S4, SF-3, R2-D2, R2-S2):
// - acknowledged once its jobs are queued;
// - its tenant at the pending-job cap: sent again with a growing delay
//   (30 s doubling, at most 900 s, the SQS maximum per send) and the
//   original deleted, so its receive count starts over; an alert is raised;
// - the queue backend (Valkey) failing: checked with a small write BEFORE
//   each receive (reviews R3-1, R4-S1), so while it is down, full, read-only
//   or refusing the worker no message is received and no receive count
//   grows; polling pauses 30 s, doubling to at most 5 minutes. Any error in
//   the middle of a batch that is not a known problem of one message (below)
//   is treated the same way, and so is a queueing call that takes longer
//   than the ping timeout (R4-N2): the batch stops and those messages come
//   back after the pause (P5-1, below). The pause returns to 30 s only
//   after a batch ends without such a failure (R4-SN2);
// - after any pause, the next poll is a PROBE that receives one message
//   only; full batches of 10 resume only after a probe has proven the
//   backend: a queueing call returned (a job added or a duplicate) or the
//   tenant-full answer came back. A probe that proves nothing (an empty
//   batch, an invalid envelope, an event no subscription takes) keeps the
//   probe mode and the pause length (R6-S1, R6-D1). When a batch fails
//   mid-way, the rest of it is hidden for the pause length and the message
//   that failed for twice that, so nothing is received again before the
//   pause ends and successive probes rotate through the waiting messages
//   (P5-1). The bound: after the first failure, each failing cycle spends
//   at most ONE receive, on the probe message (R6-D4). With several messages
//   waiting, no message reaches the queue's dead-letter limit (5 receives)
//   in the first 12 minutes; a lone waiting message can reach it after
//   about 15 minutes of an outage in which pings pass but writes fail (the
//   pause grows 30, 60, 120, 240, then 300 s), and then the dead-letter
//   alert fires and the redrive step in apps/api/AGENTS.md brings it back.
//   While pings fail, no receive is spent at all;
// - a known problem of one message (TenantJobInputError from the queue, or
//   a subscription's sourceId() throwing): like an invalid envelope, that
//   message is left unacknowledged with an alert and the batch goes on;
// - not a valid envelope of a registered event: never acknowledged, so SQS
//   moves it to the dead-letter queue after its receive limit; an alert is
//   raised, and so does the dead-letter check (sqs-event-source.ts).

/** One message as the source delivered it. */
export interface ReceivedMessage {
  /** Opaque handle to acknowledge it (the SQS receipt handle). */
  readonly handle: string;
  readonly body: string;
  /** How often this event was already sent again because its tenant was full. */
  readonly deferrals: number;
  /**
   * The message attributes as delivered (for SNS raw delivery: `event_type`
   * and `tenant_id`), so a re-sent event keeps them (review R3-7).
   */
  readonly attributes?: Readonly<
    Record<string, { readonly DataType: string; readonly StringValue?: string }>
  >;
}

/** Where domain events arrive from (SQS in AWS and locally; a fake in tests). */
export interface EventSource {
  /** Receives up to `maxMessages` (1 to 10; default 10) messages. */
  receive(maxMessages?: number): Promise<readonly ReceivedMessage[]>;
  /**
   * Keeps the given received messages hidden for `seconds` (0 to 43,200)
   * before they can be received again (P5-1).
   */
  hide(handles: readonly string[], seconds: number): Promise<void>;
  /** Deletes the given messages; they are never delivered again. */
  acknowledge(handles: readonly string[]): Promise<void>;
  /**
   * Sends the message body again, visible after `delaySeconds` (0 to 900)
   * and marked with `deferrals`, then deletes the original.
   */
  requeue(message: ReceivedMessage, delaySeconds: number, deferrals: number): Promise<void>;
}

/** The first delay for an event of a full tenant; it doubles per deferral. */
export const TENANT_FULL_FIRST_DELAY_SECONDS = 30;
/** SQS allows at most 15 minutes of delay per send. */
export const MAX_DELAY_SECONDS = 900;
/** The first pause after the queue backend fails; it doubles per failure. */
export const PAUSE_AFTER_FAILURE_MS = 30_000;
/** The longest pause while the queue backend stays down. */
export const MAX_PAUSE_MS = 300_000;

/** The queue the consumer feeds (a TenantJobQueue; an interface for tests). */
export type ConsumerQueue = Pick<TenantJobQueue, 'add' | 'ping'>;

/** Thrown when a queueing call takes longer than the ping timeout (R4-N2). */
class QueueTimeoutError extends Error {
  override readonly name = 'TimeoutError';
}

/** A subscription's sourceId() failed: a problem of this event only (R4-S1). */
class SourceIdError extends Error {
  override readonly name = 'SourceIdError';
}

async function withTimeout<T>(work: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new QueueTimeoutError('the queue backend did not answer in time')),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Turns one event type into a tenant job. */
export interface EventSubscription {
  /** Consumer name, part of the deduplication id, for example `authz-sync`. */
  readonly consumer: string;
  readonly eventTypes: readonly string[];
  readonly jobName: string;
  /** The source row the worker re-reads: an id from the event, never a scope. */
  sourceId(event: OutboxEnvelope): string;
  /**
   * The queue of this subscription's jobs; the consumer's own queue when
   * unset. The identity jobs have their own queue (task 14), so their
   * Keycloak calls never hold up the OpenFGA sync.
   */
  readonly queue?: ConsumerQueue;
}

const uuid = z.uuid();
const envelopeSchema = z.strictObject({
  id: uuid,
  tenantId: uuid,
  eventType: z.string(),
  schemaVersion: z.number().int().min(1),
  aggregateType: z.string(),
  aggregateId: uuid,
  actorType: z.enum(['person', 'service', 'agent', 'system']),
  actorId: uuid.nullable(),
  correlationId: uuid.nullable(),
  payload: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])),
  occurredAt: z.iso.datetime(),
});

/** Counts of one poll. */
export interface ConsumeResult {
  readonly received: number;
  readonly enqueued: number;
  readonly duplicates: number;
  readonly rejected: number;
  /** Events of a full tenant sent again with a delay. */
  readonly requeued: number;
  /** True when this poll paused, or found polling paused, after a failure. */
  readonly paused: boolean;
}

/** Parses a message body into a registered event, or returns null. */
export function parseEnvelope(body: string): OutboxEnvelope | null {
  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch {
    return null;
  }
  const parsed = envelopeSchema.safeParse(json);
  if (!parsed.success) return null;
  try {
    validateOutboxPayload(
      parsed.data.eventType,
      parsed.data.schemaVersion,
      parsed.data.aggregateType,
      parsed.data.payload,
    );
  } catch (error) {
    if (error instanceof OutboxPayloadError) return null;
    throw error;
  }
  return parsed.data;
}

/** The delay before an event of a full tenant is tried again. */
export function tenantFullDelaySeconds(deferrals: number): number {
  return Math.min(MAX_DELAY_SECONDS, TENANT_FULL_FIRST_DELAY_SECONDS * 2 ** Math.max(0, deferrals));
}

/** Moves events from a source into tenant jobs, once per event and consumer. */
export class DomainEventConsumer {
  private readonly alert: AlertSink;
  private readonly now: () => number;
  private readonly queueTimeoutMs: number;
  private pausedUntil = 0;
  private nextPauseMs = PAUSE_AFTER_FAILURE_MS;
  /** True after a pause until a one-message probe batch succeeds (P5-1). */
  private probing = false;

  constructor(
    private readonly source: EventSource,
    private readonly queue: ConsumerQueue,
    private readonly subscriptions: readonly EventSubscription[],
    options: {
      readonly alert?: AlertSink;
      readonly now?: () => Date;
      /** Timeout of each queueing call; default the ping timeout (tests inject it). */
      readonly queueTimeoutMs?: number;
    } = {},
  ) {
    this.alert = options.alert ?? loggingAlertSink();
    const clock = options.now ?? (() => new Date());
    this.now = () => clock().getTime();
    this.queueTimeoutMs = Math.max(1, Math.trunc(options.queueTimeoutMs ?? PING_TIMEOUT_MS));
  }

  /** Pauses polling; returns the pause length in milliseconds. */
  private pause(reason: string, subject: string): number {
    this.probing = true;
    const pauseMs = this.nextPauseMs;
    this.pausedUntil = this.now() + pauseMs;
    this.nextPauseMs = Math.min(MAX_PAUSE_MS, pauseMs * 2);
    this.alert({
      source: 'events',
      code: 'event-consumer-paused',
      subject,
      message: `${reason}; polling pauses for ${pauseMs / 1000} s`,
    });
    return pauseMs;
  }

  /**
   * Queues the event's job for every subscription that wants it (a sent-again
   * message queues only what it missed); counts what was added.
   */
  private async queueEvent(
    event: OutboxEnvelope,
    result: { enqueued: number; duplicates: number },
    proof: { backendProven: boolean },
  ): Promise<void> {
    for (const subscription of this.subscriptions) {
      if (!subscription.eventTypes.includes(event.eventType)) continue;
      let sourceId: string;
      try {
        sourceId = subscription.sourceId(event);
      } catch {
        throw new SourceIdError('the subscription found no source id in the event');
      }
      // A message sent again queues only what it missed: the job id
      // dedupes. Bounded, so a backend that drops mid-batch makes the
      // call fail (and pause) instead of hang (R4-N2).
      const added = await withTimeout(
        (subscription.queue ?? this.queue).add(
          subscription.jobName,
          { tenantId: event.tenantId, sourceId },
          { jobId: `${subscription.consumer}--${event.id}` },
        ),
        this.queueTimeoutMs,
      );
      proof.backendProven = true;
      if (added.duplicate) result.duplicates += 1;
      else result.enqueued += 1;
    }
  }

  /** Sends a full tenant's event again later; a failed resend leaves the original to return. */
  private async requeueFullTenant(
    message: ReceivedMessage,
    event: OutboxEnvelope,
    result: { requeued: number },
  ): Promise<void> {
    const delay = tenantFullDelaySeconds(message.deferrals);
    this.alert({
      source: 'events',
      code: 'tenant-queue-full',
      subject: event.tenantId,
      message: `the tenant has too many pending jobs; its event is sent again in ${delay} s`,
    });
    try {
      await this.source.requeue(message, delay, message.deferrals + 1);
      result.requeued += 1;
    } catch (requeueError) {
      // The original stays; its visibility timeout brings it back.
      this.alert({
        source: 'events',
        code: 'event-requeue-failed',
        subject: event.id,
        message: `sending the event again failed (${requeueError instanceof Error ? requeueError.name : 'unknown error'}); it returns after its visibility timeout`,
      });
    }
  }

  /**
   * Pauses polling after a backend failure and hides the rest of the batch
   * for the pause (the failed message twice as long).
   */
  private async pauseAfterFailure(
    error: unknown,
    event: OutboxEnvelope,
    message: ReceivedMessage,
    remaining: readonly ReceivedMessage[],
  ): Promise<void> {
    const pauseMs = this.pause(
      `queueing an event failed (${error instanceof Error ? error.name : 'unknown error'})`,
      event.id,
    );
    // The rest of the batch stays hidden for the pause, so no extra
    // receive is spent on it before the pause ends; the message that
    // failed stays hidden twice as long, so the next probe takes another
    // waiting message and receives rotate instead of piling on one (P5-1).
    const seconds = Math.ceil(pauseMs / 1000);
    const rest = remaining.map((item) => item.handle);
    try {
      await this.source.hide([message.handle], Math.min(43_200, seconds * 2));
      if (rest.length > 0) await this.source.hide(rest, Math.min(43_200, seconds));
    } catch (hideError) {
      // The messages return after their normal visibility timeout, so a
      // receive may be spent on them before the pause ends (R6-N3).
      this.alert({
        source: 'events',
        code: 'event-hide-failed',
        subject: event.id,
        message: `hiding the unprocessed messages failed (${hideError instanceof Error ? hideError.name : 'unknown error'}); they return after their visibility timeout`,
      });
    }
  }

  /** Receives one batch, queues its jobs and acknowledges what was queued. */
  async pollOnce(): Promise<ConsumeResult> {
    const result = { received: 0, enqueued: 0, duplicates: 0, rejected: 0, requeued: 0 };
    if (this.now() < this.pausedUntil) return { ...result, paused: true };
    // No receive while the backend is down: a receive would count toward
    // the dead-letter limit of every message it returns (R3-1).
    try {
      await this.queue.ping();
    } catch (error) {
      this.pause(
        `the queue backend refused or did not answer (${error instanceof Error ? error.name : 'unknown error'})`,
        'valkey',
      );
      return { ...result, paused: true };
    }
    const messages = await this.source.receive(this.probing ? 1 : 10);
    result.received = messages.length;
    const done: string[] = [];
    let paused = false;
    // Set when the backend answered a queueing call (R6-S1).
    const proof = { backendProven: false };
    for (const [index, message] of messages.entries()) {
      const event = parseEnvelope(message.body);
      if (event === null) {
        result.rejected += 1;
        this.alert({
          source: 'events',
          code: 'event-rejected',
          message:
            'a message is not a valid envelope of a registered event; it goes to the dead-letter queue',
        });
        continue;
      }
      try {
        await this.queueEvent(event, result, proof);
        done.push(message.handle);
      } catch (error) {
        if (error instanceof TenantQueueFullError) {
          // The backend answered (the reservation script ran): it is up.
          proof.backendProven = true;
          await this.requeueFullTenant(message, event, result);
          continue;
        }
        if (error instanceof TenantJobInputError || error instanceof SourceIdError) {
          // A problem with this message only: leave it (it reaches the
          // dead-letter queue if it keeps failing) and go on (R3-1, R4-S1).
          result.rejected += 1;
          this.alert({
            source: 'events',
            code: 'event-handling-failed',
            subject: event.id,
            message: `the event could not be queued (${error.name}); it is left for the dead-letter queue`,
          });
          continue;
        }
        // Anything else is taken as the backend failing (unreachable, out of
        // memory, read-only, refusing, too slow): stop and pause (R4-S1).
        await this.pauseAfterFailure(error, event, message, messages.slice(index + 1));
        paused = true;
        break;
      }
    }
    if (done.length > 0) await this.source.acknowledge(done);
    // Only a batch that proved the backend and ended without a failure
    // resets the pause (R4-SN2) and ends probing (P5-1, R6-S1).
    if (!paused && proof.backendProven) {
      this.nextPauseMs = PAUSE_AFTER_FAILURE_MS;
      this.probing = false;
    }
    return { ...result, paused };
  }
}
