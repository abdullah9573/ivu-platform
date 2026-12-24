import { Logger } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import {
  HQ_TENANT_ID,
  withTransactionContext,
  writeOutboxEvent,
  type ContextTransaction,
  type Database,
  type TransactionContext,
} from '../../../../platform/index.js';

// Telling HQ admissions before an intake's enrollment window closes on an
// accepted applicant who is still held (Milestone 1 task 28c; owner
// decision 2026-12-24 on duplicates; migration 20261231000300). The
// worker's enrollment sweep raises it for a held application
// (sis.raise_enrollment_window_alert(): only the worker, only within the
// alert days of the setting in force, once per application and HQ
// admissions officer); the worker publishes each as a core outbox event on
// HQ (D9), and the notification trigger sends the number and the days
// left, never the reason.

const logger = new Logger('Sis');

const WORKER_CONTEXT: TransactionContext = {
  tenantIds: [HQ_TENANT_ID],
  personId: null,
  scopeAll: false,
};

/** The event type of a window alert. */
export const ENROLLMENT_WINDOW_ALERT_EVENT = 'sis.enrollment_window_alert.hq';

/**
 * Raises the window alert of a held application, in the caller's context
 * (the definer acts for the worker only). Never fails the caller: an error
 * is logged with a code and the next sweep tries again.
 */
export async function raiseEnrollmentWindowAlert(
  db: Database,
  context: TransactionContext,
  applicationId: string,
): Promise<void> {
  try {
    await withTransactionContext(db, context, (tx) =>
      tx.execute(sql`SELECT sis.raise_enrollment_window_alert(${applicationId}::uuid)`),
    );
  } catch {
    logger.warn({ code: 'sis.enrollment_window_alert_failed' }, 'Window alert deferred');
  }
}

/** How many window alerts one run publishes at most. */
export const WINDOW_ALERT_BATCH = 200;

/**
 * Publishes each raised window alert as a core outbox event on HQ, then
 * marks it published; one failing alert is logged and tried again later.
 * Returns how many it published.
 */
export async function publishEnrollmentWindowAlerts(
  db: Database,
  batchSize = WINDOW_ALERT_BATCH,
): Promise<number> {
  const pending = await withTransactionContext(db, WORKER_CONTEXT, async (tx) => {
    const result = await tx.execute<{ alert_id: string }>(
      sql`SELECT p.alert_id::text FROM sis.pending_enrollment_window_alerts(${batchSize}::integer) p`,
    );
    return result.rows;
  });
  let total = 0;
  for (const alert of pending) {
    try {
      await withTransactionContext(db, WORKER_CONTEXT, (tx) =>
        writeOutboxEvent(tx, {
          tenantId: HQ_TENANT_ID,
          actor: { type: 'system' },
          eventType: ENROLLMENT_WINDOW_ALERT_EVENT,
          aggregateType: 'sis.enrollment_window_alert',
          aggregateId: alert.alert_id,
          payload: { alert_id: alert.alert_id },
        }),
      );
      await withTransactionContext(db, WORKER_CONTEXT, (tx) =>
        tx.execute(sql`SELECT sis.mark_enrollment_window_alert_published(${alert.alert_id}::uuid)`),
      );
      total += 1;
    } catch {
      logger.warn({ code: 'sis.enrollment_window_alert_publish_failed' }, 'Window alert deferred');
    }
  }
  return total;
}

/** One window alert as its notification job re-reads it (ids and counts only). */
export interface EnrollmentWindowAlertFacts {
  readonly alertId: string;
  readonly tenantId: string;
  readonly recipientPersonId: string;
  readonly applicationNumber: string;
  readonly daysLeft: number;
  /** Whether the recipient still holds the code and the applicant is still not enrolled. */
  readonly recipientCurrent: boolean;
}

/** Reads one window alert in the notification job's transaction (HQ scope). */
export async function readEnrollmentWindowAlert(
  tx: ContextTransaction,
  alertId: string,
): Promise<EnrollmentWindowAlertFacts | undefined> {
  const result = await tx.execute<{
    alert_id: string;
    tenant_id: string;
    recipient_person_id: string;
    application_number: string;
    days_left: number;
    recipient_current: boolean;
  }>(
    sql`SELECT a.alert_id::text, a.tenant_id::text, a.recipient_person_id::text,
               a.application_number, a.days_left, a.recipient_current
          FROM sis.enrollment_window_alert(${alertId}::uuid) a`,
  );
  const row = result.rows[0];
  if (row === undefined) return undefined;
  return {
    alertId: row.alert_id,
    tenantId: row.tenant_id,
    recipientPersonId: row.recipient_person_id,
    applicationNumber: row.application_number,
    daysLeft: Number(row.days_left),
    recipientCurrent: row.recipient_current,
  };
}
