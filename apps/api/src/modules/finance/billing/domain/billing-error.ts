// Refusals of fees, awards, invoices and credit notes (Milestone 1 task 18).
// Each code is fixed and never carries a value: the HTTP layer maps it to a
// status, and a database refusal becomes the code its message starts with
// (`finance.<code>: ...`), never the database message itself (threat model
// PG-8, API-5).

/** Every reason a billing write is refused, with its HTTP status. */
export const BILLING_ERROR_STATUS = {
  'finance.rounding_invalid': 422,
  'finance.amount_invalid': 422,
  'finance.award_invalid': 422,
  'finance.invoice_rounding_mixed': 422,
  'finance.installment_shares': 422,
  'finance.credit_exceeds_invoice': 422,
  'finance.currency_unknown': 422,
  'finance.currency_mismatch': 422,
  'finance.date_invalid': 422,
  'finance.issue_date_out_of_range': 422,
  'finance.tax_rate_missing': 422,
  'finance.fee_item_unknown': 422,
  'finance.fee_owner_invalid': 422,
  'finance.fee_version_empty': 422,
  'finance.fee_version_not_approved': 409,
  'finance.fee_version_not_in_force': 409,
  'finance.fee_version_sealed': 409,
  'finance.fee_version_transition': 409,
  'finance.award_transition': 409,
  'finance.award_not_applicable': 422,
  // Task 28b: one code whatever the reason (TEN-01: never says which).
  'finance.billed_person_not_student': 422,
  // Milestone 2 task 5: a deposit invoice for a deposit that may not be billed.
  'finance.deposit_not_billable': 422,
  'finance.deposit_invoice_invalid': 422,
  // An HQ-book program invoice whose student has no enrollment of that program.
  'finance.invoice_enrollment_missing': 422,
  'finance.invoice_transition': 409,
  'finance.invoice_issued': 409,
  'finance.invoice_empty': 422,
  'finance.invoice_zero_total': 422,
  'finance.invoice_not_issued': 409,
  'finance.invoice_tax_invalid': 422,
  'finance.installments_invalid': 422,
  'finance.invoice_posting_mismatch': 500,
  'finance.line_price_mismatch': 422,
  'finance.line_discount_mismatch': 422,
  'finance.credit_note_empty': 422,
  'finance.credit_note_transition': 409,
  'finance.credit_note_issued': 409,
  // A withdrawal refund's credit note waits until its refund has succeeded
  // (Milestone 2 task 6).
  'finance.credit_note_waits_for_refund': 409,
  // A payment came in after the unpaid-rest note was requested.
  'finance.credit_note_exceeds_open': 409,
  // Money on the invoice is still refundable, or a refund is in flight.
  'finance.credit_note_refund_open': 409,
  'finance.credit_note_posting_mismatch': 500,
  'finance.number_invalid': 500,
  'finance.credit_tax_invalid': 500,
  'finance.award_used': 409,
  'finance.credit_before_invoice': 422,
  'finance.self_approval': 403,
  'finance.person_required': 403,
  'finance.document_immutable': 409,
  'finance.code_taken': 409,
  'finance.version_conflict': 409,
  // Ledger refusals that reach a billing route through the posting.
  'finance.period_not_open': 409,
  'finance.date_in_closed_time': 409,
} as const;

/** A billing refusal code. */
export type BillingErrorCode = keyof typeof BILLING_ERROR_STATUS;

/** A refused billing write; `code` is fixed and safe to return to the caller. */
export class BillingError extends Error {
  override readonly name = 'BillingError';

  constructor(readonly code: BillingErrorCode) {
    super(code);
  }
}

/** True for a known billing refusal code. */
export function isBillingErrorCode(value: string): value is BillingErrorCode {
  return Object.hasOwn(BILLING_ERROR_STATUS, value);
}

/**
 * The billing refusal behind a database error, if any: the fixed code that
 * starts the message of a finance guard or function. Walks the `cause`
 * chain (Drizzle wraps pg errors). Returns undefined for any other error.
 */
export function billingErrorOf(error: unknown): BillingError | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current instanceof Error; depth += 1) {
    if (current instanceof BillingError) return current;
    const code = /^(finance\.[a-z_]+):/.exec(current.message)?.[1];
    if (code !== undefined && isBillingErrorCode(code)) return new BillingError(code);
    current = current.cause;
  }
  return undefined;
}
