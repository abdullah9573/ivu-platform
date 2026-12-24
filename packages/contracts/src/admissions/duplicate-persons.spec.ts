import {
  DecideDuplicatePersonRequestSchema,
  DuplicatePersonFlagDetailSchema,
  ListDuplicatePersonsQuerySchema,
} from '../index.js';

// The duplicate-person contracts (Milestone 1 task 25; threat model API-1):
// a step names only the row version it read, never a person, a status or
// an officer; a flag answer holds IDs and codes only, never a name, a birth
// date or an HMAC.

const ID = '019b2a00-0000-7000-8000-000000000001';
const OTHER = '019b2a00-0000-7000-8000-000000000002';
const NOW = '2026-12-23T12:00:00.000Z';

const flag = {
  id: ID,
  personId: ID,
  otherPersonId: OTHER,
  applicationId: OTHER,
  status: 'open',
  proposedBy: null,
  proposedAt: null,
  decidedBy: null,
  decidedAt: null,
  rowVersion: 1,
  createdAt: NOW,
  updatedAt: NOW,
  events: [
    { fromStatus: null, toStatus: 'open', actorType: 'system', actorId: null, createdAt: NOW },
  ],
  linkRelease: null,
};

describe('duplicate-person contracts (M1-25)', () => {
  it('takes only the row version in a step', () => {
    expect(DecideDuplicatePersonRequestSchema.safeParse({ rowVersion: 1 }).success).toBe(true);
    for (const extra of [{ status: 'linked' }, { personId: ID }, { decidedBy: ID }]) {
      expect(
        DecideDuplicatePersonRequestSchema.safeParse({ rowVersion: 1, ...extra }).success,
      ).toBe(false);
    }
    expect(DecideDuplicatePersonRequestSchema.safeParse({ rowVersion: 0 }).success).toBe(false);
  });

  it('answers IDs and codes only: a flag with personal data is refused', () => {
    expect(DuplicatePersonFlagDetailSchema.safeParse(flag).success).toBe(true);
    for (const extra of [{ givenName: 'Alex' }, { birthDate: '1990-04-01' }, { hmac: 'x' }]) {
      expect(DuplicatePersonFlagDetailSchema.safeParse({ ...flag, ...extra }).success).toBe(false);
    }
  });

  it('shows an open link release with its requester only (M1-28c)', () => {
    const release = { id: OTHER, action: 'reopen', requestedBy: ID, requestedAt: NOW };
    expect(
      DuplicatePersonFlagDetailSchema.safeParse({ ...flag, status: 'linked', linkRelease: release })
        .success,
    ).toBe(true);
    expect(
      DuplicatePersonFlagDetailSchema.safeParse({
        ...flag,
        linkRelease: { ...release, completedBy: ID },
      }).success,
    ).toBe(false);
  });

  it('filters the queue by a known status only', () => {
    expect(ListDuplicatePersonsQuerySchema.safeParse({ status: 'link_proposed' }).success).toBe(
      true,
    );
    expect(ListDuplicatePersonsQuerySchema.safeParse({ status: 'merged' }).success).toBe(false);
  });
});
