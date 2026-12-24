import { type TenantTransfer, type TransferCommentCode } from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import { type Database } from '../../../../platform/index.js';
import { type TransferChange, type TransferWrite } from './transfer-access.js';
import { tenantWrite } from './transfer-writes.js';

// Commenting on a student transfer (Milestone 1 task 30; owner decision
// 2026-12-19): the sending franchise's admin, once, before the deadline; it
// can never refuse.

/** The sending franchise's admin comments once, before the deadline; it never refuses. */
export function commentOnTransfer(
  db: Database,
  request: TransferWrite,
  tenantId: string,
  transferId: string,
  commentCode: TransferCommentCode,
): Promise<TransferChange<TenantTransfer>> {
  return tenantWrite(db, request, tenantId, transferId, async (tx, correlationId) => {
    await tx.execute(
      sql`SELECT sis.comment_on_transfer(${transferId}::uuid, ${commentCode},
                                         ${correlationId}::uuid)`,
    );
  });
}
