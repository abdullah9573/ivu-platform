import { type Transfer, type TransferRejectReason } from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import { type Database } from '../../../../platform/index.js';
import { mapped, type TransferChange, type TransferWrite } from './transfer-access.js';
import { hqWrite } from './transfer-writes.js';

// Rejecting a student transfer (Milestone 1 task 30): any registrar, a
// live or approved transfer, with a reason code.

/** A registrar rejects a live transfer with a reason code (fresh step-up at the route). */
export function rejectTransfer(
  db: Database,
  request: TransferWrite,
  transferId: string,
  reasonCode: TransferRejectReason,
): Promise<TransferChange<Transfer>> {
  return mapped(() =>
    hqWrite(db, request, 200, async (tx, correlationId) => {
      await tx.execute(
        sql`SELECT sis.decide_transfer(${transferId}::uuid, false, NULL, NULL, ${reasonCode},
                                       ${correlationId}::uuid)`,
      );
      return transferId;
    }),
  );
}
