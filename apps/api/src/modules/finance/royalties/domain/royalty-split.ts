import { FULL_BP, divideRounded, type RoundingMode } from '../../billing/domain/billing.js';
import { RoyaltyError } from './royalty-error.js';

// The royalty money rules (Milestone 2 task 20; SRS FINF-02 and its
// illustration "tuition 1,000; refund 100; eligible net receipts 900;
// royalty 10% = 90; franchise share 810 before taxes and other fees";
// decision log 2026-12-17; 02 D6; data model 2.11 `settlement_lines`).
// Amounts are bigints of minor units, never JavaScript numbers; the rate is
// integer basis points; the one division with rounding is billing's
// divideRounded() (the same rule as finance.divide_rounded()). Settlements
// (task 46) feed these functions and freeze the rule they used.

/** What the royalty is computed on (royalty_rules.basis). */
export type RoyaltyBasis = 'net_receipts' | 'recognised_revenue' | 'per_student' | 'fixed';

/** Who collects tuition from students (FINF-02 "collection party"). */
export type CollectionParty = 'hq' | 'franchise';

/** The terms of one approved royalty rule. */
export interface RoyaltyTerms {
  readonly basis: RoyaltyBasis;
  /** HQ's share of the base in basis points; only for the two rate bases. */
  readonly rateBp: number | null;
  /** Minor units per student or per period; only for `per_student` and `fixed`. */
  readonly amountMinor: bigint | null;
  /** The ISO 4217 currency of `amountMinor`; null for the rate bases. */
  readonly currency: string | null;
  readonly roundingMode: RoundingMode;
  readonly collectionParty: CollectionParty;
}

/** One settlement line's money (data model 2.11 `settlement_lines`). */
export interface ReceiptLine {
  /** Cash received, including any tax collected in it. */
  readonly grossMinor: bigint;
  /** Tax collected inside `grossMinor`: not revenue. */
  readonly taxMinor: bigint;
  /** The tuition part of refunds paid. */
  readonly refundMinor: bigint;
  /** Disputes lost (status `lost`) only; open or won disputes count nothing. */
  readonly lostChargebackMinor: bigint;
}

/** The facts of one settlement period. */
export interface PeriodFacts {
  /** The period's eligible base: the sum of its lines, or recognised revenue. */
  readonly eligibleBaseMinor: bigint;
  /**
   * The currency of the base. An amount rule must be in the same currency:
   * conversion is the exchange-rate task's (task 21), never done here.
   */
  readonly currency: string;
  /** Students counted for a `per_student` rule (task 46 defines the count). */
  readonly studentCount: number;
}

/** The royalty of a period and who owes whom. */
export interface RoyaltySplit {
  readonly eligibleBaseMinor: bigint;
  /** HQ's share; negative when the period's refunds exceed its receipts. */
  readonly royaltyMinor: bigint;
  /** The base less the royalty: the franchise's share. */
  readonly franchiseShareMinor: bigint;
  /** The party that holds the other party's money, or null when even. */
  readonly owedBy: CollectionParty | null;
  /** What `owedBy` pays the other party (never negative). */
  readonly owedMinor: bigint;
}

/**
 * The largest amount the ledger takes (15 digits, D5): a rule's amount, and
 * every base, royalty, share and amount owed this file returns.
 */
export const MAX_ROYALTY_AMOUNT = 999_999_999_999_999n;

const CURRENCY = /^[A-Z]{3}$/;

const RATE_BASES: ReadonlySet<RoyaltyBasis> = new Set(['net_receipts', 'recognised_revenue']);

/**
 * A line's eligible royalty base for `net_receipts`: cash received less the
 * tax inside it, refunds and lost chargebacks (decision log 2026-12-17).
 * Negative for a refund or a lost dispute line.
 */
export function eligibleBase(line: ReceiptLine): bigint {
  const parts = [line.grossMinor, line.taxMinor, line.refundMinor, line.lostChargebackMinor];
  if (parts.some((part) => part < 0n) || line.taxMinor > line.grossMinor) {
    throw new RoyaltyError('finance.royalty_line_invalid');
  }
  return line.grossMinor - line.taxMinor - line.refundMinor - line.lostChargebackMinor;
}

/** True when the terms carry exactly the values their basis needs. */
export function royaltyTermsValid(terms: RoyaltyTerms): boolean {
  if (terms.roundingMode !== 'half_up' && terms.roundingMode !== 'half_even') return false;
  if (terms.collectionParty !== 'hq' && terms.collectionParty !== 'franchise') return false;
  if (RATE_BASES.has(terms.basis)) {
    return (
      terms.amountMinor === null &&
      terms.currency === null &&
      terms.rateBp !== null &&
      Number.isInteger(terms.rateBp) &&
      terms.rateBp >= 0 &&
      terms.rateBp <= 10_000
    );
  }
  return (
    (terms.basis === 'per_student' || terms.basis === 'fixed') &&
    terms.rateBp === null &&
    terms.currency !== null &&
    CURRENCY.test(terms.currency) &&
    terms.amountMinor !== null &&
    terms.amountMinor > 0n &&
    terms.amountMinor <= MAX_ROYALTY_AMOUNT
  );
}

/**
 * The rate applied to a base, rounded once on the period total. A negative
 * total is rounded like its positive amount, so equal positive and negative
 * totals give equal and opposite royalties (a period whose refunds exceed
 * its receipts gives royalty back, FINF-04). Rounding once per period can
 * differ by a minor unit from rounding each payment and refund apart; which
 * one the contracts use is open with finance (Q-10).
 */
function rateOf(baseMinor: bigint, rateBp: number, mode: RoundingMode): bigint {
  const magnitude = divideRounded(
    (baseMinor < 0n ? -baseMinor : baseMinor) * BigInt(rateBp),
    FULL_BP,
    mode,
  );
  return baseMinor < 0n ? -magnitude : magnitude;
}

function royaltyOf(terms: RoyaltyTerms, facts: PeriodFacts): bigint {
  if (RATE_BASES.has(terms.basis)) {
    return rateOf(facts.eligibleBaseMinor, terms.rateBp!, terms.roundingMode);
  }
  if (terms.basis === 'per_student') return terms.amountMinor! * BigInt(facts.studentCount);
  return terms.amountMinor!;
}

/**
 * The royalty and revenue split of one period (FINF-02). The franchise's
 * share is the base less the royalty, so the two always add up to the base.
 * Whoever collected the tuition holds the money: when HQ collects (the pilot,
 * M1 Q-8) HQ owes the franchise its share; when the franchise collects it
 * owes HQ the royalty. A negative amount turns the direction round.
 */
export function royaltySplit(terms: RoyaltyTerms, facts: PeriodFacts): RoyaltySplit {
  if (!royaltyTermsValid(terms)) throw new RoyaltyError('finance.royalty_terms_invalid');
  if (
    !Number.isSafeInteger(facts.studentCount) ||
    facts.studentCount < 0 ||
    !CURRENCY.test(facts.currency) ||
    (terms.currency !== null && terms.currency !== facts.currency)
  ) {
    throw new RoyaltyError('finance.royalty_facts_invalid');
  }
  const royaltyMinor = royaltyOf(terms, facts);
  const franchiseShareMinor = facts.eligibleBaseMinor - royaltyMinor;
  const due = terms.collectionParty === 'hq' ? franchiseShareMinor : royaltyMinor;
  const other: CollectionParty = terms.collectionParty === 'hq' ? 'franchise' : 'hq';
  if (
    [facts.eligibleBaseMinor, royaltyMinor, franchiseShareMinor].some(
      (amount) => amount > MAX_ROYALTY_AMOUNT || amount < -MAX_ROYALTY_AMOUNT,
    )
  ) {
    throw new RoyaltyError('finance.royalty_facts_invalid');
  }
  return {
    eligibleBaseMinor: facts.eligibleBaseMinor,
    royaltyMinor,
    franchiseShareMinor,
    owedBy: due === 0n ? null : due > 0n ? terms.collectionParty : other,
    owedMinor: due < 0n ? -due : due,
  };
}
