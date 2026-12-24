import { CreateInquiryRequestSchema } from '../index.js';

// The public inquiry body (Milestone 1 task 33): strict and capped; a
// tenant, or any field it does not list, is refused, never ignored.

const VALID = {
  givenName: 'Example',
  familyName: 'Inquirer',
  email: 'inquirer@example.com',
  catalogEntryId: '019b2a00-0000-7000-8000-0000000004a1',
  consentNoticeVersionId: '019b2a00-0000-7000-8000-0000000004a2',
};

describe('CreateInquiryRequestSchema (M1-33)', () => {
  it('accepts the form fields, with an optional phone and campaign code', () => {
    expect(CreateInquiryRequestSchema.safeParse(VALID).success).toBe(true);
    expect(
      CreateInquiryRequestSchema.safeParse({
        ...VALID,
        phone: '+10000000000',
        campaignSource: 'open_day',
      }).success,
    ).toBe(true);
  });

  it('refuses a tenant or any other extra field', () => {
    for (const extra of [
      { tenantId: '019b2a00-0000-7000-8000-0000000004a3' },
      { status: 'qualified' },
      { consent: { method: 'paper' } },
    ]) {
      expect(CreateInquiryRequestSchema.safeParse({ ...VALID, ...extra }).success).toBe(false);
    }
  });

  it('refuses over-long or malformed fields', () => {
    for (const change of [
      { givenName: 'x'.repeat(201) },
      { email: `${'x'.repeat(320)}@example.com` },
      { phone: '0123' },
      { campaignSource: 'Free text with spaces' },
      { catalogEntryId: 'not-a-uuid' },
    ]) {
      expect(CreateInquiryRequestSchema.safeParse({ ...VALID, ...change }).success).toBe(false);
    }
  });
});
