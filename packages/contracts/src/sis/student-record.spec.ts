import { AccommodationSchema, RecordAccommodationRequestSchema } from '../index.js';

// Student record contracts (Milestone 1 task 67; CMS-SIS-01, NFR-06). Fake
// values only.

describe('student record contracts (CMS-SIS-01)', () => {
  it('takes an accommodation type code and optional plain details', () => {
    expect(
      RecordAccommodationRequestSchema.safeParse({ accommodationType: 'extra_time_25' }).success,
    ).toBe(true);
    expect(
      RecordAccommodationRequestSchema.safeParse({
        accommodationType: 'extra_time_25',
        details: 'Example: a quiet room for timed work (fake)',
      }).success,
    ).toBe(true);
  });

  it('refuses an unknown field, a bad code and control characters', () => {
    expect(
      RecordAccommodationRequestSchema.safeParse({ accommodationType: 'Extra Time' }).success,
    ).toBe(false);
    expect(
      RecordAccommodationRequestSchema.safeParse({
        accommodationType: 'extra_time_25',
        studentId: '019b2a00-0000-7000-8000-0000000000a1',
      }).success,
    ).toBe(false);
    expect(
      RecordAccommodationRequestSchema.safeParse({
        accommodationType: 'extra_time_25',
        details: 'line\u0000break',
      }).success,
    ).toBe(false);
  });

  it('describes an accommodation without its reason', () => {
    expect(
      AccommodationSchema.safeParse({
        id: '019b2a00-0000-7000-8000-0000000000b1',
        accommodationType: 'extra_time_25',
        label: 'Example: 25 % extra time',
        extraTimeBp: 2500,
        details: null,
        validFrom: '2026-12-27T10:00:00.000Z',
        validTo: null,
      }).success,
    ).toBe(true);
  });
});
