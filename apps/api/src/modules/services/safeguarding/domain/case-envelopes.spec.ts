import {
  CaseEnvelopeError,
  reporterFromPlaintext,
  reporterIndexValue,
  reporterPlaintext,
} from './case-envelopes.js';

// The reporter envelope and HMAC input of a safeguarding case (Milestone 1
// task 45): one normal form per person, and a stored envelope that does not
// hold exactly one person id is refused, never shown.

const PERSON = '019b2a00-0000-7000-8000-00000000abcd';

describe('safeguarding case envelopes (Milestone 1 task 45)', () => {
  it('hashes one form of a person id, whatever its case', () => {
    expect(reporterIndexValue(PERSON.toUpperCase())).toBe(PERSON);
    expect(() => reporterIndexValue('not-a-person')).toThrow(CaseEnvelopeError);
  });

  it('round-trips the reporter through its plaintext', () => {
    expect(reporterFromPlaintext(reporterPlaintext(PERSON))).toBe(PERSON);
  });

  it('refuses a reporter envelope that does not hold one person id', () => {
    for (const text of ['', 'null', '{}', '{"personId":"x"}', '[1]']) {
      expect(() => reporterFromPlaintext(Buffer.from(text, 'utf8'))).toThrow(CaseEnvelopeError);
    }
  });
});
