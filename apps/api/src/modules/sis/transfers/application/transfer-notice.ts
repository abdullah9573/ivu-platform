import { sql } from 'drizzle-orm';
import type { ContextTransaction } from '../../../../platform/index.js';

// The notification job's read of a completed transfer's notice (Milestone 1
// task 30; OPS-06 "the student is notified"), in the notice's own tenant.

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
