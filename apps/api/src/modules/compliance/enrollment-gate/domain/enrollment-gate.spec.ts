import {
  ENROLLMENT_REFUSAL_CODES,
  EnrollmentRefusedError,
  isEnrollmentRefusalCode,
  isWellFormedRequest,
  type EnrollmentGateRequest,
} from './enrollment-gate.js';

// The enrollment gate's request rules (Milestone 1 task 16): a malformed
// request is refused before any read (fail closed).

const ONLINE: EnrollmentGateRequest = {
  activity: 'enrol',
  tenantId: '019b2a05-0000-7000-8000-000000000001',
  programVersionId: '019b2a01-0000-7000-8000-000000000402',
  deliveryCountryCode: 'XB',
  deliveryMode: 'online',
  location: { type: 'online', ref: '*' },
};

describe('enrollment gate request (task 16)', () => {
  it('accepts online delivery located online', () => {
    expect(isWellFormedRequest(ONLINE)).toBe(true);
    expect(isWellFormedRequest({ ...ONLINE, activity: 'recruit' })).toBe(true);
  });

  it('accepts delivery at a centre located at a centre or territory, or country-wide', () => {
    for (const [type, ref] of [
      ['centre', 'XB-01'],
      ['territory', 'XB-01'],
      ['country', '*'],
      ['country', 'XB'],
    ] as const) {
      expect(
        isWellFormedRequest({
          ...ONLINE,
          deliveryMode: 'support_centre',
          location: { type, ref },
        }),
      ).toBe(true);
    }
  });

  it.each<[string, Partial<EnrollmentGateRequest>]>([
    ['an unknown activity', { activity: 'override' as never }],
    ['a tenant id that is not a UUID', { tenantId: 'franchise-1' }],
    [
      'an upper-case program version id',
      { programVersionId: ONLINE.programVersionId.toUpperCase() },
    ],
    ['a lower-case country', { deliveryCountryCode: 'xb' }],
    ['a three-letter country', { deliveryCountryCode: 'XBX' }],
    ['an unknown delivery mode', { deliveryMode: 'any' as never }],
    ['online delivery at a centre', { location: { type: 'centre', ref: 'XB-01' } }],
    ['online delivery with a named place', { location: { type: 'online', ref: 'XB' } }],
    [
      'centre delivery located online',
      { deliveryMode: 'support_centre', location: { type: 'online', ref: '*' } },
    ],
    ['an unknown location type', { location: { type: 'anywhere' as never, ref: '*' } }],
    [
      'a country-wide place in another country',
      { deliveryMode: 'hybrid', location: { type: 'country', ref: 'XC' } },
    ],
    [
      'a location reference with spaces',
      { deliveryMode: 'hybrid', location: { type: 'centre', ref: 'centre 1' } },
    ],
  ])('refuses %s', (_label, change) => {
    expect(isWellFormedRequest({ ...ONLINE, ...change })).toBe(false);
  });

  it('knows only its fixed refusal codes', () => {
    expect(new Set(ENROLLMENT_REFUSAL_CODES).size).toBe(ENROLLMENT_REFUSAL_CODES.length);
    expect(isEnrollmentRefusalCode('compliance.country_not_approved')).toBe(true);
    expect(isEnrollmentRefusalCode('core.tenant_suspended')).toBe(true);
    expect(isEnrollmentRefusalCode('compliance.override_granted')).toBe(false);
    expect(isEnrollmentRefusalCode(null)).toBe(false);
  });

  it('names the code in the error, never request data', () => {
    const error = new EnrollmentRefusedError('compliance.authorization_expired', 'enrol');
    expect(error.code).toBe('compliance.authorization_expired');
    expect(error.message).toBe('the enrollment gate refused to enrol');
  });
});
