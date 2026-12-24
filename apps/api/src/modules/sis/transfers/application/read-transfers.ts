import {
  StudentTransferListSchema,
  type StudentTransferList,
  type TenantTransferList,
} from '@ivu/contracts';
import {
  withTransactionContext,
  type Database,
  type TransactionContext,
} from '../../../../platform/index.js';
import {
  STRUCTURE_READ_TIMEOUT_MS,
  structureContext,
} from '../../academic-structure/application/structure-access.js';
import { mapped, transfersIn, type TransferWrite } from './transfer-access.js';
import { tenantContext, tenantTransfersIn } from './transfer-writes.js';

// Reading student transfers (Milestone 1 task 30): the HQ registrar's and
// the student's read (both franchises named, never staff ids) and the
// franchise admin's list (never the other franchise, task 25).

/** A student's transfers for the HQ registrar (the definer checks the code again). */
export function readStudentTransfers(
  db: Database,
  request: Pick<TransferWrite, 'caller'>,
  studentId: string,
): Promise<StudentTransferList> {
  return mapped(() =>
    withTransactionContext(
      db,
      structureContext(request.caller),
      async (tx) =>
        StudentTransferListSchema.parse({ items: await transfersIn(tx, studentId, null) }),
      { statementTimeoutMs: STRUCTURE_READ_TIMEOUT_MS },
    ),
  );
}

/** The signed-in student's own transfers, in self scope (D4). */
export function readOwnTransfers(db: Database, personId: string): Promise<StudentTransferList> {
  const context: TransactionContext = { tenantIds: [], personId, scopeAll: false };
  return mapped(() =>
    withTransactionContext(
      db,
      context,
      async (tx) =>
        StudentTransferListSchema.parse({ items: await transfersIn(tx, personId, null) }),
      { statementTimeoutMs: STRUCTURE_READ_TIMEOUT_MS },
    ),
  );
}

/** A franchise's incoming and outgoing transfers, never naming the other franchise. */
export function readTenantTransfers(
  db: Database,
  request: Pick<TransferWrite, 'caller'>,
  tenantId: string,
): Promise<TenantTransferList> {
  return mapped(() =>
    withTransactionContext(
      db,
      tenantContext(request, tenantId),
      (tx) => tenantTransfersIn(tx, tenantId, null),
      { statementTimeoutMs: STRUCTURE_READ_TIMEOUT_MS },
    ),
  );
}
