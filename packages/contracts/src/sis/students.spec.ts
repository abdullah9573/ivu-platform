import {
  OwnStudentRecordSchema,
  SetEmergencyContactRequestSchema,
  StudentNumberSchema,
} from '../index.js';

// The student record and the own emergency contact contracts (Milestone 1
// task 28; CMS-ADM-05, CMS-SIS-01, IDN-12). Fake values only.

describe('student record contracts (CMS-SIS-01)', () => {
  it.each(['S2026-0000001', 'S2026-12345678'])('accepts the student number %s', (value) => {
    expect(StudentNumberSchema.safeParse(value).success).toBe(true);
  });

  it.each(['S26-0000001', 'S2026-123456', 'X2026-0000001', 's2026-0000001'])(
    'refuses the student number %s',
    (value) => {
      expect(StudentNumberSchema.safeParse(value).success).toBe(false);
    },
  );

  it('accepts a record with one enrollment', () => {
    expect(
      OwnStudentRecordSchema.safeParse({
        studentId: '019b2a00-0000-7000-8000-0000000000a1',
        studentNumber: 'S2026-0000001',
        firstEnrolledAt: '2026-12-25T10:00:00.000Z',
        enrollments: [
          {
            id: '019b2a00-0000-7000-8000-0000000000b1',
            status: 'active',
            startedOn: '2099-09-01',
            completedOn: null,
            program: {
              programVersionId: '019b2a00-0000-7000-8000-0000000000c1',
              code: 'EX-CERT',
              name: 'Example Certificate',
              versionNo: 1,
            },
            cohort: {
              intakeId: '019b2a00-0000-7000-8000-0000000000d1',
              sessionName: 'Example term 2099',
              startsOn: '2099-09-01',
              endsOn: '2099-12-31',
            },
          },
        ],
      }).success,
    ).toBe(true);
  });
});

describe('PUT /v1/me/emergency-contact contract (CMS-SIS-01, IDN-12)', () => {
  const contact = { name: 'Example Person', relationship: 'parent', phone: '+1 555 0100' };

  it('accepts a contact, and null to clear it', () => {
    expect(
      SetEmergencyContactRequestSchema.safeParse({ emergencyContact: contact, rowVersion: 1 })
        .success,
    ).toBe(true);
    expect(
      SetEmergencyContactRequestSchema.safeParse({ emergencyContact: null, rowVersion: 2 }).success,
    ).toBe(true);
  });

  it('refuses an email or any other field: the email is never self-updated (IDN-12)', () => {
    expect(
      SetEmergencyContactRequestSchema.safeParse({
        emergencyContact: contact,
        rowVersion: 1,
        email: 'someone.else@example.com',
      }).success,
    ).toBe(false);
    expect(
      SetEmergencyContactRequestSchema.safeParse({
        emergencyContact: { ...contact, email: 'someone.else@example.com' },
        rowVersion: 1,
      }).success,
    ).toBe(false);
  });

  it.each([
    ['an empty name', { ...contact, name: '' }],
    ['a control character', { ...contact, name: 'Example\nPerson' }],
    ['a right-to-left override', { ...contact, relationship: 'parent\u202E' }],
    ['letters in the phone', { ...contact, phone: 'call me' }],
    ['a too short phone', { ...contact, phone: '12' }],
  ])('refuses %s', (_label, emergencyContact) => {
    expect(
      SetEmergencyContactRequestSchema.safeParse({ emergencyContact, rowVersion: 1 }).success,
    ).toBe(false);
  });
});
