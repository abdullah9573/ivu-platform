// Refusals of the reconciliation routes (Milestone 1 task 32). Each code is
// fixed and never carries a value (a cell, a reference, an amount): the HTTP
// layer maps it to a status, and a database refusal becomes the code its
// message starts with (`finance.<code>: ...`), never the database message
// itself (threat model PG-8, API-5).

/** Every reason a reconciliation step is refused, with its HTTP status. */
export const RECONCILIATION_ERROR_STATUS = {
  // The statement file and its parsing (the parser never echoes a cell).
  'finance.statement_parser_unavailable': 503,
  'finance.statement_file_not_found': 404,
  'finance.statement_file_not_available': 409,
  'finance.statement_too_large': 413,
  'finance.statement_too_many_rows': 422,
  'finance.statement_formula_cell': 422,
  'finance.statement_malformed': 422,
  'finance.statement_duplicate_line': 422,
  'finance.statement_account_mismatch': 422,
  'finance.statement_conflict': 409,
  'finance.statement_account_invalid': 422,
  'finance.statement_line_invalid': 422,
  'finance.statement_sealed': 500,
  'finance.statement_not_found': 404,
  'finance.statement_period_overlap': 409,
  'finance.statement_period_future': 422,
  'finance.statement_not_voidable': 409,
  'finance.statement_voided': 409,
  'finance.statement_void_pending': 409,
  'finance.statement_not_contiguous': 409,
  'finance.opening_cutoff_required': 409,
  'finance.opening_cutoff_set': 409,
  'finance.opening_cutoff_after_payments': 409,
  'finance.opening_cutoff_future': 422,
  'finance.opening_not_found': 404,
  // Runs.
  'finance.run_not_found': 404,
  'finance.run_exists': 409,
  'finance.run_too_large': 422,
  'finance.statement_out_of_order': 409,
  'finance.run_not_proposed': 409,
  'finance.run_not_posted': 409,
  'finance.run_sealed': 500,
  'finance.run_posting_mismatch': 500,
  'finance.run_items_open': 409,
  'finance.clearing_not_zero': 409,
  'finance.payment_already_reconciled': 409,
  'finance.line_already_reconciled': 409,
  'finance.match_inexact': 500,
  // Refund lines (task 54): run the matching again, or never twice.
  'finance.refund_changed_since_run': 409,
  'finance.refund_already_reconciled': 409,
  // Adjustments.
  'finance.adjustment_not_found': 404,
  'finance.adjustment_invalid': 422,
  'finance.adjustment_decided': 409,
  'finance.adjustment_posting_mismatch': 500,
  'finance.item_not_found': 404,
  'finance.item_not_open': 409,
  // Two people (D16) and statuses.
  'finance.self_approval': 403,
  'finance.status_step_invalid': 409,
} as const;

/** A reconciliation refusal code. */
export type ReconciliationErrorCode = keyof typeof RECONCILIATION_ERROR_STATUS;

/** A refused reconciliation step; `code` is fixed and safe to return. */
export class ReconciliationError extends Error {
  override readonly name = 'ReconciliationError';

  constructor(readonly code: ReconciliationErrorCode) {
    super(code);
  }
}

/** True for a known reconciliation refusal code. */
export function isReconciliationErrorCode(value: string): value is ReconciliationErrorCode {
  return Object.hasOwn(RECONCILIATION_ERROR_STATUS, value);
}

/**
 * The reconciliation refusal behind an error, if any: a ReconciliationError,
 * or the fixed code that starts the message of a guard trigger. Walks the
 * `cause` chain (Drizzle wraps pg errors).
 */
export function reconciliationErrorOf(error: unknown): ReconciliationError | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current instanceof Error; depth += 1) {
    if (current instanceof ReconciliationError) return current;
    const code = /^(finance\.[a-z_]+):/.exec(current.message)?.[1];
    if (code !== undefined && isReconciliationErrorCode(code)) {
      return new ReconciliationError(code);
    }
    current = current.cause;
  }
  return undefined;
}
