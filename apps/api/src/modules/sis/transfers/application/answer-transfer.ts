import { type TenantTransfer, type TransferDeclineReason } from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import { type Database } from '../../../../platform/index.js';
import { type TransferChange, type TransferWrite } from './transfer-access.js';
import { tenantWrite } from './transfer-writes.js';

// Answering a student transfer (Milestone 1 task 30; owner decision
// 2026-12-19): the receiving franchise's admin accepts or declines.

/** The receiving franchise's admin accepts a requested transfer. */
export function acceptTransfer(
  db: Database,
  request: TransferWrite,
  tenantId: string,
  transferId: string,
): Promise<TransferChange<TenantTransfer>> {
  return tenantWrite(db, request, tenantId, transferId, async (tx, correlationId) => {
    await tx.execute(
      sql`SELECT sis.answer_transfer(${transferId}::uuid, true, NULL, ${correlationId}::uuid)`,
    );
  });
}

/** The receiving franchise's admin declines a requested transfer with a reason code. */
export function declineTransfer(
  db: Database,
  request: TransferWrite,
  tenantId: string,
  transferId: string,
  reasonCode: TransferDeclineReason,
): Promise<TransferChange<TenantTransfer>> {
  return tenantWrite(db, request, tenantId, transferId, async (tx, correlationId) => {
    await tx.execute(
      sql`SELECT sis.answer_transfer(${transferId}::uuid, false, ${reasonCode},
                                     ${correlationId}::uuid)`,
    );
  });
}
