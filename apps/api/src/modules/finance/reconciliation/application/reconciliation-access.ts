import {
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  InternalServerErrorException,
  NotFoundException,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { sql } from 'drizzle-orm';
import {
  executeIdempotent,
  getCorrelationId,
  withTransactionContext,
  writeAuditEvent,
  type ContextTransaction,
  type Database,
  type IdempotentOutcome,
} from '../../../../platform/index.js';
import { openLedgerAccount } from '../../ledger/application/ledger-writes.js';
import { civilDate } from '../../payments/application/webhooks.js';
import {
  FINANCE_READ_TIMEOUT_MS,
  financeContext,
  financeProblem,
  type FinanceCaller,
  type FinanceWriteRequest,
} from '../../shared/application/finance-access.js';
import {
  RECONCILIATION_ERROR_STATUS,
  ReconciliationError,
  reconciliationErrorOf,
} from '../domain/reconciliation-error.js';

// Shared pieces of the reconciliation routes (Milestone 1 task 32; threat
// model API-5, PG-8; SEC-07): a refusal becomes a fixed code; anything else
// goes through the finance mapping, which never echoes a database message.
// Audit events carry codes and ids only, never an amount, a provider
// reference or a person's name.

/** Turns a reconciliation or finance refusal into a fixed problem. */
export function reconciliationProblem(error: unknown): unknown {
  if (error instanceof HttpException) return error;
  const known = reconciliationErrorOf(error);
  if (known === undefined) return financeProblem(error);
  const body = { code: known.code };
  switch (RECONCILIATION_ERROR_STATUS[known.code]) {
    case 403:
      return new ForbiddenException(body);
    case 404:
      // Never says whether another book's statement or run exists (TEN-01).
      return new NotFoundException();
    case 409:
      return new ConflictException(body);
    case 413:
      return new HttpException(body, HttpStatus.PAYLOAD_TOO_LARGE);
    case 422:
      return new UnprocessableEntityException(body);
    case 503:
      return new ServiceUnavailableException(body);
    default:
      return new InternalServerErrorException(body);
  }
}

/** Runs `work` and maps its refusals (reconciliationProblem). */
export async function reconciliationRefusalsMapped<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw reconciliationProblem(error);
  }
}

/**
 * Runs one reconciliation write at most once per key (SRS §19, D13), like
 * financeWrite(), but maps the guards' reconciliation codes before the
 * generic finance mapping so the caller sees the fixed reason.
 */
export function reconciliationWrite<T>(
  db: Database,
  request: FinanceWriteRequest,
  result: { readonly statusCode: 200 | 201; readonly resourceType: string },
  work: (tx: ContextTransaction) => Promise<{
    readonly id: string;
    readonly value: T;
    /** Overrides `result.statusCode` (an import of a file seen before answers 200). */
    readonly statusCode?: 200 | 201;
  }>,
): Promise<IdempotentOutcome<T>> {
  return reconciliationRefusalsMapped(() =>
    executeIdempotent(
      db,
      financeContext(request.caller),
      { ...request.idempotency, tenantId: request.tenantId, principalId: request.caller.personId },
      async (tx) => {
        const done = await work(tx);
        return {
          result: {
            ...result,
            statusCode: done.statusCode ?? result.statusCode,
            resourceId: done.id,
          },
          value: done.value,
        };
      },
      { keySchema: 'finance' },
    ),
  );
}

/** Runs a read in the caller's scope with the finance read timeout. */
export function reconciliationRead<T>(
  db: Database,
  caller: FinanceCaller,
  work: (tx: ContextTransaction) => Promise<T>,
): Promise<T> {
  return reconciliationRefusalsMapped(() =>
    withTransactionContext(db, financeContext(caller), work, {
      statementTimeoutMs: FINANCE_READ_TIMEOUT_MS,
    }),
  );
}

/**
 * Takes the reconciliation lock of one provider account (advisory class 26)
 * before anything else is read, so the guards' checks and ours see the same
 * picture (the guards take it again; it is re-entrant).
 */
export async function lockReconciliation(
  tx: ContextTransaction,
  providerAccountId: string,
): Promise<void> {
  await tx.execute(sql`SELECT finance.lock_reconciliation(${providerAccountId}::uuid)`);
}

/**
 * Writes the audit event of a reconciliation write in the same transaction
 * (D12, SEC-07): codes and ids only.
 */
export async function auditReconciliation(
  tx: ContextTransaction,
  request: FinanceWriteRequest,
  event: {
    readonly action: string;
    readonly targetType: string;
    readonly targetId: string;
    readonly reasonCode?: string;
    readonly outcome?: 'success' | 'failure';
    readonly severity?: 'info' | 'high';
  },
): Promise<void> {
  const correlationId = getCorrelationId();
  await writeAuditEvent(tx, {
    tenantId: request.tenantId,
    occurredAt: new Date(),
    category: 'finance',
    action: event.action,
    outcome: event.outcome ?? 'success',
    severity: event.severity ?? 'info',
    actor: { type: 'person', id: request.caller.personId },
    target: { type: event.targetType, id: event.targetId, tenantId: request.tenantId },
    route: request.idempotency.route.replace(/^[A-Z]+ /, ''),
    ...(event.reasonCode === undefined ? {} : { reasonCode: event.reasonCode }),
    ...(correlationId === undefined ? {} : { correlationId }),
  });
}

/** The provider account a statement or run belongs to. */
export interface AccountFacts {
  readonly provider: string;
  readonly accountRef: string;
  readonly currency: string;
  readonly timeZone: string;
}

/** Reads a provider account of the book, or undefined. */
export async function readAccountFacts(
  tx: ContextTransaction,
  tenantId: string,
  providerAccountId: string,
): Promise<AccountFacts | undefined> {
  const result = await tx.execute<{
    provider: string;
    account_ref: string;
    currency: string;
    time_zone: string;
  }>(
    sql`SELECT a.provider, a.account_ref, a.currency, a.time_zone
          FROM finance.provider_accounts a
         WHERE a.tenant_id = ${tenantId}::uuid AND a.id = ${providerAccountId}::uuid`,
  );
  const row = result.rows[0];
  return row === undefined
    ? undefined
    : {
        provider: row.provider,
        accountRef: row.account_ref,
        currency: row.currency,
        timeZone: row.time_zone,
      };
}

/** The ledger accounts reconciliation posts to, per provider (D6). */
export function reconciliationAccountCodes(provider: string): {
  readonly clearing: string;
  readonly fees: string;
  readonly payouts: string;
  readonly suspense: string;
} {
  return {
    clearing: `provider_clearing.${provider}`,
    fees: `provider_fees.${provider}`,
    payouts: `bank.payouts.${provider}`,
    suspense: `reconciliation_suspense.${provider}`,
  };
}

/** The account with `code` in `currency`, opened on first use in this transaction. */
export async function ensureLedgerAccount(
  tx: ContextTransaction,
  tenantId: string,
  currency: string,
  spec: {
    readonly code: string;
    readonly name: string;
    readonly type: 'asset' | 'expense';
  },
): Promise<string> {
  const found = await tx.execute<{ id: string }>(
    sql`SELECT a.id::text AS id FROM finance.ledger_accounts a
         WHERE a.tenant_id = ${tenantId}::uuid AND a.code = ${spec.code}
           AND a.currency = ${currency}`,
  );
  const existing = found.rows[0]?.id;
  if (existing !== undefined) return existing;
  return openLedgerAccount(tx, {
    tenantId,
    currency,
    code: spec.code,
    name: spec.name,
    type: spec.type,
    normalSide: 'debit',
  });
}

/**
 * The accounting date of a reconciliation posting: the day it belongs to
 * (the line's booking day, or the statement's last day) while that day's
 * period is open; otherwise the processing day in the book's zone, never
 * earlier (as payments, task 31; corrections post in the current period, D6).
 */
export async function postingDate(
  tx: ContextTransaction,
  tenantId: string,
  preferred: string,
  timeZone: string,
  now: Date,
): Promise<string> {
  const open = await tx.execute<{ one: number }>(
    sql`SELECT 1 AS one FROM finance.accounting_periods p
         WHERE p.tenant_id = ${tenantId}::uuid AND p.status = 'open'
           AND ${preferred}::date BETWEEN p.period_start AND p.period_end`,
  );
  return open.rows.length > 0 ? preferred : civilDate(now, timeZone);
}

/** Thrown when a statement, run, item or adjustment is not in the book (404). */
export function notInBook(
  code:
    | 'finance.statement_not_found'
    | 'finance.run_not_found'
    | 'finance.item_not_found'
    | 'finance.adjustment_not_found',
): ReconciliationError {
  return new ReconciliationError(code);
}
