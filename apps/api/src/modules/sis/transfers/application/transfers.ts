import {
  StudentTransferListSchema,
  TenantTransferListSchema,
  TransferSchema,
  type RequestTransferRequest,
  type StudentTransferList,
  type TenantTransfer,
  type TenantTransferList,
  type Transfer,
  type TransferCommentCode,
  type TransferDeclineReason,
  type TransferRejectReason,
} from '@ivu/contracts';
import {
  ConflictException,
  ForbiddenException,
  HttpException,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { sql } from 'drizzle-orm';
import {
  HQ_TENANT_ID,
  executeIdempotent,
  getCorrelationId,
  withTransactionContext,
  type ContextTransaction,
  type Database,
  type IdempotentOutcome,
  type TransactionContext,
} from '../../../../platform/index.js';
import {
  DELIVERY_MODES,
  EnrollmentRefusedError,
  checkEnrollmentGate,
  type DeliveryMode,
} from '../../../compliance/index.js';
import {
  STRUCTURE_READ_TIMEOUT_MS,
  structureContext,
  structureProblem,
  type StructureWriteRequest,
} from '../../academic-structure/application/structure-access.js';
import { linkStudentPersons } from '../../students/application/enrollment.js';
import { enrollmentGateRequest } from '../../students/domain/student-rules.js';
import { TRANSFER_ERROR_STATUS, transferErrorOf } from '../domain/transfer-rules.js';

// Student transfers between franchises (Milestone 1 task 30; SRS OPS-06,
// FMS-08, REG-06; owner decision 2026-12-19; Q-20; Decisions 18;
// migrations 20261230900000 to 20261230900300; decision log 2026-12-24,
// task 30). The HQ registrar requests; the receiving franchise's admin
// accepts or declines; the sending franchise's admin may comment once
// within the time limit and can never refuse; a second registrar approves
// with a fresh step-up, which completes the transfer: the links move (the
// student keeps access throughout, the old franchise loses it) and the
// student is told. No academic row changes and no money moves.
//
// This layer adds the enrollment gate (task 16, activity `enrol`, the
// receiving franchise; milestone rule "Enrollment only through the gate"),
// run at the request and again at the approval, each only for a new key;
// one Idempotency-Key per step in sis's own key table, on the HQ tenant for
// HQ's steps and on the path's franchise tenant for the franchise's steps
// (D9, D13); and fixed refusal codes, never a database message (PG-8).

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

async function mapped<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw transferProblem(error);
  }
}

function instant(value: unknown): string | null {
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

async function transfersIn(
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

async function oneTransferIn(tx: ContextTransaction, transferId: string): Promise<Transfer> {
  const [transfer] = await transfersIn(tx, null, transferId);
  if (transfer === undefined) throw new NotFoundException();
  return transfer;
}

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

/** Whether the request's key already ran on a tenant (its stored result is replayed). */
async function isReplay(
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

function isDeliveryMode(value: string): value is DeliveryMode {
  return (DELIVERY_MODES as readonly string[]).includes(value);
}

/**
 * The enrollment gate for the receiving franchise (task 16, activity
 * `enrol`): the program version and the authorization's country and mode
 * of the student's program enrollment. A refusal is audited by the gate
 * (HEF-01 "deny and log") and answers 409 with its code; on success the
 * authorization that allows it is returned.
 */
async function receivingGate(
  db: Database,
  request: TransferWrite,
  programEnrollmentId: string,
  toTenantId: string,
): Promise<string> {
  const context = structureContext(request.caller);
  const facts = await withTransactionContext(db, context, async (tx) => {
    const result = await tx.execute<{
      program_version_id: string;
      country_code: string;
      delivery_mode: string;
    }>(
      sql`SELECT f.program_version_id::text, f.country_code, f.delivery_mode
            FROM sis.transfer_gate_facts(${programEnrollmentId}::uuid) f`,
    );
    return result.rows[0];
  });
  if (facts === undefined) throw new NotFoundException();
  if (!isDeliveryMode(facts.delivery_mode)) {
    throw new ConflictException({ code: 'sis.gate_required' });
  }
  const decision = await checkEnrollmentGate(
    db,
    { context, actor: { type: 'person', id: request.caller.personId } },
    enrollmentGateRequest({
      tenantId: toTenantId,
      programVersionId: facts.program_version_id,
      countryCode: facts.country_code,
      deliveryMode: facts.delivery_mode,
    }),
  );
  if (!decision.allowed) throw new ConflictException({ code: decision.reasonCode });
  return decision.programAuthorizationId;
}

/** Runs one HQ step at most once per key, then answers the transfer as it is now. */
async function hqWrite(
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

/**
 * The registrar requests a transfer of an active program enrollment to
 * another franchise: the gate for the receiving franchise first (a new key
 * only), then the definer, which also refuses the registrar's own record.
 */
export function requestTransfer(
  db: Database,
  request: TransferWrite,
  body: RequestTransferRequest,
): Promise<TransferChange<Transfer>> {
  return mapped(async () => {
    if (!(await isReplay(db, structureContext(request.caller), request, HQ_TENANT_ID))) {
      await receivingGate(db, request, body.programEnrollmentId, body.toTenantId);
    }
    return hqWrite(db, request, 201, async (tx, correlationId) => {
      const result = await tx.execute<{ id: string }>(
        sql`SELECT sis.request_transfer(${body.programEnrollmentId}::uuid,
                                        ${body.toTenantId}::uuid,
                                        ${correlationId}::uuid)::text AS id`,
      );
      const id = result.rows[0]?.id;
      if (id === undefined) throw new NotFoundException();
      return id;
    });
  });
}

/**
 * A second registrar approves an accepted transfer (fresh step-up at the
 * route): the gate again for the receiving franchise (a new key only), then
 * the definer completes it and moves the links; the student's person links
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

// ---------------------------------------------------------------------------
// The franchise's side
// ---------------------------------------------------------------------------

/** The franchise admin's transaction: the path's tenant only (TEN-01). */
function tenantContext(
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

async function tenantTransfersIn(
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

/** Runs one franchise step at most once per key on the path's tenant. */
function tenantWrite(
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
