import { BillingError } from './billing-error.js';

// The money rules of fees, awards, invoices and credit notes (Milestone 1
// task 18; database design D5; CMS-FIN-01, FINF-03, FINF-05). Amounts are
// bigints of minor units, never JavaScript numbers; ratios (tax rates,
// award percentages, installment shares) are integer basis points; the one
// division with rounding is exact. The database repeats each rule at issue
// (finance.divide_rounded() and the issue checks), so a bug here is refused
// there rather than stored.

/** How a ratio is rounded to minor units (tax_rate_versions.rounding_mode). */
export type RoundingMode = 'half_up' | 'half_even';
/** Where tax is rounded (tax_rate_versions.rounding_scope). */
export type RoundingScope = 'line' | 'invoice';

/** 100 % in basis points. */
export const FULL_BP = 10_000n;

/**
 * numerator / denominator rounded to an integer, half up or half to even,
 * for a non-negative numerator and a positive denominator (the same rule as
 * finance.divide_rounded() in the database).
 */
export function divideRounded(numerator: bigint, denominator: bigint, mode: RoundingMode): bigint {
  if (numerator < 0n || denominator <= 0n || (mode !== 'half_up' && mode !== 'half_even')) {
    throw new BillingError('finance.rounding_invalid');
  }
  const quotient = numerator / denominator;
  const twiceRest = 2n * (numerator - quotient * denominator);
  if (
    twiceRest > denominator ||
    (twiceRest === denominator && (mode === 'half_up' || quotient % 2n === 1n))
  ) {
    return quotient + 1n;
  }
  return quotient;
}

/** An award's terms: a fixed amount or a percentage in basis points (one of them). */
export interface AwardTerms {
  readonly amountMinor: bigint | null;
  readonly percentBp: number | null;
}

/**
 * The discount an award gives on a line's gross (CMS-FIN-01): a fixed
 * amount, never more than the gross, or a percentage rounded half up.
 */
export function awardDiscount(grossMinor: bigint, award: AwardTerms): bigint {
  if ((award.amountMinor === null) === (award.percentBp === null)) {
    throw new BillingError('finance.award_invalid');
  }
  if (award.amountMinor !== null) {
    if (award.amountMinor <= 0n) throw new BillingError('finance.award_invalid');
    return award.amountMinor < grossMinor ? award.amountMinor : grossMinor;
  }
  const percent = award.percentBp!;
  if (!Number.isInteger(percent) || percent < 1 || percent > 10_000) {
    throw new BillingError('finance.award_invalid');
  }
  return divideRounded(grossMinor * BigInt(percent), FULL_BP, 'half_up');
}

/** The largest net of one invoice line (the database's bound): totals stay far inside bigint. */
export const MAX_LINE_NET = 999_999_999_999_999n;

/** A line's net: quantity × unit − discount, never below zero or above MAX_LINE_NET. */
export function lineNet(quantity: number, unitAmountMinor: bigint, discountMinor: bigint): bigint {
  if (
    !Number.isInteger(quantity) ||
    quantity < 1 ||
    quantity > 1000 ||
    unitAmountMinor <= 0n ||
    discountMinor < 0n
  ) {
    throw new BillingError('finance.amount_invalid');
  }
  const net = BigInt(quantity) * unitAmountMinor - discountMinor;
  if (net < 0n || net > MAX_LINE_NET) throw new BillingError('finance.amount_invalid');
  return net;
}

/** A tax rate version as an invoice uses it (FINF-03). */
export interface TaxRate {
  readonly taxRateVersionId: string;
  readonly rateBp: number;
  readonly roundingScope: RoundingScope;
  readonly roundingMode: RoundingMode;
}

/** One taxed line: its net (the base) and the rate in force on the issue date. */
export interface TaxableLine {
  readonly lineNo: number;
  readonly baseMinor: bigint;
  readonly rate: TaxRate;
}

/** The tax of one line under one rate version, with the rule used. */
export interface LineTax extends TaxRate {
  readonly lineNo: number;
  readonly baseMinor: bigint;
  readonly taxMinor: bigint;
}

/**
 * The taxes of an invoice (FINF-03). All its rate versions must share one
 * rounding rule, which the invoice records. Per line: each line's base
 * times the rate, rounded. Per invoice: the bases of one rate version
 * summed, times the rate, rounded once; that tax is spread over the lines
 * by their exact shares (floors, then the largest remainders, then line
 * order), so the lines add up to it exactly.
 */
export function invoiceTaxes(lines: readonly TaxableLine[]): readonly LineTax[] {
  const first = lines[0];
  if (first === undefined) return [];
  for (const line of lines) {
    const rateBp = line.rate.rateBp;
    if (!Number.isInteger(rateBp) || rateBp < 0 || rateBp > 10_000 || line.baseMinor < 0n) {
      throw new BillingError('finance.amount_invalid');
    }
    if (
      line.rate.roundingScope !== first.rate.roundingScope ||
      line.rate.roundingMode !== first.rate.roundingMode
    ) {
      throw new BillingError('finance.invoice_rounding_mixed');
    }
  }
  const mode = first.rate.roundingMode;
  if (first.rate.roundingScope === 'line') {
    return lines.map((line) => ({
      ...line.rate,
      lineNo: line.lineNo,
      baseMinor: line.baseMinor,
      taxMinor: divideRounded(line.baseMinor * BigInt(line.rate.rateBp), FULL_BP, mode),
    }));
  }
  const taxes = new Map<number, bigint>();
  const byVersion = new Map<string, TaxableLine[]>();
  for (const line of lines) {
    const group = byVersion.get(line.rate.taxRateVersionId) ?? [];
    group.push(line);
    byVersion.set(line.rate.taxRateVersionId, group);
  }
  for (const group of byVersion.values()) {
    const rateBp = BigInt(group[0]!.rate.rateBp);
    const baseSum = group.reduce((sum, line) => sum + line.baseMinor, 0n);
    const total = divideRounded(baseSum * rateBp, FULL_BP, mode);
    const shares = group.map((line) => {
      const exact = line.baseMinor * rateBp;
      return { line, floor: exact / FULL_BP, rest: exact % FULL_BP };
    });
    let left = total - shares.reduce((sum, share) => sum + share.floor, 0n);
    const order = [...shares].sort((a, b) =>
      a.rest === b.rest ? a.line.lineNo - b.line.lineNo : a.rest > b.rest ? -1 : 1,
    );
    const extra = new Map<number, bigint>();
    // `left` is below the number of lines (each floor loses less than one).
    for (let index = 0; left > 0n; index = (index + 1) % order.length, left -= 1n) {
      const lineNo = order[index]!.line.lineNo;
      extra.set(lineNo, (extra.get(lineNo) ?? 0n) + 1n);
    }
    for (const share of shares) {
      taxes.set(share.line.lineNo, share.floor + (extra.get(share.line.lineNo) ?? 0n));
    }
  }
  return lines.map((line) => ({
    ...line.rate,
    lineNo: line.lineNo,
    baseMinor: line.baseMinor,
    taxMinor: taxes.get(line.lineNo)!,
  }));
}

/** One installment of a plan (installment_plan_lines). */
export interface PlanLine {
  readonly lineNo: number;
  readonly dueOffsetDays: number | null;
  readonly dueOn: string | null;
  readonly shareBp: number;
}

/** One due amount of an issued invoice. */
export interface Installment {
  readonly installmentNo: number;
  readonly dueOn: string;
  readonly amountMinor: bigint;
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** A civil date plus whole days (calendar arithmetic in UTC, no clock). */
export function addDays(date: string, days: number): string {
  if (!DATE.test(date) || !Number.isInteger(days)) throw new BillingError('finance.date_invalid');
  const [year, month, day] = date.split('-').map(Number) as [number, number, number];
  const value = new Date(Date.UTC(year, month - 1, day + days));
  return value.toISOString().slice(0, 10);
}

/**
 * The due schedule of an invoice (CMS-FIN-01): each installment is its
 * share of the total, rounded down, and the last takes what is left, so
 * the installments add up to the total exactly.
 */
export function splitInstallments(
  totalMinor: bigint,
  issuedOn: string,
  plan: readonly PlanLine[],
): readonly Installment[] {
  const ordered = [...plan].sort((a, b) => a.lineNo - b.lineNo);
  const shares = ordered.reduce((sum, line) => sum + line.shareBp, 0);
  if (ordered.length === 0 || shares !== 10_000 || totalMinor < 0n) {
    throw new BillingError('finance.installment_shares');
  }
  let allocated = 0n;
  return ordered.map((line, index) => {
    const amount =
      index === ordered.length - 1
        ? totalMinor - allocated
        : (totalMinor * BigInt(line.shareBp)) / FULL_BP;
    allocated += amount;
    const dueOn = line.dueOn ?? addDays(issuedOn, line.dueOffsetDays ?? 0);
    return { installmentNo: index + 1, dueOn, amountMinor: amount };
  });
}

/** What a credit note line needs to know about its invoice line. */
export interface CreditLineInput {
  /** The net amount credited now. */
  readonly creditMinor: bigint;
  /** The invoice line's net. */
  readonly lineAmountMinor: bigint;
  /** Net already credited on the line by issued notes. */
  readonly creditedBeforeMinor: bigint;
  /** The line's taxes and how much of each issued notes already credited. */
  readonly taxes: readonly {
    readonly taxRateVersionId: string;
    readonly taxMinor: bigint;
    readonly creditedBeforeMinor: bigint;
  }[];
  /** The invoice's rounding mode. */
  readonly roundingMode: RoundingMode;
}

/** The tax a credit note line gives back under one rate version. */
export interface CreditTax {
  readonly taxRateVersionId: string;
  readonly baseMinor: bigint;
  readonly taxMinor: bigint;
}

/**
 * The taxes credited with a credit note line (FINF-03, FINF-05): the line's
 * tax in proportion to the amount credited, rounded with the invoice's
 * mode; when the line is now credited in full, exactly what is left of
 * each tax, so a line credited in parts gives back its whole tax and
 * never more.
 */
export function creditNoteTaxes(input: CreditLineInput): readonly CreditTax[] {
  if (
    input.creditMinor <= 0n ||
    input.creditedBeforeMinor < 0n ||
    input.creditedBeforeMinor + input.creditMinor > input.lineAmountMinor
  ) {
    throw new BillingError('finance.credit_exceeds_invoice');
  }
  const full = input.creditedBeforeMinor + input.creditMinor === input.lineAmountMinor;
  return input.taxes.map((tax) => {
    const left = tax.taxMinor - tax.creditedBeforeMinor;
    const proportional = divideRounded(
      tax.taxMinor * input.creditMinor,
      input.lineAmountMinor,
      input.roundingMode,
    );
    const credited = full || proportional > left ? left : proportional;
    if (credited < 0n) throw new BillingError('finance.credit_exceeds_invoice');
    return {
      taxRateVersionId: tax.taxRateVersionId,
      baseMinor: input.creditMinor,
      taxMinor: credited,
    };
  });
}
