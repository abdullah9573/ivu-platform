import { BillingError } from './billing-error.js';
import {
  awardDiscount,
  creditNoteTaxes,
  divideRounded,
  invoiceTaxes,
  lineNet,
  splitInstallments,
  type TaxRate,
} from './billing.js';

// The money rules of fees, awards, invoices and credit notes (Milestone 1
// task 18; database design D5; CMS-FIN-01, FINF-03, FINF-05). Every amount
// is a bigint of minor units; ratios are basis points; the database checks
// the same rules again at issue (fees-invoices.int.spec.ts).

function refusal(work: () => unknown): string | undefined {
  try {
    work();
    return undefined;
  } catch (error) {
    return error instanceof BillingError ? error.code : 'unexpected';
  }
}

const RATE_A = '019b2a00-0000-7000-8000-00000000a001';
const RATE_B = '019b2a00-0000-7000-8000-00000000a002';

function rate(overrides: Partial<TaxRate> = {}): TaxRate {
  return {
    taxRateVersionId: RATE_A,
    rateBp: 1600,
    roundingScope: 'line',
    roundingMode: 'half_up',
    ...overrides,
  };
}

describe('exact rounding (D5)', () => {
  it('rounds half up and half to even, exactly, on bigints', () => {
    expect(divideRounded(25n, 10n, 'half_up')).toBe(3n);
    expect(divideRounded(25n, 10n, 'half_even')).toBe(2n);
    expect(divideRounded(35n, 10n, 'half_even')).toBe(4n);
    expect(divideRounded(24n, 10n, 'half_up')).toBe(2n);
    expect(divideRounded(26n, 10n, 'half_even')).toBe(3n);
    expect(divideRounded(0n, 10n, 'half_up')).toBe(0n);
    // Past 2^53: a JavaScript number would lose these digits.
    expect(divideRounded(999_999_999_999_999_999n * 10_000n + 5_000n, 10_000n, 'half_up')).toBe(
      1_000_000_000_000_000_000n,
    );
  });

  it('refuses a negative ratio, a zero divisor or an unknown mode', () => {
    expect(refusal(() => divideRounded(-1n, 10n, 'half_up'))).toBe('finance.rounding_invalid');
    expect(refusal(() => divideRounded(1n, 0n, 'half_up'))).toBe('finance.rounding_invalid');
    expect(refusal(() => divideRounded(1n, 10n, 'down' as 'half_up'))).toBe(
      'finance.rounding_invalid',
    );
  });
});

describe('awards (CMS-FIN-01)', () => {
  it('takes a fixed amount, never more than the gross', () => {
    expect(awardDiscount(100_000n, { amountMinor: 25_000n, percentBp: null })).toBe(25_000n);
    expect(awardDiscount(100_000n, { amountMinor: 250_000n, percentBp: null })).toBe(100_000n);
  });

  it('takes a percentage rounded half up', () => {
    // 12.5 % of 1,234.55 = 154.31875 -> 154.32
    expect(awardDiscount(123_455n, { amountMinor: null, percentBp: 1250 })).toBe(15_432n);
    // A full waiver.
    expect(awardDiscount(123_455n, { amountMinor: null, percentBp: 10_000 })).toBe(123_455n);
  });

  it('needs exactly one of an amount or a percentage', () => {
    expect(refusal(() => awardDiscount(1n, { amountMinor: 1n, percentBp: 10 }))).toBe(
      'finance.award_invalid',
    );
    expect(refusal(() => awardDiscount(1n, { amountMinor: null, percentBp: null }))).toBe(
      'finance.award_invalid',
    );
  });

  it('nets a line: quantity times unit, less the discount', () => {
    expect(lineNet(2, 50_000n, 10_000n)).toBe(90_000n);
    expect(refusal(() => lineNet(1, 50_000n, 60_000n))).toBe('finance.amount_invalid');
    expect(refusal(() => lineNet(0, 50_000n, 0n))).toBe('finance.amount_invalid');
    expect(refusal(() => lineNet(1.5, 50_000n, 0n))).toBe('finance.amount_invalid');
  });
});

describe('invoice taxes (FINF-03)', () => {
  it('rounds each line on its own under the per-line rule', () => {
    const taxes = invoiceTaxes([
      { lineNo: 1, baseMinor: 1_005n, rate: rate({ rateBp: 1000 }) },
      { lineNo: 2, baseMinor: 1_005n, rate: rate({ rateBp: 1000 }) },
    ]);
    // 100.5 -> 101 on each line (half up).
    expect(taxes.map((tax) => tax.taxMinor)).toEqual([101n, 101n]);
    expect(taxes[0]).toMatchObject({ lineNo: 1, taxRateVersionId: RATE_A, baseMinor: 1_005n });
  });

  it('rounds once per invoice under the per-invoice rule and spreads it over the lines', () => {
    const invoiceRule = rate({ rateBp: 1000, roundingScope: 'invoice' });
    const taxes = invoiceTaxes([
      { lineNo: 1, baseMinor: 1_005n, rate: invoiceRule },
      { lineNo: 2, baseMinor: 1_005n, rate: invoiceRule },
    ]);
    // 201.0 once: the lines carry 101 and 100 (largest remainder, then line order).
    const total = taxes.reduce((sum, tax) => sum + tax.taxMinor, 0n);
    expect(total).toBe(201n);
    expect(taxes.map((tax) => tax.taxMinor)).toEqual([101n, 100n]);
  });

  it('rounds half to even when the version says so', () => {
    const taxes = invoiceTaxes([
      { lineNo: 1, baseMinor: 25n, rate: rate({ rateBp: 1000, roundingMode: 'half_even' }) },
      { lineNo: 2, baseMinor: 35n, rate: rate({ rateBp: 1000, roundingMode: 'half_even' }) },
    ]);
    expect(taxes.map((tax) => tax.taxMinor)).toEqual([2n, 4n]);
  });

  it('refuses two rounding rules on one invoice', () => {
    expect(
      refusal(() =>
        invoiceTaxes([
          { lineNo: 1, baseMinor: 100n, rate: rate() },
          {
            lineNo: 2,
            baseMinor: 100n,
            rate: rate({ taxRateVersionId: RATE_B, roundingScope: 'invoice' }),
          },
        ]),
      ),
    ).toBe('finance.invoice_rounding_mixed');
  });

  it('keeps rate versions apart under the per-invoice rule', () => {
    const a = rate({ rateBp: 1000, roundingScope: 'invoice' });
    const b = rate({ taxRateVersionId: RATE_B, rateBp: 500, roundingScope: 'invoice' });
    const taxes = invoiceTaxes([
      { lineNo: 1, baseMinor: 999n, rate: a },
      { lineNo: 2, baseMinor: 999n, rate: b },
    ]);
    expect(taxes.map((tax) => tax.taxMinor)).toEqual([100n, 50n]);
  });
});

describe('installments (CMS-FIN-01)', () => {
  it('splits the total by shares, the last installment taking the remainder', () => {
    const installments = splitInstallments(100_001n, '2027-01-10', [
      { lineNo: 1, dueOffsetDays: 0, dueOn: null, shareBp: 3_333 },
      { lineNo: 2, dueOffsetDays: 30, dueOn: null, shareBp: 3_333 },
      { lineNo: 3, dueOffsetDays: null, dueOn: '2027-04-01', shareBp: 3_334 },
    ]);
    expect(installments).toEqual([
      { installmentNo: 1, dueOn: '2027-01-10', amountMinor: 33_330n },
      { installmentNo: 2, dueOn: '2027-02-09', amountMinor: 33_330n },
      { installmentNo: 3, dueOn: '2027-04-01', amountMinor: 33_341n },
    ]);
    expect(installments.reduce((sum, item) => sum + item.amountMinor, 0n)).toBe(100_001n);
  });

  it('refuses shares that do not add up to 10,000 basis points', () => {
    expect(
      refusal(() =>
        splitInstallments(100n, '2027-01-10', [
          { lineNo: 1, dueOffsetDays: 0, dueOn: null, shareBp: 5_000 },
        ]),
      ),
    ).toBe('finance.installment_shares');
  });
});

describe('credit note taxes (FINF-05)', () => {
  it('credits tax in proportion, with the line rounding rule', () => {
    // 40 % of a 1,000.00 line taxed 160.00 -> 64.00.
    expect(
      creditNoteTaxes({
        creditMinor: 40_000n,
        lineAmountMinor: 100_000n,
        creditedBeforeMinor: 0n,
        taxes: [{ taxRateVersionId: RATE_A, taxMinor: 16_000n, creditedBeforeMinor: 0n }],
        roundingMode: 'half_up',
      }),
    ).toEqual([{ taxRateVersionId: RATE_A, baseMinor: 40_000n, taxMinor: 6_400n }]);
  });

  it('credits exactly what is left of the tax when the line is credited in full', () => {
    // Three thirds of 100.00 taxed 16.67: 5.56 + 5.56, then the rest, 5.55.
    const common = {
      lineAmountMinor: 10_000n,
      roundingMode: 'half_up' as const,
    };
    const first = creditNoteTaxes({
      ...common,
      creditMinor: 3_333n,
      creditedBeforeMinor: 0n,
      taxes: [{ taxRateVersionId: RATE_A, taxMinor: 1_667n, creditedBeforeMinor: 0n }],
    });
    const second = creditNoteTaxes({
      ...common,
      creditMinor: 3_333n,
      creditedBeforeMinor: 3_333n,
      taxes: [{ taxRateVersionId: RATE_A, taxMinor: 1_667n, creditedBeforeMinor: 556n }],
    });
    const last = creditNoteTaxes({
      ...common,
      creditMinor: 3_334n,
      creditedBeforeMinor: 6_666n,
      taxes: [{ taxRateVersionId: RATE_A, taxMinor: 1_667n, creditedBeforeMinor: 1_112n }],
    });
    expect([first[0]!.taxMinor, second[0]!.taxMinor, last[0]!.taxMinor]).toEqual([
      556n,
      556n,
      555n,
    ]);
  });

  it('refuses a credit beyond what is left of the line', () => {
    expect(
      refusal(() =>
        creditNoteTaxes({
          creditMinor: 60_001n,
          lineAmountMinor: 100_000n,
          creditedBeforeMinor: 40_000n,
          taxes: [],
          roundingMode: 'half_up',
        }),
      ),
    ).toBe('finance.credit_exceeds_invoice');
  });
});
