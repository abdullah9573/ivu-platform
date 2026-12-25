// Refusals of the refund and refund-rule routes (Milestone 1 task 54). Each
// code is fixed and never carries a value (an amount, a reference): the
// HTTP layer maps it to a status, and a database refusal becomes the code
// its message starts with (`finance.<code>: ...`), never the database
// message itself (threat model PG-8, API-5).

/** Every reason a refund step is refused, with its HTTP status. */
export const REFUND_ERROR_STATUS = {
  'finance.refund_not_found': 404,
  'finance.refund_rule_not_found': 404,
  'finance.payment_not_found': 404,
  'finance.rules_tenant_not_found': 404,
  // The request.
  'finance.refund_payment_invalid': 409,
  'finance.refund_not_allocated': 409,
  'finance.refund_method_invalid': 422,
  'finance.refund_withdrawal_future': 422,
  'finance.refund_term_unknown': 409,
  'finance.refund_exceeds_rules': 409,
  'finance.refund_exceeds_payment': 409,
  'finance.refund_credit_note_issued': 409,
  'finance.refund_settled_by_reconciliation': 409,
  'finance.refund_already_reconciled': 409,
  // Two people (D16), permissions and statuses.
  'finance.self_approval': 403,
  'finance.refund_permission': 403,
  'finance.refund_decided': 409,
  'finance.refund_not_sendable': 409,
  'finance.status_step_invalid': 409,
  'finance.refund_posting_mismatch': 500,
  // The provider.
  'finance.payments_not_configured': 503,
  'finance.payment_provider_unavailable': 503,
  // Refund rules.
  'finance.refund_rules_permission': 403,
  'finance.refund_rules_hq_only': 422,
  'finance.refund_rule_backdated': 422,
  // Below the pilot default of Decisions 36 (Milestone 2 task 6).
  'finance.refund_rule_below_floor': 422,
  // A withdrawal refund's credit note is requested with it (task 6).
  'finance.credit_note_refund_invalid': 409,
  // A withdrawal's unpaid rest when nothing is refundable (task 6 follow-up).
  'finance.invoice_not_found': 404,
  'finance.withdrawal_refund_due': 409,
  'finance.withdrawal_nothing_unpaid': 409,
  'finance.credit_note_refund_open': 409,
  'finance.withdrawal_rest_note_open': 409,
  'finance.refund_rule_pending': 409,
  'finance.refund_rule_decided': 409,
} as const;

/** A refund refusal code. */
export type RefundErrorCode = keyof typeof REFUND_ERROR_STATUS;

/** A refused refund step; `code` is fixed and safe to return. */
export class RefundError extends Error {
  override readonly name = 'RefundError';

  constructor(readonly code: RefundErrorCode) {
    super(code);
  }
}

/** True for a known refund refusal code. */
export function isRefundErrorCode(value: string): value is RefundErrorCode {
  return Object.hasOwn(REFUND_ERROR_STATUS, value);
}

/**
 * The refund refusal behind an error, if any: a RefundError, or the fixed
 * code that starts the message of a guard trigger. Walks the `cause` chain
 * (Drizzle wraps pg errors).
 */
export function refundErrorOf(error: unknown): RefundError | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current instanceof Error; depth += 1) {
    if (current instanceof RefundError) return current;
    const code = /^(finance\.[a-z_]+):/.exec(current.message)?.[1];
    if (code !== undefined && isRefundErrorCode(code)) return new RefundError(code);
    current = current.cause;
  }
  return undefined;
}
