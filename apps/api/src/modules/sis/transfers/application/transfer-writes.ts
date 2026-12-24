import {
  TenantTransferListSchema,
  type TenantTransfer,
  type TenantTransferList,
  type Transfer,
} from '@ivu/contracts';
import { NotFoundException } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import {
  HQ_TENANT_ID,
  executeIdempotent,
  getCorrelationId,
  withTransactionContext,
  type ContextTransaction,
  type Database,
  type TransactionContext,
} from '../../../../platform/index.js';
import {
  STRUCTURE_READ_TIMEOUT_MS,
  structureContext,
} from '../../academic-structure/application/structure-access.js';
import {
  instant,
  mapped,
  oneTransferIn,
  type TransferChange,
  type TransferWrite,
} from './transfer-access.js';

// The keyed writes of the student transfer use cases (Milestone 1 task 30;
// D9, D13): one Idempotency-Key per step in sis's own key table, on the HQ
// tenant for HQ's steps and on the path's franchise tenant for the
// franchise's steps (TEN-01), and the franchise's read of its transfers,
// which never names the other franchise (task 25).

/** Runs one HQ step at most once per key, then answers the transfer as it is now. */
export async function hqWrite(
  db: Database,
  request: TransferWrite,
  statusCode: 200 | 201,
  step: (tx: ContextTransaction, correlationId: string | null) => Promise<string>,
): Promise<TransferChange<Transfer>> {
  const context = structureContext(request.caller);
  const outcome = await executeIdempotent(
    db,
    context,
    { ...request.idempotency, tenantId: HQ_TENANT_ID, principalId: request.caller.personId },
    async (tx) => {
      const transferId = await step(tx, getCorrelationId() ?? null);
      const value = await oneTransferIn(tx, transferId);
      return {
        result: { statusCode, resourceType: 'sis.transfer', resourceId: transferId },
        value,
      };
    },
    { keySchema: 'sis' },
  );
  if (!outcome.replayed) return { outcome, value: outcome.value };
  const transferId = outcome.result.resourceId;
  if (transferId === null) throw new NotFoundException();
  const value = await withTransactionContext(db, context, (tx) => oneTransferIn(tx, transferId), {
    statementTimeoutMs: STRUCTURE_READ_TIMEOUT_MS,
  });
  return { outcome, value };
}

/** The franchise admin's transaction: the path's tenant only (TEN-01). */
export function tenantContext(
  request: Pick<TransferWrite, 'caller'>,
  tenantId: string,
): TransactionContext {
  // The guard answered 404 outside the scope already; this keeps the rule.
  if (!request.caller.tenantIds.includes(tenantId)) throw new NotFoundException();
  return { tenantIds: [tenantId], personId: request.caller.personId, scopeAll: false };
}

interface TenantTransferRow {
  readonly transfer_id: string;
  readonly direction: string;
  readonly student_id: string;
  readonly program_enrollment_id: string;
  readonly program_version_id: string;
  readonly status: string;
  readonly requested_at: string;
  readonly comment_deadline: string;
  readonly sender_comment_code: string | null;
  readonly effective_at: string | null;
  readonly row_version: number;
}

/** A franchise's transfers through sis.tenant_transfers(), never naming the other franchise. */
export async function tenantTransfersIn(
  tx: ContextTransaction,
  tenantId: string,
  transferId: string | null,
): Promise<TenantTransferList> {
  const result = await tx.execute<TenantTransferRow>(
    sql`SELECT t.transfer_id::text, t.direction, t.student_id::text,
               t.program_enrollment_id::text, t.program_version_id::text, t.status,
               t.requested_at, t.comment_deadline, t.sender_comment_code, t.effective_at,
               t.row_version
          FROM sis.tenant_transfers(${tenantId}::uuid, ${transferId}::uuid, 200) t`,
  );
  return TenantTransferListSchema.parse({
    items: result.rows.map((row) => ({
      id: row.transfer_id,
      direction: row.direction,
      studentId: row.student_id,
      programEnrollmentId: row.program_enrollment_id,
      programVersionId: row.program_version_id,
      status: row.status,
      requestedAt: instant(row.requested_at),
      commentDeadline: instant(row.comment_deadline),
      senderCommentCode: row.sender_comment_code,
      effectiveAt: instant(row.effective_at),
      rowVersion: row.row_version,
    })),
  });
}

/** Runs one franchise step at most once per key on the path's tenant. */
export function tenantWrite(
  db: Database,
  request: TransferWrite,
  tenantId: string,
  transferId: string,
  step: (tx: ContextTransaction, correlationId: string | null) => Promise<void>,
): Promise<TransferChange<TenantTransfer>> {
  return mapped(async () => {
    const context = tenantContext(request, tenantId);
    const read = async (tx: ContextTransaction): Promise<TenantTransfer> => {
      const [transfer] = (await tenantTransfersIn(tx, tenantId, transferId)).items;
      if (transfer === undefined) throw new NotFoundException();
      return transfer;
    };
    const outcome = await executeIdempotent(
      db,
      context,
      { ...request.idempotency, tenantId, principalId: request.caller.personId },
      async (tx) => {
        await step(tx, getCorrelationId() ?? null);
        return {
          result: { statusCode: 200, resourceType: 'sis.transfer', resourceId: transferId },
          value: await read(tx),
        };
      },
      { keySchema: 'sis' },
    );
    const value = outcome.replayed
      ? await withTransactionContext(db, context, read, {
          statementTimeoutMs: STRUCTURE_READ_TIMEOUT_MS,
        })
      : outcome.value;
    return { outcome, value };
  });
}
