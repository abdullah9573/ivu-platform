import { Logger } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import {
  HQ_TENANT_ID,
  withTransactionContext,
  writeOutboxEvent,
  type Database,
  type TransactionContext,
} from '../../../../platform/index.js';

// Publishing the campus-to-learning events of SRS §19 (Milestone 2 task 16;
// migration 20270122000100). Triggers queue one sis.lms_events row per
// change; the worker publishes each as a core outbox event on its tenant in
// a core transaction on HQ's stream (D9), then marks it published. A crash
// between the two publishes it again as a new outbox event (a new id), so
// the consumers' state version, not the event id, makes that second
// delivery change nothing (OBX-4).

const logger = new Logger('Sis');

const WORKER_CONTEXT: TransactionContext = {
  tenantIds: [HQ_TENANT_ID],
  personId: null,
  scopeAll: false,
};

/** How many events one page publishes. */
export const LMS_EVENT_BATCH = 100;

const MAX_EVENT_PAGES = 20;

/** EnrollmentCreated (SRS §19): a new course enrollment. */
export const ENROLLMENT_CREATED_EVENT = 'sis.course_enrollment.created';
/** A course enrollment that ended or changed section. */
export const ENROLLMENT_CHANGED_EVENT = 'sis.course_enrollment.changed';
/**
 * A course offering open for delivery. Not SRS CoursePublished, which is
 * the curriculum release of task M2-24 (milestone row 24).
 */
export const OFFERING_OPENED_EVENT = 'sis.course_offering.opened';

type QueuedEvent = 'enrollment_created' | 'enrollment_changed' | 'offering_opened';

interface PendingEvent {
  readonly event_id: string;
  readonly tenant_id: string;
  readonly event: QueuedEvent;
  readonly aggregate_id: string;
}

/** The outbox event of one queued row: type, aggregate and payload. */
export function lmsOutboxEvent(row: Pick<PendingEvent, 'event' | 'aggregate_id'>): {
  readonly eventType: string;
  readonly aggregateType: string;
  readonly payload: Readonly<Record<string, string>>;
} {
  if (row.event === 'offering_opened') {
    return {
      eventType: OFFERING_OPENED_EVENT,
      aggregateType: 'sis.course_offering',
      payload: { course_offering_id: row.aggregate_id },
    };
  }
  return {
    eventType:
      row.event === 'enrollment_created' ? ENROLLMENT_CREATED_EVENT : ENROLLMENT_CHANGED_EVENT,
    aggregateType: 'sis.course_enrollment',
    payload: { course_enrollment_id: row.aggregate_id },
  };
}

async function publishOne(db: Database, row: PendingEvent): Promise<void> {
  const event = lmsOutboxEvent(row);
  await withTransactionContext(
    db,
    { tenantIds: [row.tenant_id], personId: null, scopeAll: false },
    (tx) =>
      writeOutboxEvent(tx, {
        tenantId: row.tenant_id,
        actor: { type: 'system' },
        eventType: event.eventType,
        aggregateType: event.aggregateType,
        aggregateId: row.aggregate_id,
        payload: event.payload,
      }),
  );
  await withTransactionContext(db, WORKER_CONTEXT, (tx) =>
    tx.execute(
      sql`SELECT sis.mark_lms_event_published(${row.tenant_id}::uuid, ${row.event_id}::uuid)`,
    ),
  );
}

/**
 * Publishes every queued campus-to-learning event as a core outbox event on
 * its tenant, oldest first. Returns how many it published.
 */
export async function publishLmsEvents(db: Database, batchSize = LMS_EVENT_BATCH): Promise<number> {
  let total = 0;
  for (let page = 0; page < MAX_EVENT_PAGES; page += 1) {
    let failed = 0;
    const pending = await withTransactionContext(db, WORKER_CONTEXT, async (tx) => {
      const result = await tx.execute<PendingEvent>(
        sql`SELECT p.event_id::text, p.tenant_id::text, p.event, p.aggregate_id::text
              FROM sis.pending_lms_events(${batchSize}::integer) p`,
      );
      return result.rows;
    });
    for (const row of pending) {
      // One failing event never holds the others back: it is logged by code
      // and tried again on the next run.
      try {
        await publishOne(db, row);
        total += 1;
      } catch {
        failed += 1;
        logger.warn({ code: 'sis.lms_event_publish_failed' }, 'Campus event deferred');
      }
    }
    // A page of failures only: stop, so a stuck page is not read again.
    if (failed > 0 && failed === pending.length) break;
    if (pending.length < batchSize) break;
  }
  return total;
}
