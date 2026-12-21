import { LedgerError } from './ledger-error.js';

// Money (database design D5; Milestone 1 rule "Money"): an integer number
// of minor units (cents, paisa, fils) as a bigint, plus an ISO 4217
// currency code. Never a JavaScript number: a number cannot hold every
// bigint exactly and invites fractions, so a number is refused even when it
// happens to be whole. Over the wire an amount is a string of digits
// (contracts), parsed here.

/** An amount of money: exact minor units and the currency they count. */
export interface Money {
  readonly amountMinor: bigint;
  readonly currency: string;
}

/** An ISO 4217 alphabetic code, for example `PKR`. */
export const CURRENCY_CODE = /^[A-Z]{3}$/;

/**
 * Minor units as text: an optional minus and at most 18 digits, no leading
 * zeros, no fraction, no exponent, no spaces (the database bound on a line
 * is below 10^18).
 */
export const MINOR_UNITS_TEXT = /^(?:0|-?[1-9][0-9]{0,17})$/;

/** The largest absolute amount of one journal line (matches the database check). */
export const MAX_LINE_AMOUNT = 999_999_999_999_999_999n;

/**
 * Refuses anything but a bigint (D5): a number, even a whole one, a string
 * or a fraction throws LedgerError('finance.amount_not_integer').
 */
export function requireMinorUnits(value: unknown): bigint {
  if (typeof value !== 'bigint') throw new LedgerError('finance.amount_not_integer');
  return value;
}

/** Parses minor units sent as a string of digits; throws LedgerError('finance.amount_invalid'). */
export function parseMinorUnits(text: unknown): bigint {
  if (typeof text !== 'string' || !MINOR_UNITS_TEXT.test(text)) {
    throw new LedgerError('finance.amount_invalid');
  }
  return BigInt(text);
}

/** Minor units as the contract's string of digits. */
export function formatMinorUnits(amount: bigint): string {
  return requireMinorUnits(amount).toString();
}

/** Checks an ISO 4217 code; throws LedgerError('finance.currency_invalid'). */
export function requireCurrency(value: unknown): string {
  if (typeof value !== 'string' || !CURRENCY_CODE.test(value)) {
    throw new LedgerError('finance.currency_invalid');
  }
  return value;
}
