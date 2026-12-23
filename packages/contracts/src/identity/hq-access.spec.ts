import {
  ListBreakGlassReviewsQuerySchema,
  ListDataExportsQuerySchema,
  RecordBreakGlassReviewRequestSchema,
} from '../index.js';

// The HQ access contracts (Milestone 1 task 57; TEN-05; threat model API-1,
// AUD-5): a strict review body with codes only, and status filters.

const ID = '019b2a00-0000-7000-8000-000000000001';

describe('HQ access contracts (Milestone 1 task 57)', () => {
  it('takes only an outcome and a finding code (API-1)', () => {
    expect(RecordBreakGlassReviewRequestSchema.safeParse({ outcome: 'justified' }).success).toBe(
      true,
    );
    for (const extra of [
      { reviewedBy: ID },
      { status: 'reviewed' },
      { grantId: ID },
      { tenantId: ID },
    ]) {
      expect(
        RecordBreakGlassReviewRequestSchema.safeParse({ outcome: 'justified', ...extra }).success,
      ).toBe(false);
    }
  });

  it('takes a finding code exactly when the use was not justified', () => {
    expect(
      RecordBreakGlassReviewRequestSchema.safeParse({
        outcome: 'justified',
        findingCode: 'minor_overreach',
      }).success,
    ).toBe(false);
    expect(
      RecordBreakGlassReviewRequestSchema.safeParse({ outcome: 'not_justified' }).success,
    ).toBe(false);
    expect(
      RecordBreakGlassReviewRequestSchema.safeParse({
        outcome: 'not_justified',
        findingCode: 'purpose_exceeded',
      }).success,
    ).toBe(true);
  });

  it('refuses free text as the finding (AUD-5)', () => {
    for (const findingCode of ['Looked at grades', 'purpose-exceeded', '', 'a'.repeat(65)]) {
      expect(
        RecordBreakGlassReviewRequestSchema.safeParse({ outcome: 'not_justified', findingCode })
          .success,
      ).toBe(false);
    }
  });

  it('filters lists by a known status only', () => {
    expect(ListBreakGlassReviewsQuerySchema.parse({ status: 'pending' }).status).toBe('pending');
    expect(ListBreakGlassReviewsQuerySchema.safeParse({ status: 'open' }).success).toBe(false);
    expect(ListDataExportsQuerySchema.parse({ status: 'requested' }).status).toBe('requested');
    expect(ListDataExportsQuerySchema.safeParse({ status: 'approved_twice' }).success).toBe(false);
  });
});
