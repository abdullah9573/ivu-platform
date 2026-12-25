import {
  ConflictException,
  ForbiddenException,
  HttpException,
  InternalServerErrorException,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import {
  executeIdempotent,
  withTransactionContext,
  type ContextTransaction,
  type Database,
  type IdempotentOutcome,
} from '../../../../platform/index.js';
import {
  FINANCE_READ_TIMEOUT_MS,
  financeContext,
  financeProblem,
  type FinanceCaller,
  type FinanceWriteRequest,
} from '../../shared/application/finance-access.js';
import { ROYALTY_ERROR_STATUS, royaltyErrorOf } from '../domain/royalty-error.js';

// How royalty rule work reaches the database and how its refusals become
// fixed problems (Milestone 2 task 20; threat model API-2, API-5): refusals
// are fixed codes, never the database message.

/** Turns a royalty or finance refusal into a fixed problem. */
export function royaltyProblem(error: unknown): unknown {
  if (error instanceof HttpException) return error;
  const known = royaltyErrorOf(error);
  if (known === undefined) return financeProblem(error);
  const body = { code: known.code };
  switch (ROYALTY_ERROR_STATUS[known.code]) {
    case 403:
      return new ForbiddenException(body);
    case 404:
      // Never says whether another franchise's rule exists (TEN-01).
      return new NotFoundException();
    case 409:
      return new ConflictException(body);
    case 422:
      return new UnprocessableEntityException(body);
    default:
      return new InternalServerErrorException(body);
  }
}

/** Runs `work` and maps its refusals (royaltyProblem). */
export async function royaltyRefusalsMapped<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw royaltyProblem(error);
  }
}

/** Runs one royalty rule write at most once per key in finance's key table (SRS §19, D13). */
export function royaltyWrite<T>(
  db: Database,
  request: FinanceWriteRequest,
  result: { readonly statusCode: 200 | 201; readonly resourceType: string },
  work: (tx: ContextTransaction) => Promise<{ readonly id: string; readonly value: T }>,
): Promise<IdempotentOutcome<T>> {
  return royaltyRefusalsMapped(() =>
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
export function royaltyRead<T>(
  db: Database,
  caller: FinanceCaller,
  work: (tx: ContextTransaction) => Promise<T>,
): Promise<T> {
  return royaltyRefusalsMapped(() =>
    withTransactionContext(db, financeContext(caller), work, {
      statementTimeoutMs: FINANCE_READ_TIMEOUT_MS,
    }),
  );
}
