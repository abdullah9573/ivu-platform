import { BillingError } from '../../billing/domain/billing-error.js';

// The date of an invoice or credit note (database design D7: a civil date
// in the book's time zone). The finance officer gives it; the server takes
// it only within one day of its own UTC date, which covers every time zone
// (UTC-12 to UTC+14) without reading the tenant's zone from another module
// (D9), and never a backdated or future-dated document. The ledger then
// needs an open period that holds the date.

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DAY_MS = 86_400_000;

/** Days since 1970-01-01 of a valid civil date, or undefined. */
function dayNumber(date: string): number | undefined {
  const match = DATE.exec(date);
  if (match === null) return undefined;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const value = Date.UTC(year, month - 1, day);
  const back = new Date(value);
  if (
    back.getUTCFullYear() !== year ||
    back.getUTCMonth() !== month - 1 ||
    back.getUTCDate() !== day
  ) {
    return undefined;
  }
  return value / DAY_MS;
}

/**
 * Checks a document date against the injected clock: a real date, at most
 * one day before or after the clock's UTC date. Throws BillingError.
 */
export function requireIssueDate(issuedOn: string, now: Date): void {
  const day = dayNumber(issuedOn);
  if (day === undefined) throw new BillingError('finance.date_invalid');
  const today = Math.floor(now.getTime() / DAY_MS);
  if (Math.abs(day - today) > 1) throw new BillingError('finance.issue_date_out_of_range');
}
