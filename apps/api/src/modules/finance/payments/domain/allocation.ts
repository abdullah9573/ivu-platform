import { requireMinorUnits } from '../../ledger/domain/money.js';

// How a received payment is split (Milestone 1 task 31; data model 2.11
// `payment_allocations`; database design D6). All cash first lands in the
// student's credit account; the part up to the invoice's open balance is
// then allocated to the invoice, and anything above it stays in the credit
// account as unallocated cash (an overpayment, or a balance that a credit
// note lowered after the checkout opened). Exact bigint minor units (D5).

/** The split of one payment against one invoice. */
export interface PaymentSplit {
  /** Moved from the credit account to the invoice (0 when nothing is open). */
  readonly allocatedMinor: bigint;
  /** Left in the student's credit account. */
  readonly unallocatedMinor: bigint;
}

/**
 * Splits `amountMinor` (> 0) against `openMinor` (the invoice's open balance,
 * which may be zero or negative after credit notes). Throws LedgerError on a
 * non-bigint amount.
 */
export function splitPayment(amountMinor: bigint, openMinor: bigint): PaymentSplit {
  requireMinorUnits(amountMinor);
  requireMinorUnits(openMinor);
  if (amountMinor <= 0n) throw new RangeError('a payment amount is positive');
  const open = openMinor > 0n ? openMinor : 0n;
  const allocatedMinor = amountMinor < open ? amountMinor : open;
  return { allocatedMinor, unallocatedMinor: amountMinor - allocatedMinor };
}
