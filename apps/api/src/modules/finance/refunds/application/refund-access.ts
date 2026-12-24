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
  executeIdempotent,
  withTransactionContext,
  type ContextTransaction,
  type Database,
  type IdempotentOutcome,
} from '../../../../platform/index.js';
import { paymentErrorOf } from '../../payments/domain/payment-error.js';
import {
  FINANCE_READ_TIMEOUT_MS,
  financeContext,
  financeProblem,
  type FinanceCaller,
  type FinanceWriteRequest,
} from '../../shared/application/finance-access.js';
import { REFUND_ERROR_STATUS, RefundError, refundErrorOf } from '../domain/refund-error.js';

// How refund work reaches the database and how its refusals become fixed
// problems (Milestone 1 task 54; threat model API-2, API-5): refusals are
// fixed codes, never the database message.

/** Turns a refund or finance refusal into a fixed problem. */
export function refundProblem(error: unknown): unknown {
  if (error instanceof HttpException) return error;
  const payment = paymentErrorOf(error);
  const known =
    refundErrorOf(error) ??
    (payment !== undefined &&
    (payment.code === 'finance.payments_not_configured' ||
      payment.code === 'finance.payment_provider_unavailable')
      ? new RefundError(payment.code)
      : undefined);
  if (known === undefined) return financeProblem(error);
  const body = { code: known.code };
  switch (REFUND_ERROR_STATUS[known.code]) {
    case 403:
      return new ForbiddenException(body);
    case 404:
      // Never says whether another book's payment or refund exists (TEN-01).
      return new NotFoundException();
    case 409:
      return new ConflictException(body);
    case 422:
      return new UnprocessableEntityException(body);
    case 503:
      return new ServiceUnavailableException(body);
    default:
      return new InternalServerErrorException(body);
  }
}

/** Runs `work` and maps its refusals (refundProblem). */
export async function refundRefusalsMapped<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw refundProblem(error);
  }
}

/** Runs one refund write at most once per key in finance's key table (SRS §19, D13). */
export function refundWrite<T>(
  db: Database,
  request: FinanceWriteRequest,
  result: { readonly statusCode: 200 | 201; readonly resourceType: string },
  work: (tx: ContextTransaction) => Promise<{ readonly id: string; readonly value: T }>,
): Promise<IdempotentOutcome<T>> {
  return refundRefusalsMapped(() =>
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

/** Runs a read in the caller's scope with the finance read timeout. */
export function refundRead<T>(
  db: Database,
  caller: FinanceCaller,
  work: (tx: ContextTransaction) => Promise<T>,
): Promise<T> {
  return refundRefusalsMapped(() =>
    withTransactionContext(db, financeContext(caller), work, {
      statementTimeoutMs: FINANCE_READ_TIMEOUT_MS,
    }),
  );
}
