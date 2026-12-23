import {
  ENROLLMENT_WAITING_CODES,
  STUDENT_NUMBER_PATTERN,
  enrollmentGateRequest,
  isWaitingCode,
} from './student-rules.js';

// The student record's pure rules (Milestone 1 task 28; CMS-ADM-05, HEF-01).

const FACTS = {
  tenantId: '019b2a00-0000-7000-8000-0000000000a1',
  programVersionId: '019b2a00-0000-7000-8000-0000000000b1',
  countryCode: 'XP',
};

describe('enrollment gate request (task 16, HEF-01)', () => {
  it('asks the gate to enrol, never to recruit', () => {
    expect(enrollmentGateRequest({ ...FACTS, deliveryMode: 'online' })).toEqual({
      activity: 'enrol',
      tenantId: FACTS.tenantId,
      programVersionId: FACTS.programVersionId,
      deliveryCountryCode: 'XP',
      deliveryMode: 'online',
      location: { type: 'online', ref: '*' },
    });
  });

  it.each(['support_centre', 'hybrid'] as const)(
    'checks %s delivery country-wide (no centre on an application)',
    (deliveryMode) => {
      expect(enrollmentGateRequest({ ...FACTS, deliveryMode }).location).toEqual({
        type: 'country',
        ref: '*',
      });
    },
  );
});

describe('student numbers and waiting codes', () => {
  it.each(['S000000001', 'S123456789'])('accepts the server-made number %s', (value) => {
    expect(STUDENT_NUMBER_PATTERN.test(value)).toBe(true);
  });

  it.each(['S2026-0000001', 'S12345678', 'S1234567890', '123456789'])('refuses %s', (value) => {
    expect(STUDENT_NUMBER_PATTERN.test(value)).toBe(false);
  });

  it('knows exactly the definer waiting codes', () => {
    for (const code of ENROLLMENT_WAITING_CODES) expect(isWaitingCode(code)).toBe(true);
    expect(isWaitingCode('enrolled')).toBe(false);
    expect(isWaitingCode('gate_required')).toBe(false);
  });
});
