import {
  AddCourseEnrollmentRequestSchema,
  CourseChangeRequestSchema,
  HoldSchema,
  PlaceHoldRequestSchema,
} from '../index.js';

// Course registration contracts (Milestone 1 task 29; CMS-SIS-03, FINF-07).
// Fake values only.

describe('course registration contracts (CMS-SIS-03)', () => {
  it('accepts an add with a section and refuses unknown fields', () => {
    const body = {
      programEnrollmentId: '019b2a00-0000-7000-8000-0000000000b1',
      courseOfferingId: '019b2a00-0000-7000-8000-0000000000c1',
      sectionId: '019b2a00-0000-7000-8000-0000000000d1',
    };
    expect(AddCourseEnrollmentRequestSchema.safeParse(body).success).toBe(true);
    expect(
      AddCourseEnrollmentRequestSchema.safeParse({ ...body, studentId: body.sectionId }).success,
    ).toBe(false);
  });

  it('takes reasons as fixed codes, never free text', () => {
    expect(CourseChangeRequestSchema.safeParse({ reasonCode: 'medical' }).success).toBe(true);
    expect(CourseChangeRequestSchema.safeParse({ reasonCode: 'felt unwell' }).success).toBe(false);
    expect(
      PlaceHoldRequestSchema.safeParse({
        holdType: 'registrar_transcript_withholding',
        reasonCode: 'x',
      }).success,
    ).toBe(false);
  });

  it('describes what a hold withholds', () => {
    expect(
      HoldSchema.safeParse({
        id: '019b2a00-0000-7000-8000-0000000000e1',
        holdType: 'finance_overdue',
        label: 'Overdue balance (information only)',
        withholdsOfficialTranscript: false,
        withholdsAward: false,
        reasonCode: 'balance_overdue',
        placedAt: '2026-12-27T10:00:00.000Z',
        releasedAt: null,
        releaseReasonCode: null,
      }).success,
    ).toBe(true);
  });
});
