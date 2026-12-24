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

// Telling the student that their transfer is complete (Milestone 1 task 30;
// OPS-06 "the student is notified"; migration 20261230900300). The approval
// queues one notice on the receiving franchise (sis.transfer_notices); the
// worker publishes it as a core outbox event on that tenant in a core
// transaction (D9), and the notification trigger sends one in-app notice
// with its email that names no franchise, course or grade.

const logger = new Logger('Sis');

const WORKER_CONTEXT: TransactionContext = {
  tenantIds: [HQ_TENANT_ID],
  personId: null,
  scopeAll: false,
};

/** How many notices one page publishes. */
export const TRANSFER_NOTICE_BATCH = 100;

const MAX_NOTICE_PAGES = 20;

/** The event type of a completed transfer's notice. */
export const TRANSFER_NOTICE_EVENT = 'sis.transfer_notice.completed';

/**
 * Publishes every queued transfer notice as a core outbox event on its
 * tenant, then marks it published (a crash between the two publishes it
 * again; the delivery key names the notice, so it sends once). Returns how
 * many it published.
 */
export async function publishTransferNotices(
  db: Database,
  batchSize = TRANSFER_NOTICE_BATCH,
): Promise<number> {
  let total = 0;
  for (let page = 0; page < MAX_NOTICE_PAGES; page += 1) {
    let failed = 0;
    const pending = await withTransactionContext(db, WORKER_CONTEXT, async (tx) => {
      const result = await tx.execute<{ notice_id: string; tenant_id: string }>(
        sql`SELECT p.notice_id::text, p.tenant_id::text
              FROM sis.pending_transfer_notices(${batchSize}::integer) p`,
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
              eventType: TRANSFER_NOTICE_EVENT,
              aggregateType: 'sis.transfer_notice',
              aggregateId: notice.notice_id,
              payload: { notice_id: notice.notice_id },
            }),
        );
        await withTransactionContext(db, WORKER_CONTEXT, (tx) =>
          tx.execute(sql`SELECT sis.mark_transfer_notice_published(${notice.notice_id}::uuid)`),
        );
        total += 1;
      } catch {
        failed += 1;
        logger.warn({ code: 'sis.transfer_notice_publish_failed' }, 'Transfer notice deferred');
      }
    }
    // A page of failures only: stop, so a stuck page is not read again.
    if (failed > 0 && failed === pending.length) break;
    if (pending.length < batchSize) break;
  }
  return total;
}

/** A transfer notice, as the notification job reads it in its tenant. */
export interface TransferNoticeFacts {
  readonly noticeId: string;
  readonly tenantId: string;
  readonly studentId: string;
  readonly transferId: string;
  /** False once a later transfer of the same program enrollment completed. */
  readonly current: boolean;
}

/** Reads a transfer notice through its definer, in the notice's own tenant. */
export async function readTransferNotice(
  tx: ContextTransaction,
  noticeId: string,
): Promise<TransferNoticeFacts | undefined> {
  const result = await tx.execute<{
    notice_id: string;
    tenant_id: string;
    student_id: string;
    transfer_id: string;
    current_transfer: boolean;
  }>(
    sql`SELECT n.notice_id::text, n.tenant_id::text, n.student_id::text, n.transfer_id::text,
               n.current_transfer
          FROM sis.transfer_notice(${noticeId}::uuid) n`,
  );
  const row = result.rows[0];
  if (row === undefined) return undefined;
  return {
    noticeId: row.notice_id,
    tenantId: row.tenant_id,
    studentId: row.student_id,
    transferId: row.transfer_id,
    current: row.current_transfer,
  };
}
