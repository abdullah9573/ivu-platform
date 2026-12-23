import {
  ConfirmIdentityRequestSchema,
  DecideEligibilityExceptionRequestSchema,
  EvaluateEligibilityRequestSchema,
  RecordEligibilityCheckRequestSchema,
  RequestEligibilityExceptionRequestSchema,
} from '../index.js';

// The eligibility contracts (Milestone 1 task 26; threat model API-1): a
// request never carries an outcome, a person, a tenant or free text; the
// rule takes nothing from the caller.

const DOC = '019b2a00-0000-7000-8000-000000000001';

describe('eligibility requests (task 26)', () => {
  it('names a document exactly for a document finding', () => {
    expect(
      RecordEligibilityCheckRequestSchema.safeParse({
        checkCode: 'academic_entry',
        finding: 'met',
        method: 'document',
        documentId: DOC,
      }).success,
    ).toBe(true);
    expect(
      RecordEligibilityCheckRequestSchema.safeParse({
        checkCode: 'english_level',
        finding: 'met',
        method: 'video_call',
      }).success,
    ).toBe(true);
    expect(
      RecordEligibilityCheckRequestSchema.safeParse({
        checkCode: 'academic_entry',
        finding: 'met',
        method: 'document',
      }).success,
    ).toBe(false);
    expect(
      RecordEligibilityCheckRequestSchema.safeParse({
        checkCode: 'academic_entry',
        finding: 'met',
        method: 'post',
        documentId: DOC,
      }).success,
    ).toBe(false);
  });

  it('never accepts an outcome from the caller', () => {
    expect(EvaluateEligibilityRequestSchema.safeParse({}).success).toBe(true);
    expect(EvaluateEligibilityRequestSchema.safeParse({ outcome: 'eligible' }).success).toBe(false);
    expect(
      RecordEligibilityCheckRequestSchema.safeParse({
        checkCode: 'academic_entry',
        finding: 'met',
        method: 'video_call',
        outcome: 'eligible',
      }).success,
    ).toBe(false);
  });

  it('takes reason codes only, each for its own step', () => {
    expect(
      RequestEligibilityExceptionRequestSchema.safeParse({ reasonCode: 'borderline_result' })
        .success,
    ).toBe(true);
    expect(
      RequestEligibilityExceptionRequestSchema.safeParse({ reasonCode: 'Please let them in' })
        .success,
    ).toBe(false);
    expect(
      DecideEligibilityExceptionRequestSchema.safeParse({
        decision: 'approve',
        reasonCode: 'meets_program_intent',
      }).success,
    ).toBe(true);
    expect(
      DecideEligibilityExceptionRequestSchema.safeParse({
        decision: 'approve',
        reasonCode: 'insufficient_evidence',
      }).success,
    ).toBe(false);
    expect(
      DecideEligibilityExceptionRequestSchema.safeParse({
        decision: 'refuse',
        reasonCode: 'does_not_meet_criteria',
      }).success,
    ).toBe(true);
  });

  it('records an identity check with its method, and a reason exactly for a negative result', () => {
    expect(
      ConfirmIdentityRequestSchema.safeParse({ method: 'video_call', result: 'confirmed' }).success,
    ).toBe(true);
    expect(
      ConfirmIdentityRequestSchema.safeParse({
        method: 'document_check',
        result: 'confirmed',
        documentId: DOC,
      }).success,
    ).toBe(true);
    expect(
      ConfirmIdentityRequestSchema.safeParse({ method: 'document_check', result: 'confirmed' })
        .success,
    ).toBe(false);
    expect(
      ConfirmIdentityRequestSchema.safeParse({ method: 'in_person', result: 'not_confirmed' })
        .success,
    ).toBe(false);
    expect(
      ConfirmIdentityRequestSchema.safeParse({
        method: 'in_person',
        result: 'not_confirmed',
        reasonCode: 'document_mismatch',
      }).success,
    ).toBe(true);
  });
});
