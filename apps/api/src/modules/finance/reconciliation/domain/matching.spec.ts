import { matchStatement, type MatchLine, type MatchPayment } from './matching.js';

// The matching rules of a reconciliation run (Milestone 1 task 32; FINF-05;
// AGENTS.md section 4 "Money is exact"): no tolerance, no guessing. Fake
// references only.

const PERIOD = { periodStart: '2027-01-01', periodEnd: '2027-01-31' };

function line(overrides: Partial<MatchLine> & Pick<MatchLine, 'lineNo'>): MatchLine {
  return {
    kind: 'charge',
    providerRef: `fake_pi_${overrides.lineNo}`,
    amountMinor: 100_000n,
    currency: 'XTS',
    bookedOn: '2027-01-10',
    ...overrides,
  };
}

function payment(overrides: Partial<MatchPayment> & Pick<MatchPayment, 'id'>): MatchPayment {
  return {
    providerRef: 'fake_pi_1',
    amountMinor: 100_000n,
    currency: 'XTS',
    paymentDate: '2027-01-10',
    reconciledElsewhere: false,
    ...overrides,
  };
}

describe('statement matching (M1-32, FINF-05)', () => {
  it('matches a charge to its payment when reference, minor units, currency and date are equal', () => {
    const result = matchStatement({
      ...PERIOD,
      lines: [line({ lineNo: 1 })],
      payments: [payment({ id: 'p1' })],
    });
    expect(result.matches).toEqual([{ lineNo: 1, matchedType: 'payment', paymentId: 'p1' }]);
    expect(result.items).toEqual([]);
  });

  it('matches fees and payouts by rule, to be posted when the run is posted', () => {
    const result = matchStatement({
      ...PERIOD,
      lines: [
        line({ lineNo: 1, kind: 'fee', providerRef: 'fake_fee_1', amountMinor: 2_900n }),
        line({ lineNo: 2, kind: 'payout', providerRef: 'fake_po_1', amountMinor: 97_100n }),
      ],
      payments: [],
    });
    expect(result.matches).toEqual([
      { lineNo: 1, matchedType: 'fee', paymentId: null },
      { lineNo: 2, matchedType: 'payout', paymentId: null },
    ]);
  });

  it.each([
    ['one minor unit more', { amountMinor: 100_001n }, 1n],
    ['one minor unit less', { amountMinor: 99_999n }, -1n],
    ['another day', { bookedOn: '2027-01-11' }, 0n],
    ['another currency', { currency: 'XTT' }, 0n],
  ])('lists a charge with %s as a mismatch, never a match', (_name, change, difference) => {
    const result = matchStatement({
      ...PERIOD,
      lines: [line({ lineNo: 1, ...change })],
      payments: [payment({ id: 'p1' })],
    });
    expect(result.matches).toEqual([]);
    // The mismatch item stands for the payment: it is not also "not on statement".
    expect(result.items).toEqual([
      { kind: 'charge_mismatch', lineNo: 1, paymentId: 'p1', differenceMinor: difference },
    ]);
  });

  it('lists a charge without a payment as not found, the provider holding more', () => {
    const result = matchStatement({ ...PERIOD, lines: [line({ lineNo: 1 })], payments: [] });
    expect(result.items).toEqual([
      { kind: 'charge_not_found', lineNo: 1, paymentId: null, differenceMinor: 100_000n },
    ]);
  });

  it('lists a charge whose payment another posted run reconciled as already reconciled', () => {
    const held = matchStatement({
      ...PERIOD,
      lines: [line({ lineNo: 1 })],
      payments: [payment({ id: 'p1', reconciledElsewhere: true })],
    });
    expect(held.matches).toEqual([]);
    // Held as an item before: the provider shows the money now.
    expect(held.items).toEqual([
      { kind: 'charge_already_reconciled', lineNo: 1, paymentId: 'p1', differenceMinor: 100_000n },
    ]);
    // Matched before: a duplicate listing without money.
    const matched = matchStatement({
      ...PERIOD,
      lines: [line({ lineNo: 1 })],
      payments: [
        payment({
          id: 'p1',
          reconciledElsewhere: true,
          earlierListing: { amountMinor: 100_000n, currency: 'XTS', bookedOn: '2027-01-10' },
        }),
      ],
    });
    expect(matched.items).toEqual([
      { kind: 'charge_already_reconciled', lineNo: 1, paymentId: 'p1', differenceMinor: 0n },
    ]);
    // Listed before with another amount: the change goes through the ledger
    // (the day never counts: statements never overlap).
    const changed = matchStatement({
      ...PERIOD,
      lines: [line({ lineNo: 1, amountMinor: 100_250n })],
      payments: [
        payment({
          id: 'p1',
          reconciledElsewhere: true,
          earlierListing: { amountMinor: 100_000n, currency: 'XTS', bookedOn: '2027-01-09' },
        }),
      ],
    });
    expect(changed.items).toEqual([
      { kind: 'charge_already_reconciled', lineNo: 1, paymentId: 'p1', differenceMinor: 250n },
    ]);
  });

  it('lists a payment of the period that no line shows, the provider holding less', () => {
    const result = matchStatement({
      ...PERIOD,
      lines: [],
      payments: [
        payment({ id: 'p1' }),
        // After the period: a later statement's.
        payment({ id: 'p2', providerRef: 'fake_pi_2', paymentDate: '2027-02-01' }),
        // Before it, never reconciled: its webhook came late.
        payment({ id: 'p4', providerRef: 'fake_pi_4', paymentDate: '2026-12-31' }),
        // Reconciled by another run already.
        payment({ id: 'p3', providerRef: 'fake_pi_3', reconciledElsewhere: true }),
      ],
    });
    expect(result.items).toEqual([
      {
        kind: 'payment_not_on_statement',
        lineNo: null,
        paymentId: 'p1',
        differenceMinor: -100_000n,
      },
      {
        kind: 'payment_recorded_late',
        lineNo: null,
        paymentId: 'p4',
        differenceMinor: -100_000n,
      },
    ]);
  });

  it('matches a refund line to its refund exactly and queues every other refund line (M1-54)', () => {
    const refund = {
      id: 'r1',
      providerRef: 'fake_re_1',
      amountMinor: 500n,
      currency: 'XTS',
      refundDate: '2027-01-10',
      reconciledElsewhere: false,
    };
    const result = matchStatement({
      ...PERIOD,
      lines: [
        line({ lineNo: 1, kind: 'refund', providerRef: 'fake_re_1', amountMinor: 500n }),
        line({ lineNo: 2, kind: 'refund', providerRef: 'fake_re_2', amountMinor: 600n }),
        line({ lineNo: 3, kind: 'refund', providerRef: 'fake_re_3', amountMinor: 701n }),
        line({ lineNo: 4, kind: 'refund', providerRef: 'fake_re_4', amountMinor: 800n }),
        line({ lineNo: 5, kind: 'refund', providerRef: 'fake_re_5', amountMinor: 900n }),
        line({ lineNo: 6, kind: 'refund', providerRef: 'fake_re_6', amountMinor: 50n }),
        line({ lineNo: 7, kind: 'refund', providerRef: 'fake_re_7', amountMinor: 1_000n }),
      ],
      payments: [],
      refunds: [
        refund,
        // Matched by another posted run already: never matched twice.
        {
          ...refund,
          id: 'r2',
          providerRef: 'fake_re_2',
          amountMinor: 600n,
          reconciledElsewhere: true,
        },
        // One minor unit off: no tolerance.
        { ...refund, id: 'r3', providerRef: 'fake_re_3', amountMinor: 700n },
        // Another day.
        {
          ...refund,
          id: 'r4',
          providerRef: 'fake_re_4',
          amountMinor: 800n,
          refundDate: '2027-01-11',
        },
        // Still pending at the provider: waits for its own posting.
        { ...refund, id: 'r5', providerRef: 'fake_re_5', amountMinor: 900n, refundDate: null },
        // Pending for another amount: the difference shows, never hidden.
        { ...refund, id: 'r7', providerRef: 'fake_re_7', amountMinor: 990n, refundDate: null },
      ],
    });
    expect(result.refundMatches).toEqual([{ lineNo: 1, refundId: 'r1' }]);
    expect(result.items).toEqual([
      // An equal relisting of a refund another run matched: nothing new.
      { kind: 'line_unsupported', lineNo: 2, paymentId: null, differenceMinor: 0n },
      // Against a posted refund only the difference remains: 700 − 701, and
      // nothing for a date difference (the ledger already took the refund out).
      { kind: 'line_unsupported', lineNo: 3, paymentId: null, differenceMinor: -1n },
      { kind: 'line_unsupported', lineNo: 4, paymentId: null, differenceMinor: 0n },
      { kind: 'line_unsupported', lineNo: 5, paymentId: null, differenceMinor: 0n },
      // No refund of ours: the provider took the whole line.
      { kind: 'line_unsupported', lineNo: 6, paymentId: null, differenceMinor: -50n },
      { kind: 'line_unsupported', lineNo: 7, paymentId: null, differenceMinor: -10n },
    ]);
  });

  it('queues refund lines without a refund and dispute lines', () => {
    const result = matchStatement({
      ...PERIOD,
      lines: [
        line({ lineNo: 1, kind: 'refund', providerRef: 'fake_re_1', amountMinor: 500n }),
        line({ lineNo: 2, kind: 'dispute', providerRef: 'fake_dp_1', amountMinor: 700n }),
      ],
      payments: [],
    });
    expect(result.items).toEqual([
      { kind: 'line_unsupported', lineNo: 1, paymentId: null, differenceMinor: -500n },
      { kind: 'line_unsupported', lineNo: 2, paymentId: null, differenceMinor: -700n },
    ]);
  });

  it('queues a fee or payout another posted run already posted, never matching it twice', () => {
    const result = matchStatement({
      ...PERIOD,
      lines: [
        line({
          lineNo: 1,
          kind: 'fee',
          providerRef: 'fake_fee_1',
          amountMinor: 2_900n,
          earlierListing: { amountMinor: 2_900n, currency: 'XTS', bookedOn: '2027-01-10' },
        }),
        line({
          lineNo: 2,
          kind: 'payout',
          providerRef: 'fake_po_1',
          amountMinor: 97_100n,
          // A changed relisting: 100 more than the posted payout.
          earlierListing: { amountMinor: 97_000n, currency: 'XTS', bookedOn: '2027-01-10' },
        }),
      ],
      payments: [],
    });
    expect(result.matches).toEqual([]);
    expect(result.items).toEqual([
      { kind: 'line_already_reconciled', lineNo: 1, paymentId: null, differenceMinor: 0n },
      { kind: 'line_already_reconciled', lineNo: 2, paymentId: null, differenceMinor: -100n },
    ]);
  });
});
