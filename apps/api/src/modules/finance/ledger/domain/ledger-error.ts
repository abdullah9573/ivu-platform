// Ledger refusals (Milestone 1 task 17; database design D6). Each code is
// fixed and never carries a value: the HTTP layer maps it to a status, and
// a database refusal becomes the code its message starts with
// (`finance.<code>: ...`), never the database message itself (threat model
// PG-8, API-5).

/** Every reason the ledger refuses a write. */
export const LEDGER_ERROR_CODES = [
  'finance.amount_not_integer',
  'finance.amount_invalid',
  'finance.currency_invalid',
  'finance.currency_unknown',
  'finance.currency_mismatch',
  'finance.lines_invalid',
  'finance.entry_invalid',
  'finance.entry_too_short',
  'finance.entry_unbalanced',
  'finance.entry_not_found',
  'finance.entry_sealed',
  'finance.entry_already_reversed',
  'finance.reversal_of_reversal',
  'finance.kind_invalid',
  'finance.key_invalid',
  'finance.idempotency_mismatch',
  'finance.reason_invalid',
  'finance.date_invalid',
  'finance.code_invalid',
  'finance.account_not_found',
  'finance.account_closed',
  'finance.account_exists',
  'finance.balance_insufficient',
  'finance.balance_version_conflict',
  'finance.period_not_open',
  'finance.period_not_next',
  'finance.date_in_closed_time',
  'finance.period_not_found',
  'finance.period_overlap',
  'finance.period_transition',
  'finance.earlier_period_open',
  'finance.series_invalid',
  'finance.tenant_out_of_scope',
  'finance.actor_required',
  'finance.ledger_immutable',
] as const;

/** A ledger refusal code. */
export type LedgerErrorCode = (typeof LEDGER_ERROR_CODES)[number];

const KNOWN = new Set<string>(LEDGER_ERROR_CODES);

/** A refused ledger write; `code` is fixed and safe to return to the caller. */
export class LedgerError extends Error {
  override readonly name = 'LedgerError';

  constructor(readonly code: LedgerErrorCode) {
    super(code);
  }
}

/** True for a known ledger refusal code. */
export function isLedgerErrorCode(value: string): value is LedgerErrorCode {
  return KNOWN.has(value);
}

/**
 * The ledger refusal behind a database error, if any: the fixed code that
 * starts the message of a ledger function or trigger. Walks the `cause`
 * chain (Drizzle wraps pg errors). Returns undefined for any other error,
 * which the caller rethrows unchanged.
 */
export function ledgerErrorOf(error: unknown): LedgerError | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current instanceof Error; depth += 1) {
    const code = /^(finance\.[a-z_]+):/.exec(current.message)?.[1];
    if (code !== undefined && isLedgerErrorCode(code)) return new LedgerError(code);
    current = current.cause;
  }
  return undefined;
}
