import type { ReconciliationItemKind } from '@ivu/contracts';
import type { StatementLineKind } from './statement-parser.js';

// The matching rules of a reconciliation run (Milestone 1 task 32; FINF-05;
// database design D6 "Reconciliation"). Pure: the run reads the statement's
// lines and the provider account's payments, and this decides, with no
// tolerance and no guessing (money is exact, D5):
//
// - a charge matches the payment with its provider reference only when the
//   minor units, the currency and the payment date (the provider's capture
//   day in the book's zone, task 31) are all equal; the same reference
//   with any other value is a mismatch; no such payment is "not found"; a
//   payment another posted run already reconciled is "already reconciled":
//   if a provider line already listed it there (a match or a line item),
//   this listing is compared with the latest such listing: equal in minor
//   units and currency (the day always differs, statements never overlap),
//   it is a duplicate without money; otherwise its difference is the
//   change in minor units; if that run only held it as missing (never
//   listed), the provider shows the money now (+ the line's amount);
// - a fee and a payout match by rule: the run posts them when a second
//   person approves it (Dr provider fees or the payout bank account / Cr
//   provider clearing), unless another posted run already posted the same
//   kind and reference ("already reconciled": never posted twice);
// - a refund line matches the succeeded refund with its provider
//   reference only when the minor units, the currency and the refund date
//   (the provider's completion day in the book's zone, task 54) are all
//   equal and no other posted run matched that refund; any other refund
//   line, and every dispute line (Phase 2), waits in the queue;
// - a payment of the account dated inside the statement's days that no
//   line matched and no other run reconciled is "not on statement"; one
//   dated before them (on or after the cutoff) that no posted run ever
//   matched or held is "recorded late" (its webhook came after its own
//   statement's run);
// - a payment dated before the account's opening cutoff that no posted
//   run reconciled is an "opening payment" (its webhook came late: a cutoff
//   is never later than the account's first payment);
// - a duplicate listing (equal to the latest earlier one) has no money difference
//   and is settled by two people without money (`duplicate_listing`; the
//   database checks the equality again); a changed one goes through the
//   ledger.
//
// Each item carries what it does to provider clearing if the statement is
// right: + the provider holds more than the ledger says, - less.

/** One statement line as the run reads it. */
export interface MatchLine {
  readonly lineNo: number;
  readonly kind: StatementLineKind;
  readonly providerRef: string;
  readonly amountMinor: bigint;
  readonly currency: string;
  readonly bookedOn: string;
  /**
   * For a fee or payout: the latest line of the same kind and reference
   * that a posted or closed run of another statement of the account already
   * accounted for (posted, or queued as a relisting), or null.
   */
  readonly earlierListing?: EarlierListing | null;
}

/** An earlier provider listing of the same movement. */
export interface EarlierListing {
  readonly amountMinor: bigint;
  readonly currency: string;
  readonly bookedOn: string;
}

/**
 * Equal in minor units and currency. The day is not compared: statements of
 * an account never overlap, so a relisting is always on another day.
 */
function sameListing(line: MatchLine, earlier: EarlierListing): boolean {
  return line.amountMinor === earlier.amountMinor && line.currency === earlier.currency;
}

/** The change a relisting brings: 0 when equal, else the change in minor units. */
function relistingDifference(line: MatchLine, earlier: EarlierListing): bigint {
  if (sameListing(line, earlier) || line.currency !== earlier.currency) return 0n;
  return line.amountMinor - earlier.amountMinor;
}

/** One succeeded payment of the provider account. */
export interface MatchPayment {
  readonly id: string;
  readonly providerRef: string;
  readonly amountMinor: bigint;
  readonly currency: string;
  readonly paymentDate: string;
  /** True when a posted or closed run of another statement matched it or holds it as an item. */
  readonly reconciledElsewhere: boolean;
  /**
   * The latest provider line of another posted run that already listed
   * it (a match, a mismatch or an already-reconciled item), or null when
   * such a run only holds it as missing from its statement.
   */
  readonly earlierListing?: EarlierListing | null;
}

/** One sent or succeeded refund of the provider account (task 54). */
export interface MatchRefund {
  readonly id: string;
  readonly providerRef: string;
  readonly amountMinor: bigint;
  readonly currency: string;
  /** The refund date once it succeeded and was posted; null while it is still sent. */
  readonly refundDate: string | null;
  /** True when a posted or closed run of another statement already matched it. */
  readonly reconciledElsewhere: boolean;
}

/** A refund line matched to its refund (task 54). */
export interface RefundMatch {
  readonly lineNo: number;
  readonly refundId: string;
}

/** A rule match of one line. */
export interface LineMatch {
  readonly lineNo: number;
  readonly matchedType: 'payment' | 'fee' | 'payout';
  readonly paymentId: string | null;
}

/** One entry of the unmatched queue. */
export interface MatchItem {
  readonly kind: ReconciliationItemKind;
  readonly lineNo: number | null;
  readonly paymentId: string | null;
  readonly differenceMinor: bigint;
}

/** What one run found. */
export interface MatchResult {
  readonly matches: readonly LineMatch[];
  /** Refund lines matched to their refunds (task 54). */
  readonly refundMatches: readonly RefundMatch[];
  readonly items: readonly MatchItem[];
}

/** The input of one run's matching (matchStatement). */
type MatchInput = Parameters<typeof matchStatement>[0];

/** What the matching collects while it walks the lines, then the payments. */
interface MatchState {
  readonly matches: LineMatch[];
  readonly refundMatches: RefundMatch[];
  readonly items: MatchItem[];
  readonly matchedPayments: Set<string>;
}

/** Matches a statement's lines to the account's payments (see above). */
export function matchStatement(input: {
  /** The account's approved opening cutoff, `YYYY-MM-DD`. */
  readonly openingCutoff?: string | null;
  readonly periodStart: string;
  readonly periodEnd: string;
  readonly lines: readonly MatchLine[];
  readonly payments: readonly MatchPayment[];
  /** The account's sent or succeeded refunds a refund line names (task 54). */
  readonly refunds?: readonly MatchRefund[];
}): MatchResult {
  const byRef = new Map(input.payments.map((payment) => [payment.providerRef, payment]));
  const refundsByRef = new Map((input.refunds ?? []).map((refund) => [refund.providerRef, refund]));
  const state: MatchState = {
    matches: [],
    refundMatches: [],
    items: [],
    matchedPayments: new Set<string>(),
  };

  for (const line of input.lines) {
    switch (line.kind) {
      case 'fee':
      case 'payout':
        matchFeeOrPayout(line, line.kind, state);
        break;
      case 'refund':
        matchRefundLine(line, refundsByRef.get(line.providerRef), state);
        break;
      case 'dispute':
        state.items.push({
          kind: 'line_unsupported',
          lineNo: line.lineNo,
          paymentId: null,
          differenceMinor: -line.amountMinor,
        });
        break;
      case 'charge':
        matchChargeLine(line, byRef.get(line.providerRef), state);
        break;
    }
  }

  queueUnmatchedPayments(input, state);
  return { matches: state.matches, refundMatches: state.refundMatches, items: state.items };
}

function matchFeeOrPayout(line: MatchLine, kind: 'fee' | 'payout', state: MatchState): void {
  if (line.earlierListing !== undefined && line.earlierListing !== null) {
    // Never posted twice: the queue decides (task 32 security review).
    // Equal to the posted listing: no new money; changed: the change
    // takes from provider clearing.
    state.items.push({
      kind: 'line_already_reconciled',
      lineNo: line.lineNo,
      paymentId: null,
      differenceMinor: -relistingDifference(line, line.earlierListing),
    });
  } else {
    state.matches.push({ lineNo: line.lineNo, matchedType: kind, paymentId: null });
  }
}

function matchRefundLine(
  line: MatchLine,
  refund: MatchRefund | undefined,
  state: MatchState,
): void {
  if (
    refund !== undefined &&
    refund.refundDate !== null &&
    !refund.reconciledElsewhere &&
    refund.amountMinor === line.amountMinor &&
    refund.currency === line.currency &&
    refund.refundDate === line.bookedOn
  ) {
    state.refundMatches.push({ lineNo: line.lineNo, refundId: refund.id });
    return;
  }
  // Settled through the queue (an adjustment), never taking a
  // refund out of clearing twice (task 54 reviews): a line naming a
  // sent or succeeded refund of ours differs only by the refund's
  // amount less the line's (zero for a date difference, an equal
  // relisting or an equal pending refund; the refund's own posting
  // takes its amount out); a line without one takes its whole
  // amount. The database refuses to post the run once a refund's
  // state no longer gives the stored difference.
  let difference = -line.amountMinor;
  if (refund !== undefined && refund.currency === line.currency) {
    difference = refund.amountMinor - line.amountMinor;
  }
  state.items.push({
    kind: 'line_unsupported',
    lineNo: line.lineNo,
    paymentId: null,
    differenceMinor: difference,
  });
}

function matchChargeLine(
  line: MatchLine,
  payment: MatchPayment | undefined,
  state: MatchState,
): void {
  if (payment === undefined) {
    state.items.push({
      kind: 'charge_not_found',
      lineNo: line.lineNo,
      paymentId: null,
      differenceMinor: line.amountMinor,
    });
  } else if (payment.reconciledElsewhere) {
    state.items.push({
      kind: 'charge_already_reconciled',
      lineNo: line.lineNo,
      paymentId: payment.id,
      // Listed before: compared with that listing. Only held as
      // missing before: the provider shows the money now.
      differenceMinor:
        payment.earlierListing !== undefined && payment.earlierListing !== null
          ? relistingDifference(line, payment.earlierListing)
          : line.amountMinor,
    });
  } else if (
    payment.amountMinor !== line.amountMinor ||
    payment.currency !== line.currency ||
    payment.paymentDate !== line.bookedOn
  ) {
    // Counted as seen: the mismatch item stands for the payment too.
    state.matchedPayments.add(payment.id);
    state.items.push({
      kind: 'charge_mismatch',
      lineNo: line.lineNo,
      paymentId: payment.id,
      differenceMinor:
        payment.currency === line.currency ? line.amountMinor - payment.amountMinor : 0n,
    });
  } else {
    state.matchedPayments.add(payment.id);
    state.matches.push({ lineNo: line.lineNo, matchedType: 'payment', paymentId: payment.id });
  }
}

function queueUnmatchedPayments(input: MatchInput, state: MatchState): void {
  for (const payment of input.payments) {
    if (payment.reconciledElsewhere || state.matchedPayments.has(payment.id)) continue;
    if (payment.paymentDate >= input.periodStart && payment.paymentDate <= input.periodEnd) {
      state.items.push({
        kind: 'payment_not_on_statement',
        lineNo: null,
        paymentId: payment.id,
        differenceMinor: -payment.amountMinor,
      });
    } else if (payment.paymentDate < input.periodStart) {
      // Before the opening cutoff (first statement): an opening item to
      // settle through the ledger. Otherwise dated before this statement and
      // never reconciled (a webhook that arrived after its statement's run):
      // queued here, never lost.
      state.items.push({
        kind:
          input.openingCutoff !== undefined &&
          input.openingCutoff !== null &&
          payment.paymentDate < input.openingCutoff
            ? 'opening_payment'
            : 'payment_recorded_late',
        lineNo: null,
        paymentId: payment.id,
        differenceMinor: -payment.amountMinor,
      });
    }
  }
}
