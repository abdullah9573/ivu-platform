import { createHash } from 'node:crypto';
import type { LetterFacts } from '@ivu/contracts';
import { LETTER_FACTS_VERSION, letterFactsDigest, letterFactsText } from './letter-facts.js';
import { LetterRenderError, letterLines, renderLetterPdf } from './letter-pdf.js';
import {
  REFERENCE_LENGTH,
  letterReferenceHash,
  newLetterReference,
  normalizeLetterReference,
} from './letter-reference.js';

// Enrolment letter rules that need no database (Milestone 1 task 58;
// CMS-SIS-06, CMS-AWARD-03): the reference, the canonical facts and the
// document. Values are fake.

const FACTS: LetterFacts = {
  studentNumber: 'S123456789',
  programCode: 'EX-CERT',
  programName: 'Example Certificate in Data',
  programVersionNo: 2,
  qualificationLevel: 'ce',
  awardingBody: 'Imperial Virtual University',
  deliveryMode: 'online',
  startedOn: '2099-09-01',
  durationMonths: 12,
  issuedOn: '2099-09-15',
};
const LETTER = '019b2a05-0000-7000-8000-000000000001';

describe('enrolment letter rules (M1-58, CMS-SIS-06)', () => {
  it('makes references of 130 random bits in readable groups', () => {
    const reference = newLetterReference();
    expect(reference).toMatch(/^IVU-([0-9A-HJKMNP-TV-Z]{5}-){5}[0-9A-HJKMNP-TV-Z]$/);
    expect(reference.replace(/^IVU-|-/g, '')).toHaveLength(REFERENCE_LENGTH);
    expect(newLetterReference()).not.toBe(reference);
    // All-zero and all-one random bytes stay inside the alphabet.
    expect(newLetterReference(() => Buffer.alloc(17, 0))).toBe(
      'IVU-00000-00000-00000-00000-00000-0',
    );
    expect(newLetterReference(() => Buffer.alloc(17, 0xff))).toMatch(/^IVU-ZZZZZ-/);
  });

  it('forgives case, spaces, hyphens and look-alike characters, and nothing else', () => {
    const reference = newLetterReference();
    const typed = ` ${reference.toLowerCase().replaceAll('-', ' ')} `;
    expect(normalizeLetterReference(typed)).toBe(normalizeLetterReference(reference));
    expect(normalizeLetterReference('IVU-0O1IL-00000-00000-00000-00000-0')).toBe(
      `IVU00111${'0'.repeat(21)}`,
    );
    expect(normalizeLetterReference('ABC-00000-00000-00000-00000-00000-0')).toBeUndefined();
    expect(normalizeLetterReference('IVU-00000-00000-00000-00000-00000')).toBeUndefined();
    expect(normalizeLetterReference('IVU-00000-00000-00000-00000-00000-U')).toBeUndefined();
    expect(letterReferenceHash(typed)).toEqual(letterReferenceHash(reference));
    expect(letterReferenceHash('not a reference')).toBeUndefined();
  });

  it('hashes the facts in the canonical form the database hashes', () => {
    expect(letterFactsText(LETTER, FACTS)).toBe(
      [
        LETTER_FACTS_VERSION,
        LETTER,
        'S123456789',
        'EX-CERT',
        'Example Certificate in Data',
        '2',
        'ce',
        'Imperial Virtual University',
        'online',
        '2099-09-01',
        '12',
        '2099-09-15',
      ].join('\n'),
    );
    expect(letterFactsDigest(LETTER, FACTS)).toEqual(
      createHash('sha256').update(letterFactsText(LETTER, FACTS), 'utf8').digest(),
    );
    expect(letterFactsDigest(LETTER, { ...FACTS, startedOn: '2099-09-02' })).not.toEqual(
      letterFactsDigest(LETTER, FACTS),
    );
  });

  it('states the facts and the awarding body word for word, and no accreditation claim', () => {
    const content = {
      facts: FACTS,
      givenName: 'Example',
      familyName: 'Student',
      reference: 'IVU-00000-00000-00000-00000-00000-0',
    };
    const text = letterLines(content)
      .map((line) => line.text)
      .join('\n');
    expect(text).toContain('Awarding body: Imperial Virtual University');
    expect(text).toContain('Student number: S123456789');
    expect(text).toContain('Start date: 2099-09-01');
    expect(text).toContain('Verification reference: IVU-00000-00000-00000-00000-00000-0');
    expect(text).not.toMatch(/accredited|recognised by|recognized by/i);
    const pdf = renderLetterPdf(content);
    expect(pdf.subarray(0, 5).toString('latin1')).toBe('%PDF-');
    expect(pdf.subarray(-6).toString('latin1')).toBe('%%EOF\n');
    expect(pdf.toString('latin1')).toContain('(Awarding body: Imperial Virtual University) Tj');
    // The same facts give the same bytes.
    expect(renderLetterPdf(content).equals(pdf)).toBe(true);
  });

  it('escapes PDF syntax and refuses characters the standard font cannot print', () => {
    const base = {
      facts: { ...FACTS, programName: 'Data (Applied) \\ Examples' },
      givenName: 'Zo\u00eb',
      familyName: 'M\u00fcller',
      reference: 'IVU-00000-00000-00000-00000-00000-0',
    };
    const pdf = renderLetterPdf(base).toString('latin1');
    expect(pdf).toContain('(Programme: Data \\(Applied\\) \\\\ Examples) Tj');
    expect(pdf).toContain('(Zo\u00eb M\u00fcller) Tj');
    expect(() => renderLetterPdf({ ...base, givenName: '\u0639\u0644\u06cc' })).toThrow(
      LetterRenderError,
    );
  });
});
