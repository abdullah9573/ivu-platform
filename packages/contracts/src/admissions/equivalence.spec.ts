import {
  CreateCreditTransferRequestSchema,
  DecideCreditTransferRequestSchema,
} from './equivalence.js';

// The request shapes of the equivalence workflow (Milestone 1 task 56;
// CMS-ADM-06, HEF-02). The database checks the same rules again.

const COURSE = '019b2a01-0000-7000-8000-000000000302';
const DOCUMENT = '019b2a01-0000-7000-8000-00000000f001';
const MAPPING = '019b2a01-0000-7000-8000-000000000611';

describe('CreateCreditTransferRequestSchema', () => {
  const transfer = {
    kind: 'transfer_credit',
    targetCourseVersionId: COURSE,
    sourceInstitution: 'Example Foreign College',
    sourceCourseCode: 'FC-101',
    sourceCreditsX100: 300,
    sourceCreditType: 'us_semester_hour',
    method: 'document',
    documentId: DOCUMENT,
  };

  it('accepts a transfer with its course, credits and evidence document', () => {
    expect(CreateCreditTransferRequestSchema.parse(transfer)).toMatchObject({
      sourceCourseTitle: null,
      documentId: DOCUMENT,
    });
  });

  it('accepts prior learning with only where it was learned, by video call', () => {
    expect(
      CreateCreditTransferRequestSchema.safeParse({
        kind: 'prior_learning',
        targetCourseVersionId: COURSE,
        sourceInstitution: 'Example Employer',
        method: 'video_call',
      }).success,
    ).toBe(true);
  });

  it('refuses a transfer without its credits and prior learning with a course', () => {
    expect(
      CreateCreditTransferRequestSchema.safeParse({ ...transfer, sourceCreditsX100: null }).success,
    ).toBe(false);
    expect(
      CreateCreditTransferRequestSchema.safeParse({
        kind: 'prior_learning',
        targetCourseVersionId: COURSE,
        sourceInstitution: 'Example Employer',
        sourceCourseCode: 'FC-101',
        method: 'post',
      }).success,
    ).toBe(false);
  });

  it('pairs the document with the document method and refuses control characters', () => {
    expect(
      CreateCreditTransferRequestSchema.safeParse({ ...transfer, documentId: null }).success,
    ).toBe(false);
    expect(
      CreateCreditTransferRequestSchema.safeParse({ ...transfer, method: 'post' }).success,
    ).toBe(false);
    expect(
      CreateCreditTransferRequestSchema.safeParse({
        ...transfer,
        sourceInstitution: 'Example\u0007College',
      }).success,
    ).toBe(false);
    expect(
      CreateCreditTransferRequestSchema.safeParse({
        ...transfer,
        sourceInstitution: 'Example\u200bForeign College',
      }).success,
    ).toBe(false);
    // One canonical spelling: no no-break space, no decomposed accent, no
    // double or edge spaces (push review of PR #109).
    for (const sourceInstitution of [
      '\u00a0Example College',
      'Example Cafe\u0301 College',
      'Example  College',
      'Example College ',
      'Example Colle\u034fge',
      'Example College\ufe0f',
    ]) {
      expect(
        CreateCreditTransferRequestSchema.safeParse({ ...transfer, sourceInstitution }).success,
      ).toBe(false);
    }
    expect(
      CreateCreditTransferRequestSchema.safeParse({
        ...transfer,
        sourceInstitution: 'Example Caf\u00e9 College',
      }).success,
    ).toBe(true);
  });

  it('never takes a foreign credential: task 26 findings route those', () => {
    expect(
      CreateCreditTransferRequestSchema.safeParse({ ...transfer, kind: 'foreign_credential' })
        .success,
    ).toBe(false);
  });
});

describe('DecideCreditTransferRequestSchema', () => {
  it('names a mapping exactly for a mapped approval', () => {
    expect(
      DecideCreditTransferRequestSchema.safeParse({
        decision: 'approve',
        reasonCode: 'mapping_applies',
        mappingId: MAPPING,
      }).success,
    ).toBe(true);
    expect(
      DecideCreditTransferRequestSchema.safeParse({
        decision: 'approve',
        reasonCode: 'mapping_applies',
      }).success,
    ).toBe(false);
    expect(
      DecideCreditTransferRequestSchema.safeParse({
        decision: 'approve',
        reasonCode: 'assessed_equivalent',
        mappingId: MAPPING,
      }).success,
    ).toBe(false);
  });

  it('refuses only with a refusal reason', () => {
    expect(
      DecideCreditTransferRequestSchema.safeParse({
        decision: 'refuse',
        reasonCode: 'not_equivalent',
      }).success,
    ).toBe(true);
    expect(
      DecideCreditTransferRequestSchema.safeParse({
        decision: 'refuse',
        reasonCode: 'equivalent_qualification',
      }).success,
    ).toBe(false);
  });
});
