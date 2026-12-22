import {
  ConflictException,
  ForbiddenException,
  HttpException,
  NotFoundException,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import {
  HQ_TENANT_ID,
  executeIdempotent,
  getCorrelationId,
  withTransactionContext,
  writeAuditEvent,
  type ContextTransaction,
  type Database,
  type IdempotencyRequest,
  type IdempotentOutcome,
  type Principal,
  type RequestAuthorization,
  type TransactionContext,
} from '../../../../platform/index.js';
import { STRUCTURE_ERROR_STATUS, structureErrorOf } from '../domain/structure-rules.js';

// Shared pieces of the registrar's academic structure routes (Milestone 1
// task 22; threat model API-2, API-5, PG-8; SRS §19). The caller and their
// tenant scope come only from the guards (TEN-01); every write runs at most
// once per Idempotency-Key in sis's own key table (D9: a sis transaction
// never touches core), keyed on the HQ tenant, which owns the structure; a
// refusal becomes a fixed code and never echoes the database message.

/** Thrown when a route runs without what the guards must have set (a wiring bug, 500). */
export class GuardResultMissingError extends Error {
  override readonly name = 'GuardResultMissingError';
}

/** The signed-in HQ staff member and their server-side tenant scope. */
export interface StructureCaller {
  readonly personId: string;
  readonly tenantIds: readonly string[];
}

/** What a structure write needs from the request, all from the server side. */
export interface StructureWriteRequest {
  readonly caller: StructureCaller;
  readonly idempotency: IdempotencyRequest;
}

/** The caller as the sign-in and policy guards established it. */
export function structureCaller(
  principal: Principal | undefined,
  authorization: RequestAuthorization | undefined,
): StructureCaller {
  if (principal?.kind !== 'person') throw new GuardResultMissingError('no person principal');
  const access = authorization?.access;
  if (access === undefined) throw new GuardResultMissingError('no caller context');
  return { personId: principal.personId, tenantIds: access.tenantIds };
}

/** The write request of a structure route. */
export function structureWriteRequest(
  principal: Principal | undefined,
  authorization: RequestAuthorization | undefined,
  idempotency: IdempotencyRequest | undefined,
): StructureWriteRequest {
  if (idempotency === undefined) throw new GuardResultMissingError('no idempotency request');
  return { caller: structureCaller(principal, authorization), idempotency };
}

/** The caller's own scope, never all-tenant scope (no structure route is D3 rule 1). */
export function structureContext(caller: StructureCaller): TransactionContext {
  return { tenantIds: caller.tenantIds, personId: caller.personId, scopeAll: false };
}

const STATEMENT_TIMEOUT = '57014';
const SERIALIZATION = new Set(['40001', '40P01']);

function sqlStateOf(error: unknown): string | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current instanceof Error; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) return code;
    current = current.cause;
  }
  return undefined;
}

/**
 * Turns a structure refusal (domain or trigger) into a fixed problem;
 * anything else is returned unchanged.
 */
export function structureProblem(error: unknown): unknown {
  if (error instanceof HttpException) return error;
  const refusal = structureErrorOf(error);
  if (refusal !== undefined) {
    const status = STRUCTURE_ERROR_STATUS[refusal.code];
    if (status === 403) return new ForbiddenException({ code: refusal.code });
    if (status === 409) return new ConflictException({ code: refusal.code });
    return new UnprocessableEntityException({ code: refusal.code });
  }
  const state = sqlStateOf(error);
  if (state === STATEMENT_TIMEOUT) {
    return new ServiceUnavailableException({ code: 'sis.read_timeout' });
  }
  if (state !== undefined && SERIALIZATION.has(state)) {
    return new ConflictException({ code: 'sis.version_conflict' });
  }
  if (state === '23505') return new ConflictException({ code: 'sis.code_taken' });
  // A foreign key names a parent session that does not exist.
  if (state === '23503') return new UnprocessableEntityException({ code: 'sis.reference_unknown' });
  if (state === '42501') return new ForbiddenException({ code: 'sis.permission_denied' });
  if (state !== undefined && (state === '22023' || state.startsWith('23') || state === 'P0001')) {
    return new UnprocessableEntityException({ code: 'sis.request_refused' });
  }
  return error;
}

/** Runs `work` and maps its refusals (structureProblem). */
export async function structureRefusalsMapped<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw structureProblem(error);
  }
}

/**
 * Runs one structure change at most once per key (SRS §19, D13): the key
 * belongs to the caller on the HQ tenant and lives in sis.idempotency_keys;
 * the work runs in the caller's own scope and returns the id of the row it
 * made or changed. It has no effect outside the transaction.
 */
export function structureWrite<T>(
  db: Database,
  request: StructureWriteRequest,
  result: { readonly statusCode: 200 | 201; readonly resourceType: string },
  work: (tx: ContextTransaction) => Promise<{ readonly id: string; readonly value: T }>,
): Promise<IdempotentOutcome<T>> {
  return structureRefusalsMapped(() =>
    executeIdempotent(
      db,
      structureContext(request.caller),
      { ...request.idempotency, tenantId: HQ_TENANT_ID, principalId: request.caller.personId },
      async (tx) => {
        const { id, value } = await work(tx);
        return { result: { ...result, resourceId: id }, value };
      },
      { keySchema: 'sis' },
    ),
  );
}

/** Statement timeout of every structure read. */
export const STRUCTURE_READ_TIMEOUT_MS = 5_000;

/** Runs a read in the caller's scope with a short statement timeout. */
export function structureRead<T>(
  db: Database,
  caller: StructureCaller,
  work: (tx: ContextTransaction) => Promise<T>,
): Promise<T> {
  return structureRefusalsMapped(() =>
    withTransactionContext(db, structureContext(caller), work, {
      statementTimeoutMs: STRUCTURE_READ_TIMEOUT_MS,
    }),
  );
}

/** The resource id a first run or a replay names. */
export function resourceIdOf(outcome: IdempotentOutcome<unknown>): string {
  const id = outcome.result.resourceId;
  if (id === null) throw new Error('sis.result_invalid');
  return id;
}

/** Thrown when a row named in the path does not exist (404). */
export function notFound(): NotFoundException {
  return new NotFoundException();
}

/**
 * Writes the audit event of a structure change in the same transaction
 * (D12, SEC-07): codes and IDs only, on HQ's stream.
 */
export async function auditStructureWrite(
  tx: ContextTransaction,
  request: StructureWriteRequest,
  event: { readonly action: string; readonly targetType: string; readonly targetId: string },
): Promise<void> {
  const correlationId = getCorrelationId();
  await writeAuditEvent(tx, {
    tenantId: HQ_TENANT_ID,
    occurredAt: new Date(),
    category: 'academic',
    action: event.action,
    outcome: 'success',
    severity: 'info',
    actor: { type: 'person', id: request.caller.personId },
    target: { type: event.targetType, id: event.targetId, tenantId: HQ_TENANT_ID },
    // The audit column takes the route template only, without the method.
    route: request.idempotency.route.replace(/^[A-Z]+ /, ''),
    ...(correlationId === undefined ? {} : { correlationId }),
  });
}

/** Epoch milliseconds (as the queries read times) to ISO 8601. */
export function iso(milliseconds: number): string {
  return new Date(milliseconds).toISOString();
}
