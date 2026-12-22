import {
  ConflictException,
  ForbiddenException,
  HttpException,
  InternalServerErrorException,
  NotFoundException,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import {
  KeyStoreError,
  executeIdempotent,
  getCorrelationId,
  writeAuditEvent,
  withTransactionContext,
  type ContextTransaction,
  type Database,
  type IdempotencyRequest,
  type IdempotentOutcome,
  type Principal,
  type RequestAuthorization,
  type TransactionContext,
} from '../../../../platform/index.js';
import { BILLING_ERROR_STATUS, billingErrorOf } from '../../billing/domain/billing-error.js';
import { ledgerErrorOf } from '../../ledger/domain/ledger-error.js';

// Shared pieces of the finance write and read routes (Milestone 1 task 18;
// threat model API-2, API-5, PG-8; SRS §19). The caller and their tenant
// scope come only from the guards (the verified principal and the
// server-loaded context, TEN-01); every state change runs at most once per
// Idempotency-Key, in finance's own key table (D9: a finance transaction
// never touches core); a refusal becomes a fixed code and never echoes the
// database message.

/** Thrown when a route runs without what the guards must have set (a wiring bug, 500). */
export class GuardResultMissingError extends Error {
  override readonly name = 'GuardResultMissingError';
}

/** The signed-in staff member and their server-side tenant scope. */
export interface FinanceCaller {
  readonly personId: string;
  readonly tenantIds: readonly string[];
}

/** The caller as the sign-in and policy guards established it. */
export function financeCaller(
  principal: Principal | undefined,
  authorization: RequestAuthorization | undefined,
): FinanceCaller {
  if (principal?.kind !== 'person') throw new GuardResultMissingError('no person principal');
  const access = authorization?.access;
  if (access === undefined) throw new GuardResultMissingError('no caller context');
  return { personId: principal.personId, tenantIds: access.tenantIds };
}

/** The caller's own scope, never all-tenant scope (no finance route is D3 rule 1). */
export function financeContext(caller: FinanceCaller): TransactionContext {
  return { tenantIds: caller.tenantIds, personId: caller.personId, scopeAll: false };
}

/** What a finance write needs from the request, all from the server side. */
export interface FinanceWriteRequest {
  readonly caller: FinanceCaller;
  /** The book in the path, already checked by the policy guard. */
  readonly tenantId: string;
  readonly idempotency: IdempotencyRequest;
}

/** The write request of a finance route, from what the guards and the interceptor set. */
export function financeWriteRequest(
  principal: Principal | undefined,
  authorization: RequestAuthorization | undefined,
  tenantId: string,
  idempotency: IdempotencyRequest | undefined,
): FinanceWriteRequest {
  if (idempotency === undefined) throw new GuardResultMissingError('no idempotency request');
  return { caller: financeCaller(principal, authorization), tenantId, idempotency };
}

const STATEMENT_TIMEOUT = '57014';
const SERIALIZATION = new Set(['40001', '40P01']);
const UNIQUE_VIOLATION = '23505';

function sqlStateOf(error: unknown): string | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current instanceof Error; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) return code;
    current = current.cause;
  }
  return undefined;
}

function exception(status: number, code: string): HttpException {
  switch (status) {
    case 403:
      return new ForbiddenException({ code });
    case 404:
      return new NotFoundException();
    case 409:
      return new ConflictException({ code });
    case 422:
      return new UnprocessableEntityException({ code });
    default:
      // A posting that does not match its document is a bug, never the
      // caller's fault; the code is still fixed.
      return new InternalServerErrorException({ code });
  }
}

/**
 * Turns a finance refusal (domain, guard trigger or ledger) into a fixed
 * problem; anything else is returned unchanged.
 */
export function financeProblem(error: unknown): unknown {
  if (error instanceof HttpException) return error;
  if (error instanceof KeyStoreError) {
    // Production before the KMS store (Milestone 1 task 14): fail closed.
    if (error.message.startsWith('keystore.not_configured')) {
      return new ServiceUnavailableException({ code: 'finance.key_store_unavailable' });
    }
    return new UnprocessableEntityException({ code: 'finance.bill_to_invalid' });
  }
  const billing = billingErrorOf(error);
  if (billing !== undefined) return exception(BILLING_ERROR_STATUS[billing.code], billing.code);
  const ledger = ledgerErrorOf(error);
  if (ledger !== undefined) {
    const status =
      ledger.code === 'finance.period_not_open' || ledger.code === 'finance.date_in_closed_time'
        ? 409
        : 422;
    return exception(status, ledger.code);
  }
  const state = sqlStateOf(error);
  if (state === STATEMENT_TIMEOUT) {
    return new ServiceUnavailableException({ code: 'finance.read_timeout' });
  }
  if (state !== undefined && SERIALIZATION.has(state)) {
    return new ConflictException({ code: 'finance.version_conflict' });
  }
  if (state === UNIQUE_VIOLATION) return new ConflictException({ code: 'finance.code_taken' });
  // numeric_value_out_of_range: an amount beyond bigint is the caller's input.
  if (state === '22003')
    return new UnprocessableEntityException({ code: 'finance.amount_invalid' });
  if (state === '42501') return new ForbiddenException({ code: 'finance.request_refused' });
  if (state !== undefined && (state === '22023' || state.startsWith('23') || state === 'P0001')) {
    return new UnprocessableEntityException({ code: 'finance.request_refused' });
  }
  return error;
}

/** Runs `work` and maps its finance refusals (financeProblem). */
export async function refusalsMapped<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw financeProblem(error);
  }
}

/**
 * Runs one state-changing finance action at most once per key (SRS §19,
 * D13): the key belongs to the caller on the route's book and lives in
 * finance.idempotency_keys; the work runs in the caller's own scope on the
 * app_api writer and returns the id of the resource it made or changed. It
 * has no effect outside the transaction.
 */
export function financeWrite<T>(
  db: Database,
  request: FinanceWriteRequest,
  result: { readonly statusCode: 200 | 201; readonly resourceType: string },
  work: (tx: ContextTransaction) => Promise<{ readonly id: string; readonly value: T }>,
): Promise<IdempotentOutcome<T>> {
  return refusalsMapped(() =>
    executeIdempotent(
      db,
      financeContext(request.caller),
      { ...request.idempotency, tenantId: request.tenantId, principalId: request.caller.personId },
      async (tx) => {
        const { id, value } = await work(tx);
        return { result: { ...result, resourceId: id }, value };
      },
      { keySchema: 'finance' },
    ),
  );
}

/** Statement timeout of every finance read (as the ledger reads, task 17 review S2). */
export const FINANCE_READ_TIMEOUT_MS = 5_000;

/** Runs a read in the caller's scope with a short statement timeout. */
export function financeRead<T>(
  db: Database,
  caller: FinanceCaller,
  work: (tx: ContextTransaction) => Promise<T>,
): Promise<T> {
  return refusalsMapped(() =>
    withTransactionContext(db, financeContext(caller), work, {
      statementTimeoutMs: FINANCE_READ_TIMEOUT_MS,
    }),
  );
}

/** The resource id a first run or a replay names. */
export function resourceIdOf(outcome: IdempotentOutcome<unknown>): string {
  const id = outcome.result.resourceId;
  if (id === null) throw new Error('finance.result_invalid');
  return id;
}

/** Epoch milliseconds (as the queries read times) to ISO 8601. */
export function iso(milliseconds: number): string {
  return new Date(milliseconds).toISOString();
}

/** Like iso(), for a nullable time. */
export function isoOrNull(milliseconds: number | null): string | null {
  return milliseconds === null ? null : iso(milliseconds);
}

/** Thrown when a document is not in the book (404, TEN-01). */
export function notFound(): NotFoundException {
  return new NotFoundException();
}

/**
 * Writes the audit event of a finance document write in the same
 * transaction (D12, SEC-07): codes and IDs only, never an amount, a name or
 * the bill-to details. The student, when there is one, is named only by id.
 */
export async function auditFinanceWrite(
  tx: ContextTransaction,
  request: FinanceWriteRequest,
  event: {
    readonly action: string;
    readonly targetType: string;
    readonly targetId: string;
    readonly reasonCode?: string;
    readonly subjectPersonId?: string;
  },
): Promise<void> {
  const correlationId = getCorrelationId();
  await writeAuditEvent(tx, {
    tenantId: request.tenantId,
    occurredAt: new Date(),
    category: 'finance',
    action: event.action,
    outcome: 'success',
    severity: 'info',
    actor: { type: 'person', id: request.caller.personId },
    target: { type: event.targetType, id: event.targetId, tenantId: request.tenantId },
    // The audit column takes the route template only, without the method.
    route: request.idempotency.route.replace(/^[A-Z]+ /, ''),
    ...(event.reasonCode === undefined ? {} : { reasonCode: event.reasonCode }),
    ...(event.subjectPersonId === undefined ? {} : { subjectPersonId: event.subjectPersonId }),
    ...(correlationId === undefined ? {} : { correlationId }),
  });
}
