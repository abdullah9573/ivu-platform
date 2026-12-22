// Refusals of the checkout and webhook paths (Milestone 1 task 31). Each code
// is fixed and never carries a value: the HTTP layer maps it to a status,
// and a database refusal becomes the code its message starts with
// (`finance.<code>: ...`), never the database message itself (threat model
// PG-8, API-5).

/** Every reason a payment step is refused, with its HTTP status. */
export const PAYMENT_ERROR_STATUS = {
  'finance.payments_not_configured': 503,
  'finance.payment_provider_unavailable': 503,
  'finance.invoice_not_found': 404,
  'finance.checkout_not_found': 404,
  'finance.invoice_settled': 409,
  'finance.amount_out_of_range': 409,
  'finance.too_many_checkouts': 409,
  'finance.disclosure_unknown': 409,
  'finance.disclosure_mismatch': 409,
  'finance.webhook_only': 403,
  'finance.payment_posting_mismatch': 500,
  'finance.checkout_state_changed': 409,
  'finance.checkout_closed': 409,
  'finance.person_required': 403,
  'finance.request_invalid': 422,
  'finance.webhook_provider_unknown': 404,
  'finance.webhook_refused': 400,
  'finance.webhook_rate_limited': 429,
  'finance.provider_account_exists': 409,
  'finance.provider_account_hq_only': 403,
  'finance.time_zone_invalid': 422,
  'finance.payment_outside_development': 500,
} as const;

/** A payment refusal code. */
export type PaymentErrorCode = keyof typeof PAYMENT_ERROR_STATUS;

/** A refused payment step; `code` is fixed and safe to return to the caller. */
export class PaymentError extends Error {
  override readonly name = 'PaymentError';

  constructor(readonly code: PaymentErrorCode) {
    super(code);
  }
}

/** True for a known payment refusal code. */
export function isPaymentErrorCode(value: string): value is PaymentErrorCode {
  return Object.hasOwn(PAYMENT_ERROR_STATUS, value);
}

/**
 * The payment refusal behind an error, if any: a PaymentError, or the fixed
 * code that starts the message of a finance payment function. Walks the
 * `cause` chain (Drizzle wraps pg errors).
 */
export function paymentErrorOf(error: unknown): PaymentError | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current instanceof Error; depth += 1) {
    if (current instanceof PaymentError) return current;
    const code = /^(finance\.[a-z_]+):/.exec(current.message)?.[1];
    if (code !== undefined && isPaymentErrorCode(code)) return new PaymentError(code);
    current = current.cause;
  }
  return undefined;
}
