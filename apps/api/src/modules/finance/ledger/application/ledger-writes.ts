import { sql } from 'drizzle-orm';
import { getCorrelationId, type ContextTransaction } from '../../../../platform/index.js';
import {
  checkPosting,
  checkReversal,
  LEDGER_CODE,
  REASON_CODE,
  requireDate,
  type PostJournalEntryInput,
  type PostedEntry,
  type ReverseJournalEntryInput,
} from '../domain/journal-entry.js';
import { LedgerError, ledgerErrorOf } from '../domain/ledger-error.js';
import { requireCurrency } from '../domain/money.js';

// The ledger write paths for other finance code (Milestone 1 task 17;
// database design D3, D6, D13). Each runs inside the caller's business
// transaction, the one that set the tenant context with
// withTransactionContext() (so the posting commits or rolls back with the
// invoice or payment that caused it), and calls one definer function owned
// by fn_finance_ledger: app roles cannot write a ledger table any other way.
// Inputs are checked first (clear refusals, no locks taken for a bad
// request); the database checks every rule again for any caller.
//
// Who may write is decided before these run: the route's permission
// (OpenFGA) or the job's source row. These functions take the book's tenant
// from the caller, which must be in the transaction's tenant scope (the
// database refuses anything else).

/** The request's or job's correlation ID for audit and status history, or null. */
function correlationId(): string | null {
  return getCorrelationId() ?? null;
}

/** Runs a database call and turns a ledger refusal into a LedgerError. */
async function refusalsMapped<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    throw ledgerErrorOf(error) ?? error;
  }
}

interface PostedRow extends Record<string, unknown> {
  entry_id: string;
  replayed: boolean;
}

/**
 * Posts one balanced journal entry (D6) and returns it. The same key with
 * the same request returns the entry it posted before (`replayed`); the
 * same key with another request throws LedgerError('finance.idempotency_mismatch')
 * (FINF-04). Throws LedgerError for every broken money rule.
 */
export async function postJournalEntry(
  tx: ContextTransaction,
  input: PostJournalEntryInput,
): Promise<PostedEntry> {
  checkPosting(input);
  const source = input.source ?? null;
  const result = await refusalsMapped(() =>
    tx.execute<PostedRow>(
      sql`SELECT p.entry_id::text AS entry_id, p.replayed
            FROM finance.post_journal_entry(
                   ${input.tenantId}::uuid, ${input.idempotencyKey}, ${input.effectiveOn}::date,
                   ${input.kind}, ${input.description ?? null}, ${source?.module ?? null},
                   ${source?.type ?? null}, ${source?.id ?? null}::uuid,
                   ${sql.param(input.lines.map((line) => line.accountId))}::uuid[],
                   ${sql.param(input.lines.map((line) => line.currency))}::text[],
                   ${sql.param(input.lines.map((line) => line.amountMinor.toString()))}::bigint[],
                   ${sql.param(input.lines.map((line) => line.memoCode ?? null))}::text[],
                   ${correlationId()}::uuid) p`,
    ),
  );
  const row = result.rows[0]!;
  return { entryId: row.entry_id, replayed: row.replayed };
}

/**
 * Reverses one entry with a new entry of negated lines (corrections are
 * reversals, never edits; D6, D8). Idempotent on the key like a posting.
 */
export async function reverseJournalEntry(
  tx: ContextTransaction,
  input: ReverseJournalEntryInput,
): Promise<PostedEntry> {
  checkReversal(input);
  const result = await refusalsMapped(() =>
    tx.execute<PostedRow>(
      sql`SELECT r.entry_id::text AS entry_id, r.replayed
            FROM finance.reverse_journal_entry(
                   ${input.tenantId}::uuid, ${input.entryId}::uuid, ${input.idempotencyKey},
                   ${input.effectiveOn}::date, ${input.reasonCode}, ${correlationId()}::uuid) r`,
    ),
  );
  const row = result.rows[0]!;
  return { entryId: row.entry_id, replayed: row.replayed };
}

/** A new ledger account. */
export interface OpenLedgerAccountInput {
  readonly tenantId: string;
  /** A chart-of-accounts code such as `student_receivable`. */
  readonly code: string;
  /** A short label for finance staff; never a person's name. */
  readonly name: string;
  readonly type: 'asset' | 'liability' | 'income' | 'expense' | 'equity';
  /** Fixed for the account's life (D6). */
  readonly currency: string;
  readonly normalSide: 'debit' | 'credit';
  readonly holder?: {
    readonly type: 'student' | 'tenant' | 'provider';
    readonly id: string;
  } | null;
  /** True for an account that must never go negative on its normal side (D6). */
  readonly enforceBalance?: boolean;
}

/** Opens a ledger account in one currency and returns its id (D6). */
export async function openLedgerAccount(
  tx: ContextTransaction,
  input: OpenLedgerAccountInput,
): Promise<string> {
  requireCurrency(input.currency);
  if (!LEDGER_CODE.test(input.code)) throw new LedgerError('finance.code_invalid');
  const result = await refusalsMapped(() =>
    tx.execute<{ id: string }>(
      sql`SELECT finance.open_ledger_account(
                   ${input.tenantId}::uuid, ${input.code}, ${input.name}, ${input.type},
                   ${input.currency}, ${input.normalSide}, ${input.holder?.type ?? 'none'},
                   ${input.holder?.id ?? null}::uuid, ${input.enforceBalance ?? false},
                   ${correlationId()}::uuid)::text AS id`,
    ),
  );
  return result.rows[0]!.id;
}

/**
 * Opens the book's next accounting period (both days included) and returns
 * its id (D6): the first period is free, every later one starts the day
 * after the latest one (task 17 review B1).
 */
export async function openAccountingPeriod(
  tx: ContextTransaction,
  input: { readonly tenantId: string; readonly periodStart: string; readonly periodEnd: string },
): Promise<string> {
  requireDate(input.periodStart);
  requireDate(input.periodEnd);
  const result = await refusalsMapped(() =>
    tx.execute<{ id: string }>(
      sql`SELECT finance.open_accounting_period(${input.tenantId}::uuid,
                   ${input.periodStart}::date, ${input.periodEnd}::date,
                   ${correlationId()}::uuid)::text AS id`,
    ),
  );
  return result.rows[0]!.id;
}

/**
 * Moves a period open -> closing -> closed (or closing back to open), with
 * a reason code; closing writes the closing balances (D6). Call it in a
 * transaction of its own: posting into a period and then changing its
 * status in one transaction can deadlock with another posting (40P01,
 * retryable).
 */
export async function setAccountingPeriodStatus(
  tx: ContextTransaction,
  input: {
    readonly tenantId: string;
    readonly periodId: string;
    readonly status: 'open' | 'closing' | 'closed';
    readonly reasonCode: string;
  },
): Promise<void> {
  if (!REASON_CODE.test(input.reasonCode)) throw new LedgerError('finance.reason_invalid');
  await refusalsMapped(() =>
    tx.execute(
      sql`SELECT finance.set_accounting_period_status(${input.tenantId}::uuid,
                   ${input.periodId}::uuid, ${input.status}, ${input.reasonCode},
                   ${correlationId()}::uuid)`,
    ),
  );
}

const SERIES_CODE = /^[a-z][a-z0-9_]{0,31}$/;

/**
 * Hands out the next gap-free number of a document series (D13): number 1
 * of a new series, else the next one. Call it as the last statement before
 * the issuing transaction commits: the row lock serialises issuers in the
 * series, and a rollback gives the number back, so no gap appears.
 */
export async function allocateDocumentNumber(
  tx: ContextTransaction,
  input: { readonly tenantId: string; readonly seriesCode: string; readonly periodYear: number },
): Promise<bigint> {
  if (
    !SERIES_CODE.test(input.seriesCode) ||
    !Number.isInteger(input.periodYear) ||
    input.periodYear < 2000 ||
    input.periodYear > 2199
  ) {
    throw new LedgerError('finance.series_invalid');
  }
  const result = await tx.execute<{ allocated: string }>(
    sql`INSERT INTO finance.document_series (tenant_id, series_code, period_year, next_value)
        VALUES (${input.tenantId}::uuid, ${input.seriesCode}, ${input.periodYear}, 2)
        ON CONFLICT (tenant_id, series_code, period_year)
          DO UPDATE SET next_value = finance.document_series.next_value + 1, updated_at = now()
        RETURNING (next_value - 1)::text AS allocated`,
  );
  return BigInt(result.rows[0]!.allocated);
}
