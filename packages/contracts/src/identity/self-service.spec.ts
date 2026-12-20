import {
  AcceptedInvitationSchema,
  AcceptInvitationRequestSchema,
  RegisteredPersonSchema,
  RegisterPersonRequestSchema,
} from '../index.js';

// The self-service identity contracts (Milestone 1 task 2; threat model
// IDN-3, IDN-12, API-4).

const PERSON = '019b2a00-0000-7000-8000-0000000000a1';

describe('POST /v1/registrations contract (IDN-3)', () => {
  it('accepts a given and a family name', () => {
    expect(
      RegisterPersonRequestSchema.safeParse({ givenName: 'Alex', familyName: 'Example' }).success,
    ).toBe(true);
  });

  it('refuses an email in the body: the email comes only from the verified token', () => {
    const result = RegisterPersonRequestSchema.safeParse({
      givenName: 'Alex',
      familyName: 'Example',
      email: 'someone.else@example.com',
    });

    expect(result.success).toBe(false);
  });

  it.each([
    ['an empty name', ''],
    ['a name over 100 characters', 'a'.repeat(101)],
    ['a control character', 'Alex\nExample'],
    ['a right-to-left override', 'Alex\u202E'],
  ])('refuses %s', (_label, givenName) => {
    expect(
      RegisterPersonRequestSchema.safeParse({ givenName, familyName: 'Example' }).success,
    ).toBe(false);
  });

  it('keeps the zero-width joiner that some spellings need', () => {
    expect(
      RegisterPersonRequestSchema.safeParse({ givenName: 'Ex\u200Dample', familyName: 'Example' })
        .success,
    ).toBe(true);
  });

  it('answers with the person id only', () => {
    expect(RegisteredPersonSchema.safeParse({ personId: PERSON }).success).toBe(true);
    expect(
      RegisteredPersonSchema.safeParse({ personId: PERSON, email: 'alex@example.com' }).success,
    ).toBe(false);
  });
});

describe('POST /v1/invitations/accept contract (IDN-12)', () => {
  it('takes the token in the body and nothing else', () => {
    expect(AcceptInvitationRequestSchema.safeParse({ token: 'x'.repeat(80) }).success).toBe(true);
    expect(
      AcceptInvitationRequestSchema.safeParse({ token: 'x'.repeat(80), tenantId: PERSON }).success,
    ).toBe(false);
    expect(AcceptInvitationRequestSchema.safeParse({ token: 'x'.repeat(201) }).success).toBe(false);
  });

  it('answers with the membership and its tenant', () => {
    expect(
      AcceptedInvitationSchema.safeParse({ membershipId: PERSON, tenantId: PERSON }).success,
    ).toBe(true);
  });
});
