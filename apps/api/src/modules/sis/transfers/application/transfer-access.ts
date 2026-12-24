import { TransferSchema, type Transfer } from '@ivu/contracts';
import {
  ConflictException,
  ForbiddenException,
  HttpException,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { sql } from 'drizzle-orm';
import {
  withTransactionContext,
  type ContextTransaction,
  type Database,
  type IdempotentOutcome,
  type TransactionContext,
} from '../../../../platform/index.js';
import { EnrollmentRefusedError } from '../../../compliance/index.js';
import {
  structureProblem,
  type StructureWriteRequest,
} from '../../academic-structure/application/structure-access.js';
import { TRANSFER_ERROR_STATUS, transferErrorOf } from '../domain/transfer-rules.js';

// Shared pieces of the student transfer use cases (Milestone 1 task 30;
// OPS-06; migrations 20261230900000 to 20261230900400): the write request,
// fixed refusal codes (never a database message, PG-8), the transfer read
// through its definer and the replay check of a key (D13).

/** A write of the HQ registrar: the guards' caller and the request's key. */
export type TransferWrite = StructureWriteRequest;

/** The result of a write: the outcome and the transfer after it. */
export interface TransferChange<T> {
  readonly outcome: IdempotentOutcome<T>;
  readonly value: T;
}

function sqlStateOf(error: unknown): { state?: string; constraint?: string } {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current instanceof Error; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) {
      const constraint = (current as { constraint?: unknown }).constraint;
      return { state: code, ...(typeof constraint === 'string' ? { constraint } : {}) };
    }
    current = current.cause;
  }
  return {};
}

/** Turns a transfer refusal into a fixed problem; others pass on. */
export function transferProblem(error: unknown): unknown {
  if (error instanceof HttpException) return error;
  if (error instanceof EnrollmentRefusedError) return new ConflictException({ code: error.code });
  const code = transferErrorOf(error);
  if (code !== undefined) {
    const status = TRANSFER_ERROR_STATUS[code];
    if (status === 403) return new ForbiddenException({ code });
    if (status === 404) return new NotFoundException();
    if (status === 409) return new ConflictException({ code });
    return new UnprocessableEntityException({ code });
  }
  // A concurrent request reaches the one-live-transfer index.
  const { state, constraint } = sqlStateOf(error);
  if (state === '23505' && constraint === 'transfers_one_live') {
    return new ConflictException({ code: 'sis.transfer_exists' });
  }
  return structureProblem(error);
}

/** Runs `work` and maps its refusals (transferProblem). */
export async function mapped<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw transferProblem(error);
  }
}

/** An instant as the contracts write it, or null. */
export function instant(value: unknown): string | null {
  return value === null || value === undefined ? null : new Date(value as string).toISOString();
}

interface TransferRow {
  readonly id: string;
  readonly student_id: string;
  readonly program_enrollment_id: string;
  readonly from_tenant_id: string;
  readonly to_tenant_id: string;
  readonly status: string;
  readonly requested_at: string;
  readonly comment_deadline: string;
  readonly sender_comment_code: string | null;
  readonly accepted_at: string | null;
  readonly effective_at: string | null;
  readonly completed_at: string | null;
  readonly decided_at: string | null;
  readonly decision_reason_code: string | null;
  readonly row_version: number;
}

function transferOf(row: TransferRow): Transfer {
  return TransferSchema.parse({
    id: row.id,
    studentId: row.student_id,
    programEnrollmentId: row.program_enrollment_id,
    fromTenantId: row.from_tenant_id,
    toTenantId: row.to_tenant_id,
    status: row.status,
    requestedAt: instant(row.requested_at),
    commentDeadline: instant(row.comment_deadline),
    senderCommentCode: row.sender_comment_code,
    acceptedAt: instant(row.accepted_at),
    effectiveAt: instant(row.effective_at),
    completedAt: instant(row.completed_at),
    decidedAt: instant(row.decided_at),
    decisionReasonCode: row.decision_reason_code,
    rowVersion: row.row_version,
  });
}

/** A student's transfers, or one transfer, through the definer. */
export async function transfersIn(
  tx: ContextTransaction,
  studentId: string | null,
  transferId: string | null,
): Promise<Transfer[]> {
  const result = await tx.execute<TransferRow>(
    sql`SELECT t.id::text, t.student_id::text, t.program_enrollment_id::text,
               t.from_tenant_id::text, t.to_tenant_id::text, t.status, t.requested_at,
               t.comment_deadline, t.sender_comment_code, t.accepted_at, t.effective_at,
               t.completed_at, t.decided_at, t.decision_reason_code, t.row_version
          FROM sis.student_transfers(${studentId}::uuid, ${transferId}::uuid) t`,
  );
  return result.rows.map(transferOf);
}

/** One transfer through the definer, or 404. */
export async function oneTransferIn(tx: ContextTransaction, transferId: string): Promise<Transfer> {
  const [transfer] = await transfersIn(tx, null, transferId);
  if (transfer === undefined) throw new NotFoundException();
  return transfer;
}

/** Whether the request's key already ran on a tenant (its stored result is replayed). */
export async function isReplay(
  db: Database,
  context: TransactionContext,
  request: TransferWrite,
  tenantId: string,
): Promise<boolean> {
  return withTransactionContext(db, context, async (tx) => {
    const found = await tx.execute<{ replay: boolean }>(
      sql`SELECT EXISTS (SELECT 1 FROM sis.idempotency_keys k
                          WHERE k.tenant_id = ${tenantId}::uuid
                            AND k.principal_id = ${request.caller.personId}::uuid
                            AND k.key = ${request.idempotency.key}) AS replay`,
    );
    return found.rows[0]?.replay === true;
  });
}
