import {
  CreateFeeVersionRequestSchema,
  DraftInvoiceRequestSchema,
  RequestCreditNoteRequestSchema,
  RequestStudentAwardRequestSchema,
} from './billing.js';

// The billing contracts (Milestone 1 task 18; database design D5): money is
// a positive string of minor units, never a JSON number or a fraction, and
// each body says exactly one of its either-or fields.

const ID = '019b2a00-0000-7000-8000-00000000c001';

describe('billing contracts (M1-18, D5)', () => {
  it('takes a fee price only as a positive string of minor units', () => {
    const item = { code: 'tuition', description: 'Example tuition', kind: 'tuition' };
    const body = (amountMinor: unknown) => ({
      effectiveFrom: '2027-01-01',
      currency: 'XTS',
      items: [{ ...item, amountMinor }],
    });
    expect(CreateFeeVersionRequestSchema.safeParse(body('100000')).success).toBe(true);
    for (const amount of [100000, '1000.00', '0', '-5', '1e5', '0100']) {
      expect(CreateFeeVersionRequestSchema.safeParse(body(amount)).success).toBe(false);
    }
  });

  it('needs an award amount or a percentage, not both', () => {
    const award = {
      studentPersonId: ID,
      feeTenantId: ID,
      feeScheduleVersionId: ID,
      kind: 'scholarship',
      reasonCode: 'merit',
    };
    expect(RequestStudentAwardRequestSchema.safeParse({ ...award, percentBp: 2500 }).success).toBe(
      true,
    );
    expect(
      RequestStudentAwardRequestSchema.safeParse({ ...award, percentBp: 2500, amountMinor: '1' })
        .success,
    ).toBe(false);
    expect(RequestStudentAwardRequestSchema.safeParse(award).success).toBe(false);
  });

  it('needs an installment plan or a due date on a draft invoice', () => {
    const draft = {
      studentPersonId: ID,
      feeTenantId: ID,
      feeScheduleVersionId: ID,
      lines: [{ feeItemId: ID }],
      billTo: { legalName: 'Example Student' },
    };
    expect(DraftInvoiceRequestSchema.safeParse({ ...draft, dueOn: '2027-02-01' }).success).toBe(
      true,
    );
    expect(DraftInvoiceRequestSchema.safeParse(draft).success).toBe(false);
    expect(
      DraftInvoiceRequestSchema.safeParse({
        ...draft,
        dueOn: '2027-02-01',
        billTo: { legalName: 'Example\nStudent' },
      }).success,
    ).toBe(false);
  });

  it('credits a line only with a positive amount', () => {
    const credit = (amountMinor: unknown) => ({
      reasonCode: 'withdrawal',
      lines: [{ invoiceLineNo: 1, amountMinor }],
    });
    expect(RequestCreditNoteRequestSchema.safeParse(credit('40000')).success).toBe(true);
    expect(RequestCreditNoteRequestSchema.safeParse(credit('0')).success).toBe(false);
    expect(RequestCreditNoteRequestSchema.safeParse(credit(40000)).success).toBe(false);
  });
});
