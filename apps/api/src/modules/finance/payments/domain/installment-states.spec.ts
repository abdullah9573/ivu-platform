import { installmentStates, invoiceState } from './installment-states.js';

// A student's installments and invoice state today (student fee reads;
// CMS-FIN-01, CMS-FIN-02): payments and credit notes cover the installments
// in due order, as the checkout's minimum payment does (task 31). Fake
// minor units.

const PLAN = [
  { dueOn: '2027-01-01', amountMinor: 30_000n },
  { dueOn: '2027-02-01', amountMinor: 30_000n },
  { dueOn: '2027-04-01', amountMinor: 40_000n },
];
const none = { creditedMinor: 0n, paidMinor: 0n };

describe('installmentStates (CMS-FIN-01)', () => {
  it('marks overdue, the next one due and later installments, with what is left of each', () => {
    expect(installmentStates(PLAN, none, '2027-01-15')).toEqual([
      { dueOn: '2027-01-01', amountMinor: 30_000n, state: 'overdue' },
      { dueOn: '2027-02-01', amountMinor: 30_000n, state: 'due' },
      { dueOn: '2027-04-01', amountMinor: 40_000n, state: 'later' },
    ]);
  });

  it('covers the installments in due order with payments and credit notes, as the checkout', () => {
    const states = installmentStates(
      PLAN,
      { creditedMinor: 40_000n, paidMinor: 5_000n },
      '2027-01-15',
    );
    // 45,000 settled: the first installment and half of the second.
    expect(states.map((item) => [item.state, item.amountMinor])).toEqual([
      ['paid', 0n],
      ['due', 15_000n],
      ['later', 40_000n],
    ]);
  });
});

describe('invoiceState (CMS-FIN-01)', () => {
  it('is paid or credited with nothing left, overdue past a date, else open', () => {
    expect(invoiceState(PLAN, { creditedMinor: 0n, paidMinor: 100_000n }, '2027-05-01')).toBe(
      'paid',
    );
    expect(invoiceState(PLAN, none, '2027-01-15')).toBe('overdue');
    expect(invoiceState(PLAN, { creditedMinor: 0n, paidMinor: 30_000n }, '2027-01-15')).toBe(
      'open',
    );
  });
});
