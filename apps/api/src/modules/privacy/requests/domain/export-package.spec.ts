import {
  EXPORT_EXEMPTIONS,
  ExportBuildError,
  buildExportPackage,
  type CollectedSection,
} from './export-package.js';

// The export builder (Milestone 1 task 46 "Done when": an export never
// contains a safeguarding reporter; sensitive and third-party data are
// withheld with a recorded legal exemption; GDPR Art. 15(4)). Fake data only.

const SUBJECT = '019b2a00-0000-7000-8000-00000000a001';
const REPORTER = '019b2a00-0000-7000-8000-00000000a002';
const STAFF = '019b2a00-0000-7000-8000-00000000a003';
const AT = new Date('2027-01-15T10:00:00.000Z');

describe('the export package builder (task 46)', () => {
  it("keeps the subject's own values and withholds a third party's with its exemption", () => {
    const built = buildExportPackage({
      subjectPersonId: SUBJECT,
      generatedAt: AT,
      sections: [
        {
          category: 'identity_profile',
          items: [
            {
              givenName: 'Example',
              familyName: 'Person',
              emergencyContact: { value: 'Other Example Person', class: 'third_party' },
            },
          ],
        },
        {
          category: 'consents',
          items: [
            { purposeCode: 'marketing', capturedBy: { value: STAFF, class: 'third_party' } },
            { purposeCode: 'class_recording', capturedBy: { value: STAFF, class: 'third_party' } },
          ],
        },
      ],
    });

    expect(built.package.sections).toEqual([
      { category: 'identity_profile', items: [{ givenName: 'Example', familyName: 'Person' }] },
      {
        category: 'consents',
        items: [{ purposeCode: 'marketing' }, { purposeCode: 'class_recording' }],
      },
    ]);
    expect(built.redactions).toEqual([
      { category: 'consents', field: 'capturedBy', exemption: 'third_party_rights', count: 2 },
      {
        category: 'identity_profile',
        field: 'emergencyContact',
        exemption: 'third_party_rights',
        count: 1,
      },
    ]);
    expect(built.sections).toEqual([
      { category: 'identity_profile', count: 1 },
      { category: 'consents', count: 2 },
    ]);
    const text = JSON.stringify(built.package);
    expect(text).not.toContain('Other Example Person');
    expect(text).not.toContain(STAFF);
  });

  it('never contains a safeguarding reporter, even one a collector forgot to declare', () => {
    const safeguarding: CollectedSection = {
      category: 'safeguarding_reports',
      items: [
        {
          caseId: '019b2a00-0000-7000-8000-00000000a010',
          concernCode: 'wellbeing',
          // Declared correctly.
          reporterPersonId: { value: REPORTER, class: 'reporter' },
          // Forgotten: the field name alone withholds it.
          reporterName: 'Example Reporter',
          reportedBy: REPORTER,
          // Sensitive case notes, withheld under a named exemption.
          caseNotes: { value: 'Example notes', class: 'withheld', exemption: 'safeguarding_case' },
        },
      ],
    };
    const built = buildExportPackage({
      subjectPersonId: SUBJECT,
      generatedAt: AT,
      sections: [safeguarding],
    });

    const text = JSON.stringify(built.package);
    expect(text).not.toContain(REPORTER);
    expect(text).not.toContain('Example Reporter');
    expect(text).not.toContain('Example notes');
    expect(built.package.sections[0]!.items).toEqual([
      { caseId: '019b2a00-0000-7000-8000-00000000a010', concernCode: 'wellbeing' },
    ]);
    // The record says what was withheld and why, never a value.
    expect(built.redactions).toEqual([
      {
        category: 'safeguarding_reports',
        field: 'caseNotes',
        exemption: 'safeguarding_case',
        count: 1,
      },
      {
        category: 'safeguarding_reports',
        field: 'reportedBy',
        exemption: EXPORT_EXEMPTIONS.reporter,
        count: 1,
      },
      {
        category: 'safeguarding_reports',
        field: 'reporterName',
        exemption: EXPORT_EXEMPTIONS.reporter,
        count: 1,
      },
      {
        category: 'safeguarding_reports',
        field: 'reporterPersonId',
        exemption: EXPORT_EXEMPTIONS.reporter,
        count: 1,
      },
    ]);
    expect(JSON.stringify(built.redactions)).not.toContain(REPORTER);
    // The subject's own copy does not even say a reporter line was withheld.
    expect(built.package.redactions).toEqual([
      {
        category: 'safeguarding_reports',
        field: 'caseNotes',
        exemption: 'safeguarding_case',
        count: 1,
      },
    ]);
  });

  it('withholds a reporter field even when it is declared as the subject’s own', () => {
    const built = buildExportPackage({
      subjectPersonId: SUBJECT,
      generatedAt: AT,
      sections: [
        {
          category: 'safeguarding_reports',
          items: [{ reporterPersonId: { value: REPORTER, class: 'subject' } }],
        },
      ],
    });
    expect(JSON.stringify(built.package)).not.toContain(REPORTER);
  });

  it('refuses a withheld field without an exemption and malformed names', () => {
    expect(() =>
      buildExportPackage({
        subjectPersonId: SUBJECT,
        generatedAt: AT,
        sections: [{ category: 'cases', items: [{ notes: { value: 'x', class: 'withheld' } }] }],
      }),
    ).toThrow(ExportBuildError);
    expect(() =>
      buildExportPackage({
        subjectPersonId: SUBJECT,
        generatedAt: AT,
        sections: [{ category: 'Bad Category', items: [] }],
      }),
    ).toThrow(ExportBuildError);
    expect(() =>
      buildExportPackage({
        subjectPersonId: SUBJECT,
        generatedAt: AT,
        sections: [{ category: 'cases', items: [{ 'bad-field': 'x' }] }],
      }),
    ).toThrow(ExportBuildError);
  });

  it('names the format, the subject and the time', () => {
    const built = buildExportPackage({ subjectPersonId: SUBJECT, generatedAt: AT, sections: [] });
    expect(built.package).toEqual({
      format: 'ivu.privacy-export.v1',
      generatedAt: '2027-01-15T10:00:00.000Z',
      subjectPersonId: SUBJECT,
      sections: [],
      redactions: [],
    });
  });
});
