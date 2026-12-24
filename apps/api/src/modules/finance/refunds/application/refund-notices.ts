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

// Telling the student that their refund is complete (Milestone 2 task 6;
// CMS-FIN-03; decision log 2026-12-24, task 54 open question 2; migration
// 20270107000200). A succeeded refund queues one notice on its book
// (finance.refund_notices, a trigger); the worker publishes it as a core
// outbox event on that tenant in a core transaction (D9), and the
// notification trigger sends one in-app notice with its email that names no
// amount, payment method or reason (D12).

const logger = new Logger('Finance');

const WORKER_CONTEXT: TransactionContext = {
  tenantIds: [HQ_TENANT_ID],
  personId: null,
  scopeAll: false,
};

/** How many notices one page publishes. */
export const REFUND_NOTICE_BATCH = 100;

const MAX_NOTICE_PAGES = 20;

/** The event type of a succeeded refund's notice. */
export const REFUND_NOTICE_EVENT = 'finance.refund_notice.succeeded';

/**
 * Publishes every queued refund notice as a core outbox event on its
 * tenant, then marks it published (a crash between the two publishes it
 * again; the delivery key names the notice, so it sends once). Returns how
 * many it published.
 */
export async function publishRefundNotices(
  db: Database,
  batchSize = REFUND_NOTICE_BATCH,
): Promise<number> {
  let total = 0;
  for (let page = 0; page < MAX_NOTICE_PAGES; page += 1) {
    let failed = 0;
    const pending = await withTransactionContext(db, WORKER_CONTEXT, async (tx) => {
      const result = await tx.execute<{ notice_id: string; tenant_id: string }>(
        sql`SELECT p.notice_id::text, p.tenant_id::text
              FROM finance.pending_refund_notices(${batchSize}::integer) p`,
      );
      return result.rows;
    });
    for (const notice of pending) {
      // One failing notice never holds the others back: it is logged by
      // code and tried again on the next run.
      try {
        await withTransactionContext(
          db,
          { tenantIds: [notice.tenant_id], personId: null, scopeAll: false },
          (tx) =>
            writeOutboxEvent(tx, {
              tenantId: notice.tenant_id,
              actor: { type: 'system' },
              eventType: REFUND_NOTICE_EVENT,
              aggregateType: 'finance.refund_notice',
              aggregateId: notice.notice_id,
              payload: { notice_id: notice.notice_id },
            }),
        );
        await withTransactionContext(db, WORKER_CONTEXT, (tx) =>
          tx.execute(sql`SELECT finance.mark_refund_notice_published(${notice.notice_id}::uuid)`),
        );
        total += 1;
      } catch {
        failed += 1;
        logger.warn({ code: 'finance.refund_notice_publish_failed' }, 'Refund notice deferred');
      }
    }
    // A page of failures only: stop, so a stuck page is not read again.
    if (failed > 0 && failed === pending.length) break;
    if (pending.length < batchSize) break;
  }
  return total;
}

/** A refund notice as the notification job reads it, in its own tenant. */
export interface RefundNoticeFacts {
  readonly noticeId: string;
  readonly tenantId: string;
  readonly personId: string;
}

/** Reads one refund notice in the caller's tenant scope (the notification job). */
export async function readRefundNotice(
  tx: ContextTransaction,
  noticeId: string,
): Promise<RefundNoticeFacts | undefined> {
  const result = await tx.execute<{ notice_id: string; tenant_id: string; person_id: string }>(
    sql`SELECT n.notice_id::text, n.tenant_id::text, n.person_id::text
          FROM finance.refund_notice(${noticeId}::uuid) n`,
  );
  const row = result.rows[0];
  return row === undefined
    ? undefined
    : { noticeId: row.notice_id, tenantId: row.tenant_id, personId: row.person_id };
}
