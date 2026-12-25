import { RoyaltyError } from './royalty-error.js';
import {
  MAX_ROYALTY_AMOUNT,
  eligibleBase,
  royaltySplit,
  type ReceiptLine,
  type RoyaltyTerms,
} from './royalty-split.js';

// The royalty money rules (Milestone 2 task 20; SRS FINF-02 and its
// illustration; decision log 2026-12-17 on the net-receipts basis). Amounts
// are fake sample values; the real rates come from finance (Q-10).

const TEN_PERCENT: RoyaltyTerms = {
  basis: 'net_receipts',
  rateBp: 1000,
  amountMinor: null,
  currency: null,
  roundingMode: 'half_up',
  collectionParty: 'hq',
};

const line = (parts: Partial<ReceiptLine>): ReceiptLine => ({
  grossMinor: 0n,
  taxMinor: 0n,
  refundMinor: 0n,
  lostChargebackMinor: 0n,
  ...parts,
});

const codeOf = (work: () => unknown): string | undefined => {
  try {
    work();
  } catch (error) {
    if (error instanceof RoyaltyError) return error.code;
    throw error;
  }
  return undefined;
};

describe('the eligible royalty base (FINF-02, decision log 2026-12-17)', () => {
  it('is cash received less the tax inside it, refunds and lost chargebacks', () => {
    expect(eligibleBase(line({ grossMinor: 1000n }))).toBe(1000n);
    expect(eligibleBase(line({ refundMinor: 100n }))).toBe(-100n);
    // 10% VAT inside 1,100 collected: the tax is not revenue (02 D6).
    expect(eligibleBase(line({ grossMinor: 1100n, taxMinor: 100n }))).toBe(1000n);
    expect(eligibleBase(line({ lostChargebackMinor: 250n }))).toBe(-250n);
  });

  it('refuses negative parts and tax above the cash it sits in', () => {
    expect(codeOf(() => eligibleBase(line({ grossMinor: -1n })))).toBe(
      'finance.royalty_line_invalid',
    );
    expect(codeOf(() => eligibleBase(line({ grossMinor: 100n, taxMinor: 101n })))).toBe(
      'finance.royalty_line_invalid',
    );
    expect(codeOf(() => eligibleBase(line({ refundMinor: -5n })))).toBe(
      'finance.royalty_line_invalid',
    );
  });
});

describe('the royalty and the revenue split (FINF-02)', () => {
  it('gives the SRS illustration: 1,000 tuition, 100 refund, 10% = 90 royalty, 810 share', () => {
    const base =
      eligibleBase(line({ grossMinor: 1000n })) + eligibleBase(line({ refundMinor: 100n }));
    expect(base).toBe(900n);
    expect(
      royaltySplit(TEN_PERCENT, { eligibleBaseMinor: base, studentCount: 0, currency: 'XTS' }),
    ).toEqual({
      eligibleBaseMinor: 900n,
      royaltyMinor: 90n,
      franchiseShareMinor: 810n,
      // HQ collected the tuition (pilot, M1 Q-8): HQ owes the franchise its share.
      owedBy: 'hq',
      owedMinor: 810n,
    });
  });

  it('makes the franchise owe the royalty when the franchise collects', () => {
    const split = royaltySplit(
      { ...TEN_PERCENT, collectionParty: 'franchise' },
      { eligibleBaseMinor: 900n, studentCount: 0, currency: 'XTS' },
    );
    expect(split).toMatchObject({ royaltyMinor: 90n, owedBy: 'franchise', owedMinor: 90n });
  });

  it('rounds the period total once, half up or half to even', () => {
    const facts = { eligibleBaseMinor: 1005n, studentCount: 0, currency: 'XTS' };
    expect(royaltySplit(TEN_PERCENT, facts).royaltyMinor).toBe(101n);
    expect(royaltySplit({ ...TEN_PERCENT, roundingMode: 'half_even' }, facts).royaltyMinor).toBe(
      100n,
    );
    expect(
      royaltySplit(
        { ...TEN_PERCENT, roundingMode: 'half_even' },
        { eligibleBaseMinor: 1015n, studentCount: 0, currency: 'XTS' },
      ).royaltyMinor,
    ).toBe(102n);
    // The share is always the base less the royalty: nothing is lost.
    const split = royaltySplit(TEN_PERCENT, facts);
    expect(split.royaltyMinor + split.franchiseShareMinor).toBe(1005n);
  });

  it('reverses the royalty of a period whose refunds exceed its receipts (FINF-04)', () => {
    const split = royaltySplit(TEN_PERCENT, {
      eligibleBaseMinor: -1005n,
      studentCount: 0,
      currency: 'XTS',
    });
    // Rounded like the positive amount, so a refund mirrors its payment.
    expect(split).toMatchObject({ royaltyMinor: -101n, franchiseShareMinor: -904n });
    // HQ collected and refunded: the franchise gives its share back.
    expect(split).toMatchObject({ owedBy: 'franchise', owedMinor: 904n });
  });

  it('owes nothing on an empty period', () => {
    expect(
      royaltySplit(TEN_PERCENT, { eligibleBaseMinor: 0n, studentCount: 0, currency: 'XTS' }),
    ).toEqual({
      eligibleBaseMinor: 0n,
      royaltyMinor: 0n,
      franchiseShareMinor: 0n,
      owedBy: null,
      owedMinor: 0n,
    });
  });

  it('applies the recognised-revenue basis to the base it is given', () => {
    const split = royaltySplit(
      { ...TEN_PERCENT, basis: 'recognised_revenue', rateBp: 1250 },
      { eligibleBaseMinor: 40000n, studentCount: 0, currency: 'XTS' },
    );
    expect(split).toMatchObject({ royaltyMinor: 5000n, franchiseShareMinor: 35000n });
  });

  it('charges a per-student amount for each counted student', () => {
    const split = royaltySplit(
      { ...TEN_PERCENT, basis: 'per_student', rateBp: null, amountMinor: 5000n, currency: 'XTS' },
      { eligibleBaseMinor: 100000n, studentCount: 3, currency: 'XTS' },
    );
    expect(split).toMatchObject({ royaltyMinor: 15000n, franchiseShareMinor: 85000n });
  });

  it('charges a fixed amount per settlement period', () => {
    const split = royaltySplit(
      {
        ...TEN_PERCENT,
        basis: 'fixed',
        rateBp: null,
        amountMinor: 20000n,
        currency: 'XTS',
        collectionParty: 'franchise',
      },
      { eligibleBaseMinor: 0n, studentCount: 0, currency: 'XTS' },
    );
    expect(split).toMatchObject({
      royaltyMinor: 20000n,
      franchiseShareMinor: -20000n,
      owedBy: 'franchise',
      owedMinor: 20000n,
    });
  });

  it('refuses terms that do not match their basis', () => {
    const facts = { eligibleBaseMinor: 100n, studentCount: 0, currency: 'XTS' };
    for (const terms of [
      { ...TEN_PERCENT, rateBp: null },
      { ...TEN_PERCENT, rateBp: 10001 },
      { ...TEN_PERCENT, rateBp: -1 },
      { ...TEN_PERCENT, rateBp: 10.5 },
      { ...TEN_PERCENT, amountMinor: 5n },
      { ...TEN_PERCENT, basis: 'fixed' as const, rateBp: null, amountMinor: null },
      { ...TEN_PERCENT, basis: 'fixed' as const, rateBp: null, amountMinor: 0n },
      { ...TEN_PERCENT, basis: 'per_student' as const, amountMinor: 5n },
      { ...TEN_PERCENT, currency: 'XTS' },
      { ...TEN_PERCENT, basis: 'fixed' as const, rateBp: null, amountMinor: 5n },
      { ...TEN_PERCENT, basis: 'fixed' as const, rateBp: null, amountMinor: 5n, currency: 'xts' },
    ]) {
      expect(codeOf(() => royaltySplit(terms, facts))).toBe('finance.royalty_terms_invalid');
    }
  });

  it('refuses a student count that is not a whole number of students', () => {
    const terms: RoyaltyTerms = {
      ...TEN_PERCENT,
      basis: 'per_student',
      rateBp: null,
      amountMinor: 5000n,
      currency: 'XTS',
    };
    for (const studentCount of [-1, 1.5, Number.NaN]) {
      expect(
        codeOf(() => royaltySplit(terms, { eligibleBaseMinor: 0n, studentCount, currency: 'XTS' })),
      ).toBe('finance.royalty_facts_invalid');
    }
  });

  it('refuses an amount rule against a base in another currency (conversion is task 21)', () => {
    const terms: RoyaltyTerms = {
      ...TEN_PERCENT,
      basis: 'fixed',
      rateBp: null,
      amountMinor: 20000n,
      currency: 'XTS',
    };
    expect(
      codeOf(() =>
        royaltySplit(terms, { eligibleBaseMinor: 900000n, studentCount: 0, currency: 'XTA' }),
      ),
    ).toBe('finance.royalty_facts_invalid');
  });

  it('refuses a result the ledger cannot take (15 digits, D5)', () => {
    const terms: RoyaltyTerms = {
      ...TEN_PERCENT,
      basis: 'per_student',
      rateBp: null,
      amountMinor: MAX_ROYALTY_AMOUNT,
      currency: 'XTS',
    };
    expect(
      codeOf(() =>
        royaltySplit(terms, { eligibleBaseMinor: 0n, studentCount: 3, currency: 'XTS' }),
      ),
    ).toBe('finance.royalty_facts_invalid');
    expect(
      codeOf(() =>
        royaltySplit(TEN_PERCENT, {
          eligibleBaseMinor: -MAX_ROYALTY_AMOUNT - 1n,
          studentCount: 0,
          currency: 'XTS',
        }),
      ),
    ).toBe('finance.royalty_facts_invalid');
  });
});
