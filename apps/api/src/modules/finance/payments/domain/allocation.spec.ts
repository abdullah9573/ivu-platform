import { splitPayment } from './allocation.js';

// How a payment is split between the invoice and the student's credit
// account (Milestone 1 task 31; data model 2.11; D5 exact money).

describe('payment split (D5, D6)', () => {
  it('allocates an exact payment in full', () => {
    expect(splitPayment(100_000n, 100_000n)).toEqual({
      allocatedMinor: 100_000n,
      unallocatedMinor: 0n,
    });
  });

  it('leaves an overpayment in the credit account as unallocated cash', () => {
    expect(splitPayment(105_000n, 100_000n)).toEqual({
      allocatedMinor: 100_000n,
      unallocatedMinor: 5_000n,
    });
  });

  it('allocates a part payment and leaves the rest of the invoice open', () => {
    expect(splitPayment(40_000n, 100_000n)).toEqual({
      allocatedMinor: 40_000n,
      unallocatedMinor: 0n,
    });
  });

  it('allocates nothing to an invoice a credit note already settled', () => {
    expect(splitPayment(50_000n, 0n)).toEqual({ allocatedMinor: 0n, unallocatedMinor: 50_000n });
    expect(splitPayment(50_000n, -10n)).toEqual({ allocatedMinor: 0n, unallocatedMinor: 50_000n });
  });

  it('refuses a number or a non-positive amount (money is never a float)', () => {
    expect(() => splitPayment(10 as unknown as bigint, 10n)).toThrow();
    expect(() => splitPayment(0n, 10n)).toThrow();
  });
});
