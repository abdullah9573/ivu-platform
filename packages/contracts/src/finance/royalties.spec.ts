import { ProposeRoyaltyRuleRequestSchema, RoyaltyRuleSchema } from './royalties.js';

// The royalty rule proposal carries exactly the values of its basis
// (Milestone 2 task 20, FINF-02); money is a string of minor units, never a
// JSON number. Values are fake samples.

const base = {
  agreementVersionId: '019b2a00-0000-7000-8000-00000000a001',
  effectiveFrom: '2099-01-01',
  collectionParty: 'hq',
} as const;

describe('ProposeRoyaltyRuleRequestSchema (M2-20)', () => {
  it('defaults to net receipts rounded half up', () => {
    const parsed = ProposeRoyaltyRuleRequestSchema.parse({ ...base, rateBp: 1000 });
    expect(parsed).toMatchObject({ basis: 'net_receipts', roundingMode: 'half_up', rateBp: 1000 });
  });

  it('takes an amount and its currency for the amount bases', () => {
    for (const basis of ['per_student', 'fixed'] as const) {
      expect(
        ProposeRoyaltyRuleRequestSchema.safeParse({
          ...base,
          basis,
          amountMinor: '5000',
          currency: 'XTS',
        }).success,
      ).toBe(true);
    }
  });

  it('refuses values that do not belong to the basis', () => {
    for (const body of [
      { ...base },
      { ...base, rateBp: 1000, amountMinor: '5000', currency: 'XTS' },
      { ...base, basis: 'recognised_revenue', amountMinor: '5000', currency: 'XTS' },
      { ...base, basis: 'fixed', rateBp: 1000 },
      { ...base, basis: 'fixed', amountMinor: '5000' },
      { ...base, basis: 'per_student', amountMinor: 5000, currency: 'XTS' },
      { ...base, basis: 'fixed', amountMinor: '0', currency: 'XTS' },
      { ...base, rateBp: 10001 },
      { ...base, rateBp: 10.5 },
      { ...base, rateBp: 1000, collectionParty: 'centre' },
      { ...base, rateBp: 1000, extra: true },
    ]) {
      expect(ProposeRoyaltyRuleRequestSchema.safeParse(body).success).toBe(false);
    }
  });
});

describe('RoyaltyRuleSchema (M2-20)', () => {
  it('describes a decided rule', () => {
    expect(
      RoyaltyRuleSchema.safeParse({
        id: '019b2a00-0000-7000-8000-00000000a002',
        franchiseTenantId: '019b2a00-0000-7000-8000-00000000a003',
        agreementVersionId: base.agreementVersionId,
        agreementExpiresOn: '2099-12-31',
        versionNo: 1,
        effectiveFrom: '2099-01-01',
        basis: 'net_receipts',
        rateBp: 1000,
        amountMinor: null,
        currency: null,
        roundingMode: 'half_up',
        collectionParty: 'hq',
        status: 'approved',
        proposedBy: '019b2a00-0000-7000-8000-00000000a004',
        decidedBy: '019b2a00-0000-7000-8000-00000000a005',
      }).success,
    ).toBe(true);
  });
});
