import { type Transfer } from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import { HQ_TENANT_ID, withTransactionContext, type Database } from '../../../../platform/index.js';
import { structureContext } from '../../academic-structure/application/structure-access.js';
import { linkStudentPersons } from '../../students/application/enrollment.js';
import {
  isReplay,
  mapped,
  oneTransferIn,
  type TransferChange,
  type TransferWrite,
} from './transfer-access.js';
import { receivingGate } from './transfer-gate.js';
import { hqWrite } from './transfer-writes.js';

// Approving a student transfer (Milestone 1 task 30; OPS-06 "with
// effective dates"; owner decision 2026-12-19): a second registrar, with a
// fresh step-up at the route, effective now or on a later day; the gate
// runs again for the receiving franchise.

/**
 * A second registrar approves an accepted transfer (fresh step-up at the
 * route): the gate again for the receiving franchise (a new key only), then
 * the definer approves it and, when effective now, completes it and moves
 * the links; the student's person links
 * follow in their own core transaction (D9; the worker repairs a failure).
 */
export function approveTransfer(
  db: Database,
  request: TransferWrite,
  transferId: string,
  effectiveAt?: string,
): Promise<TransferChange<Transfer>> {
  return mapped(async () => {
    const context = structureContext(request.caller);
    let authorizationId: string | null = null;
    if (!(await isReplay(db, context, request, HQ_TENANT_ID))) {
      const transfer = await withTransactionContext(db, context, (tx) =>
        oneTransferIn(tx, transferId),
      );
      authorizationId = await receivingGate(
        db,
        request,
        transfer.programEnrollmentId,
        transfer.toTenantId,
      );
    }
    const change = await hqWrite(db, request, 200, async (tx, correlationId) => {
      await tx.execute(
        sql`SELECT sis.decide_transfer(${transferId}::uuid, true, ${authorizationId}::uuid,
                                       ${effectiveAt ?? null}::timestamptz, NULL,
                                       ${correlationId}::uuid)`,
      );
      return transferId;
    });
    // A future-dated approval moves the links on its day (the worker); the
    // person-link repair follows them then.
    if (!change.outcome.replayed && change.value.status === 'completed') {
      await linkStudentPersons(db, context, change.value.studentId);
    }
    return change;
  });
}
