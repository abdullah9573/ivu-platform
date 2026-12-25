// Receivables ageing by installment due dates (Milestone 2 task 8; decision
// log 2026-12-27, Milestone 1 task 66 open question 3; CMS-FIN-06). Issued
// credit notes reduce what was billed from the latest installments back (a
// withdrawal's unpaid-rest note cancels what was not yet due, task 6);
// payments then settle the earliest installments first; each part still
// open is aged by its own due date. An invoice without a plan is one
// installment of its total, due on its due date. Amounts are bigints of
// minor units (D5).

/** The ageing buckets, in report column order. */
export const AGEING_BUCKETS = [
  'current',
  'days_1_30',
  'days_31_60',
  'days_61_90',
  'days_over_90',
] as const;

/** One installment of an issued invoice. */
export interface AgeingInstallment {
  /** A civil date, `YYYY-MM-DD`. */
  readonly dueOn: string;
  readonly amountMinor: bigint;
}

const DAY_MS = 86_400_000;

/** Whole days from `from` to `to` (civil dates; negative before). */
export function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS);
}

/** The bucket index of an amount `daysPastDue` days past its due date. */
export function ageingBucket(daysPastDue: number): number {
  if (daysPastDue <= 0) return 0;
  if (daysPastDue <= 30) return 1;
  if (daysPastDue <= 60) return 2;
  if (daysPastDue <= 90) return 3;
  return 4;
}

/** What was credited and paid on one invoice by the report day. */
export interface InvoiceSettlement {
  /** Issued credit notes (lines and taxes). */
  readonly creditedMinor: bigint;
  /** Money allocated from payments. */
  readonly paidMinor: bigint;
}

/** Takes `amount` off `parts` in the order of `indexes`; answers what is left over. */
function takeOff(parts: bigint[], indexes: readonly number[], amount: bigint): bigint {
  let left = amount;
  for (const index of indexes) {
    if (left <= 0n) break;
    const part = parts[index]! < left ? parts[index]! : left;
    parts[index]! -= part;
    left -= part;
  }
  return left;
}

/**
 * The open amount of one invoice by bucket on `asOf`: credit notes come off
 * the latest installments, payments off the earliest, and what stays open
 * is aged by each installment's due date. The installments hold the whole
 * invoice total (the SQL gives an invoice without a plan one installment of
 * its total), so the buckets add up to total − credited − paid and no minor
 * unit is lost.
 */
export function ageInvoice(
  installments: readonly AgeingInstallment[],
  settlement: InvoiceSettlement,
  asOf: string,
): bigint[] {
  const buckets = AGEING_BUCKETS.map(() => 0n);
  const plan = [...installments].sort((a, b) => a.dueOn.localeCompare(b.dueOn));
  const parts = plan.map((installment) => installment.amountMinor);
  const earliestFirst = parts.map((_, index) => index);
  const credit = takeOff(parts, [...earliestFirst].reverse(), settlement.creditedMinor);
  // A credit beyond the plan reduces what the payments must settle.
  takeOff(parts, earliestFirst, settlement.paidMinor + credit);
  parts.forEach((part, index) => {
    buckets[ageingBucket(daysBetween(plan[index]!.dueOn, asOf))]! += part;
  });
  return buckets;
}

/** Thrown for a time zone the runtime does not know (a fixed refusal upstream). */
export class UnknownTimeZoneError extends Error {
  override readonly name = 'UnknownTimeZoneError';
}

/**
 * The civil date at `now` in an IANA time zone (`YYYY-MM-DD`), for the
 * "period has ended" check in the book's own zone (D7). Built from the
 * formatter's parts, so it never depends on a locale's layout.
 */
export function civilDateIn(now: Date, timezone: string): string {
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(now);
  } catch {
    throw new UnknownTimeZoneError('time zone unknown to the runtime');
  }
  const part = (type: 'year' | 'month' | 'day') =>
    parts.find((item) => item.type === type)?.value ?? '';
  return `${part('year')}-${part('month')}-${part('day')}`;
}
