import {
  allowedApplicantActions,
  applicantGateCode,
  birthDateInFuture,
  isUnderMinimumAge,
  missingForSubmission,
  purposeForKind,
  utcDate,
} from './application-rules.js';

const COMPLETE = {
  countryOfResidence: 'XA',
  birthDate: '2000-01-01',
  highestQualification: 'Example diploma',
  alternativeVerification: null,
} as const;

describe('application rules (M1-24)', () => {
  it('names every missing piece of an empty draft (CMS-ADM-02)', () => {
    expect(
      missingForSubmission({ answers: null, privacyNoticeAccepted: false, documentKinds: [] }).map(
        (field) => field.path,
      ),
    ).toEqual([
      'formAnswers.countryOfResidence',
      'formAnswers.birthDate',
      'formAnswers.highestQualification',
      'privacyNotice',
      'documents.transcript',
    ]);
  });

  it('finds nothing missing in a complete draft with a transcript', () => {
    expect(
      missingForSubmission({
        answers: COMPLETE,
        privacyNoticeAccepted: true,
        documentKinds: ['transcript', 'id'],
      }),
    ).toEqual([]);
  });

  it('accepts the accessible alternative instead of an uploaded transcript (CMS-ADM-02)', () => {
    expect(
      missingForSubmission({
        answers: { ...COMPLETE, alternativeVerification: 'video_call' },
        privacyNoticeAccepted: true,
        documentKinds: [],
      }),
    ).toEqual([]);
  });

  it('never requires an identity upload: staff confirm identity (Decisions 51)', () => {
    const missing = missingForSubmission({
      answers: COMPLETE,
      privacyNoticeAccepted: true,
      documentKinds: ['transcript'],
    });
    expect(missing.some((field) => field.path.includes('id'))).toBe(false);
  });

  it('refuses applicants under 18 and admits them from their 18th birthday (Q-18)', () => {
    expect(isUnderMinimumAge('2008-06-15', '2026-06-14')).toBe(true);
    expect(isUnderMinimumAge('2008-06-15', '2026-06-15')).toBe(false);
    expect(isUnderMinimumAge('2008-02-29', '2026-02-28')).toBe(true);
    expect(isUnderMinimumAge('2008-02-29', '2026-03-01')).toBe(false);
  });

  it('refuses a birth date in the future and reads dates in UTC', () => {
    expect(birthDateInFuture('2030-01-01', '2026-12-23')).toBe(true);
    expect(birthDateInFuture('2026-12-23', '2026-12-23')).toBe(false);
    expect(utcDate(new Date('2026-12-23T23:30:00-05:00'))).toBe('2026-12-24');
  });

  it('demands the identity purpose for an id and the evidence purpose for the rest (Decisions 51)', () => {
    expect(purposeForKind('id')).toBe('admissions.identity_document');
    expect(purposeForKind('transcript')).toBe('admissions.evidence');
    expect(purposeForKind('english_test')).toBe('admissions.evidence');
    expect(purposeForKind('other')).toBe('admissions.evidence');
  });

  it('offers submit only after the privacy notice and withdraw only before a decision', () => {
    expect(allowedApplicantActions('draft', false)).toEqual([
      'edit',
      'accept_privacy_notice',
      'withdraw',
    ]);
    expect(allowedApplicantActions('draft', true)).toContain('submit');
    expect(allowedApplicantActions('submitted', true)).toEqual(['withdraw']);
    // A live offer is answered, not withdrawn; an ended one may be (task 27).
    expect(allowedApplicantActions('offer_made', true, true)).toEqual([]);
    expect(allowedApplicantActions('offer_made', true, false)).toEqual(['withdraw']);
    expect(allowedApplicantActions('withdrawn', true)).toEqual([]);
  });

  it('shows the applicant a coarse gate refusal, never the gate code (task 15 N3)', () => {
    expect(applicantGateCode('compliance.country_not_approved')).toBe(
      'admissions.country_not_open',
    );
    expect(applicantGateCode('compliance.program_not_authorized')).toBe(
      'admissions.program_not_open',
    );
    expect(applicantGateCode('core.tenant_suspended')).toBe('admissions.franchise_not_open');
    expect(applicantGateCode('franchise.agreement_missing')).toBe('admissions.franchise_not_open');
  });
});
