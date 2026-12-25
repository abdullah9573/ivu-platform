import { UnknownTimeZoneError, ageInvoice, civilDateIn } from './ageing.js';

// Ageing by installment due dates (Milestone 2 task 8; decision log
// 2026-12-27, Milestone 1 task 66 open question 3; CMS-FIN-06). Amounts are
// fake minor units.

const PLAN = [
  { dueOn: '2027-01-01', amountMinor: 30_000n },
  { dueOn: '2027-02-01', amountMinor: 30_000n },
  { dueOn: '2027-04-01', amountMinor: 40_000n },
];
const none = { creditedMinor: 0n, paidMinor: 0n };
const sum = (buckets: bigint[]) => buckets.reduce((total, value) => total + value, 0n);

describe('ageInvoice (M2-8, CMS-FIN-06)', () => {
  it('ages each open installment by its own due date', () => {
    // On 2027-03-15 nothing is paid: 73 days, 42 days, not yet due.
    expect(ageInvoice(PLAN, none, '2027-03-15')).toEqual([40_000n, 0n, 30_000n, 30_000n, 0n]);
  });

  it('settles the earliest installments first with payments', () => {
    const aged = ageInvoice(PLAN, { creditedMinor: 0n, paidMinor: 45_000n }, '2027-03-15');
    expect(aged).toEqual([40_000n, 0n, 15_000n, 0n, 0n]);
  });

  it('takes credit notes off the latest installments, so overdue debt stays overdue', () => {
    // Paid 30,000, then a withdrawal credits the unpaid rest of 40,000: the
    // Feb 1 installment is still owed and 42 days late, not "current".
    const aged = ageInvoice(PLAN, { creditedMinor: 40_000n, paidMinor: 30_000n }, '2027-03-15');
    expect(aged).toEqual([0n, 0n, 30_000n, 0n, 0n]);
  });

  it('lets a credit beyond the plan reduce what payments settle, never below zero', () => {
    expect(ageInvoice(PLAN, { creditedMinor: 90_000n, paidMinor: 20_000n }, '2027-03-15')).toEqual([
      0n,
      0n,
      0n,
      0n,
      0n,
    ]);
  });

  it('puts an invoice without a plan in the bucket of its own due date', () => {
    const single = [{ dueOn: '2027-01-01', amountMinor: 50_000n }];
    expect(ageInvoice(single, none, '2027-01-01')).toEqual([50_000n, 0n, 0n, 0n, 0n]);
    expect(ageInvoice(single, none, '2027-01-02')).toEqual([0n, 50_000n, 0n, 0n, 0n]);
    const part = { creditedMinor: 10_000n, paidMinor: 20_000n };
    expect(ageInvoice(single, part, '2027-04-30')).toEqual([0n, 0n, 0n, 0n, 20_000n]);
  });

  it('keeps every open minor unit: the buckets add up to total less credits and payments', () => {
    const settlement = { creditedMinor: 12_345n, paidMinor: 33_333n };
    expect(sum(ageInvoice(PLAN, settlement, '2027-03-15'))).toBe(100_000n - 12_345n - 33_333n);
  });
});

describe('civilDateIn (M2-8)', () => {
  it('gives the civil date in the book`s time zone', () => {
    const instant = new Date('2027-01-31T21:30:00Z');
    expect(civilDateIn(instant, 'UTC')).toBe('2027-01-31');
    expect(civilDateIn(instant, 'Asia/Karachi')).toBe('2027-02-01');
    expect(civilDateIn(instant, 'Pacific/Kiritimati')).toBe('2027-02-01');
  });

  it('refuses a time zone the runtime does not know', () => {
    expect(() => civilDateIn(new Date(), 'Example/Nowhere')).toThrow(UnknownTimeZoneError);
  });
});
