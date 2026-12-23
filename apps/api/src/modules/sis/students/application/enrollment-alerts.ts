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

// Telling staff that an accepted applicant could not be enrolled yet
// (Milestone 1 task 28; owner decision 2026-12-24; migration 20261225000500).
// When the enrollment step finds an accepted application held by a check or
// a duplicate-person review, or refused by the gate, it raises one alert
// per counsellor of the handling franchise and per HQ admissions officer
// (sis.raise_enrollment_alert(), once each). The worker publishes each
// alert as a core outbox event on its tenant in a core transaction (D9),
// and the notification triggers send one in-app notice (with its email)
// that names the application only, never the reason.

const logger = new Logger('Sis');

/** The audiences of an alert; each has its own template and event type. */
export const ENROLLMENT_ALERT_AUDIENCES = ['franchise', 'hq'] as const;

/** An alert audience. */
export type EnrollmentAlertAudience = (typeof ENROLLMENT_ALERT_AUDIENCES)[number];

function isAudience(value: string): value is EnrollmentAlertAudience {
  return (ENROLLMENT_ALERT_AUDIENCES as readonly string[]).includes(value);
}

/** The worker's transactions: the HQ tenant to list the alerts. */
const WORKER_CONTEXT: TransactionContext = {
  tenantIds: [HQ_TENANT_ID],
  personId: null,
  scopeAll: false,
};

/**
 * Raises the alerts of an application held at enrollment, in a transaction
 * of its own; never fails its caller (a failure is logged by code, and the
 * sweep raises them on its next run).
 */
export async function raiseEnrollmentAlert(
  db: Database,
  context: TransactionContext,
  applicationId: string,
): Promise<void> {
  try {
    await withTransactionContext(db, context, (tx) =>
      tx.execute(sql`SELECT sis.raise_enrollment_alert(${applicationId}::uuid)`),
    );
  } catch {
    logger.warn({ code: 'sis.enrollment_alert_failed' }, 'Enrollment alert deferred');
  }
}

/** Alerts published per page. */
export const ALERT_PUBLISH_BATCH = 100;

/** At most this many pages per run. */
const MAX_ALERT_PAGES = 20;

/**
 * Publishes the pending alerts, oldest first, each in its own pair of
 * transactions (core outbox, then the sis mark). A crash between the two
 * publishes it again; the delivery key sends it once. Returns how many it
 * published.
 */
export async function publishEnrollmentAlerts(
  db: Database,
  batchSize = ALERT_PUBLISH_BATCH,
): Promise<number> {
  let total = 0;
  for (let page = 0; page < MAX_ALERT_PAGES; page += 1) {
    let failed = 0;
    const pending = await withTransactionContext(db, WORKER_CONTEXT, async (tx) => {
      const result = await tx.execute<{ alert_id: string; tenant_id: string; audience: string }>(
        sql`SELECT p.alert_id::text, p.tenant_id::text, p.audience
              FROM sis.pending_enrollment_alerts(${batchSize}::integer) p`,
      );
      return result.rows;
    });
    for (const alert of pending) {
      // One failing alert never holds the others back: it is logged by
      // code and tried again on the next run (domain review).
      try {
        if (!isAudience(alert.audience)) throw new Error('sis.alert_audience_unknown');
        await withTransactionContext(
          db,
          { tenantIds: [alert.tenant_id], personId: null, scopeAll: false },
          (tx) =>
            writeOutboxEvent(tx, {
              tenantId: alert.tenant_id,
              actor: { type: 'system' },
              eventType: `sis.enrollment_alert.${alert.audience}`,
              aggregateType: 'sis.enrollment_alert',
              aggregateId: alert.alert_id,
              payload: { alert_id: alert.alert_id },
            }),
        );
        await withTransactionContext(db, WORKER_CONTEXT, (tx) =>
          tx.execute(sql`SELECT sis.mark_enrollment_alert_published(${alert.alert_id}::uuid)`),
        );
        total += 1;
      } catch {
        failed += 1;
        logger.warn({ code: 'sis.enrollment_alert_publish_failed' }, 'Alert publish deferred');
      }
    }
    // A page of failures only: stop, so a stuck page is not read again.
    if (failed > 0 && failed === pending.length) break;
    if (pending.length < batchSize) break;
  }
  return total;
}

/** One alert as its notification job re-reads it (ids and codes only). */
export interface EnrollmentAlertFacts {
  readonly alertId: string;
  readonly tenantId: string;
  readonly recipientPersonId: string;
  readonly audience: EnrollmentAlertAudience;
  readonly applicationNumber: string;
  /** Whether the recipient still holds the code that made them a recipient. */
  readonly recipientCurrent: boolean;
}

/**
 * Reads one alert in the notification job's transaction (scope: the event's
 * tenant, the alert's), through the owner's definer; undefined when it is
 * not visible there.
 */
export async function readEnrollmentAlert(
  tx: ContextTransaction,
  alertId: string,
): Promise<EnrollmentAlertFacts | undefined> {
  const result = await tx.execute<{
    alert_id: string;
    tenant_id: string;
    recipient_person_id: string;
    audience: string;
    application_number: string;
    recipient_current: boolean;
  }>(
    sql`SELECT a.alert_id::text, a.tenant_id::text, a.recipient_person_id::text, a.audience,
               a.application_number, a.recipient_current
          FROM sis.enrollment_alert(${alertId}::uuid) a`,
  );
  const row = result.rows[0];
  if (row === undefined || !isAudience(row.audience)) return undefined;
  return {
    alertId: row.alert_id,
    tenantId: row.tenant_id,
    recipientPersonId: row.recipient_person_id,
    audience: row.audience,
    applicationNumber: row.application_number,
    recipientCurrent: row.recipient_current,
  };
}
