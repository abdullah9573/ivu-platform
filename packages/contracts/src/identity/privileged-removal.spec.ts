import { PrivilegedRemovalSchema, RequestPrivilegedRemovalRequestSchema } from '../index.js';

// The privileged-removal contracts (Milestone 1 task 4; threat model API-1,
// AUD-5, TOP-8): a strict body with a reason code, and no personal data in
// the answer.

const ID = '019b2a00-0000-7000-8000-000000000001';
const OTHER = '019b2a00-0000-7000-8000-000000000002';

describe('privileged removal contracts (Milestone 1 task 4)', () => {
  it('takes only the person and a reason code (API-1)', () => {
    const body = { personId: ID, reasonCode: 'suspected_takeover' };

    expect(RequestPrivilegedRemovalRequestSchema.safeParse(body).success).toBe(true);
    for (const extra of [
      { requestedBy: OTHER },
      { approvedBy: OTHER },
      { status: 'approved' },
      { tenantId: OTHER },
      { expiresAt: '2026-12-31T00:00:00.000Z' },
    ]) {
      expect(RequestPrivilegedRemovalRequestSchema.safeParse({ ...body, ...extra }).success).toBe(
        false,
      );
    }
  });

  it('refuses free text as the reason (AUD-5)', () => {
    for (const reasonCode of ['Left HQ', 'left-hq', '', 'a'.repeat(65)]) {
      expect(
        RequestPrivilegedRemovalRequestSchema.safeParse({ personId: ID, reasonCode }).success,
      ).toBe(false);
    }
  });

  it('answers ids, codes and times only (TOP-8)', () => {
    const removal = {
      id: ID,
      personId: OTHER,
      requestedBy: ID,
      reasonCode: 'left_hq',
      status: 'pending',
      createdAt: '2026-12-21T10:00:00.000Z',
      expiresAt: '2026-12-22T10:00:00.000Z',
      decidedBy: null,
      decidedAt: null,
      decisionReason: null,
      suspensionNeedsConfirmation: false,
      suspensionConfirmedBy: null,
      suspensionConfirmedAt: null,
    };

    expect(PrivilegedRemovalSchema.safeParse(removal).success).toBe(true);
    expect(PrivilegedRemovalSchema.safeParse({ ...removal, email: 'x@example.com' }).success).toBe(
      false,
    );
    expect(PrivilegedRemovalSchema.safeParse({ ...removal, status: 'locked' }).success).toBe(false);
  });
});
