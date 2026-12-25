import { foldCase, PLACEHOLDERS, redactMessages, redactText } from './redaction.js';

// Redaction before the provider (Milestone 2 task 17 "redaction removes the
// seeded personal data before the provider"). All values are fake.

/**
 * Time budget of the large-input tests (ReDoS guards). A catastrophic or
 * quadratic pattern on these 500,000-character prompts takes minutes, so
 * 5 seconds still catches one, while a slow shared CI runner (1.6 seconds
 * seen on PR #169) no longer fails a linear run.
 */
const TIME_BUDGET_MS = 5_000;

describe('redaction (SRS §19, SEC-11)', () => {
  it('removes seeded contact and identity values', () => {
    const text =
      'Mail amina.test@example.org or call +92 300 123 4567, CNIC 35202-1234567-1, ' +
      'card 4111 1111 1111 1111, IBAN PK36SCBL0000001123456702, from 192.168.10.20, ' +
      'id 000123456789.';
    const redacted = redactText(text);
    for (const value of [
      'amina.test@example.org',
      '300 123 4567',
      '35202-1234567-1',
      '4111 1111 1111 1111',
      'PK36SCBL0000001123456702',
      '192.168.10.20',
      '000123456789',
    ]) {
      expect(redacted).not.toContain(value);
    }
    expect(redacted).toContain(PLACEHOLDERS.email);
    expect(redacted).toContain(PLACEHOLDERS.nationalId);
  });

  it.each(['0300-1234567', '0300 1234567', '+92-300-1234567', '(021) 3456-7890'])(
    'removes the phone number %s',
    (phone) => {
      expect(redactText(`Call me on ${phone} today.`)).toBe(
        `Call me on ${PLACEHOLDERS.phone} today.`,
      );
    },
  );

  it('removes a lower-case IBAN', () => {
    expect(redactText('iban pk36scbl0000001123456702')).toBe(`iban ${PLACEHOLDERS.iban}`);
  });

  it('redacts the largest allowed prompt with 50 terms quickly (ReDoS, one fold per text)', () => {
    const messages = Array.from({ length: 50 }, () => ({
      role: 'user' as const,
      content: 'a\u00E9'.repeat(10_000),
    }));
    const terms = Array.from(
      { length: 50 },
      (_, n) => `Fake Person ${n.toString().padStart(3, '0')}`,
    );
    const started = performance.now();
    redactMessages(messages, terms);
    expect(performance.now() - started).toBeLessThan(TIME_BUDGET_MS);
  });

  it('removes the caller terms case-insensitively, longest first', () => {
    const redacted = redactText('Amina Testcase asked; amina said hi.', [
      'Amina',
      'Amina Testcase',
    ]);
    expect(redacted).toBe('[PERSONAL] asked; [PERSONAL] said hi.');
  });

  it.each([
    ['amina \u0130stanbul', ['Amina'], '[PERSONAL] \u0130stanbul'],
    ['\u0130stanbul trip with AMINA', ['amina'], '\u0130stanbul trip with [PERSONAL]'],
    ['Stra\u00DFe and STRASSE', ['stra\u00DFe'], '[PERSONAL] and STRASSE'],
    [
      '\u039F\u0394\u03A5\u03A3\u03A3\u0395\u03A5\u03A3 wrote',
      ['\u03BF\u03B4\u03C5\u03C3\u03C3\u03B5\u03C5\u03C2'],
      '[PERSONAL] wrote',
    ],
    ['\u00C9LODIE and \u00E9lodie', ['\u00C9lodie'], '[PERSONAL] and [PERSONAL]'],
    ['call \u0130LKER', ['\u0130lker'], 'call [PERSONAL]'],
  ])('matches %j case-insensitively for every input', (text, terms, expected) => {
    expect(redactText(text, terms)).toBe(expected);
  });

  it.each([
    ['\u0130lker', 'ilker'],
    ['\u0130lker', 'ILKER'],
    ['\u0130lker', '\u0131lker'],
    ['ilker', '\u0130lker'],
    ['ILKER', '\u0130lker'],
    ['\u0131lker', '\u0130lker'],
  ])('matches %j against the term %j (dotted and dotless I)', (name, term) => {
    expect(redactText(`Ask ${name} today`, [term])).toBe('Ask [PERSONAL] today');
  });

  it('matches decomposed text with a composed term, and the reverse (NFC)', () => {
    const composed = 'Jos\u00E9';
    const decomposed = 'Jose\u0301';
    expect(redactText(`Hi ${decomposed}!`, [composed])).toBe('Hi [PERSONAL]!');
    expect(redactText(`Hi ${composed}!`, [decomposed])).toBe('Hi [PERSONAL]!');
  });

  it.each([
    ['i\u0307lker (combining dot)', 'i\u0307lker', '\u0130lker'],
    ['\u0130LKER, lower-cased term', '\u0130LKER', 'i\u0307lker'],
  ])('matches %s (security review finding 1)', (_label, name, term) => {
    expect(redactText(`Ask ${name} today`, [term])).toBe('Ask [PERSONAL] today');
  });

  it.each([
    ['a line break', 'Amina\nTestcase'],
    ['two spaces', 'Amina  Testcase'],
    ['a no-break space', 'Amina\u00A0Testcase'],
    ['a narrow no-break space', 'Amina\u202FTestcase'],
    ['a soft hyphen inside', 'Ami\u00ADna Test\u200Bcase'],
  ])('redacts a name split by %s (finding 2)', (_label, text) => {
    expect(redactText(`I am ${text}.`, ['Amina Testcase'])).not.toMatch(/Amina|Testcase/u);
  });

  it('matches typographic apostrophes and dashes (finding 2)', () => {
    expect(redactText('From O\u2019Brien-Smith', ["O'Brien\u2010Smith"])).toBe('From [PERSONAL]');
  });

  it.each([
    ['Arabic yeh for Urdu yeh', '\u0639\u0644\u064A', '\u0639\u0644\u06CC'],
    ['a tatweel inside', '\u0639\u0640\u0644\u06CC', '\u0639\u0644\u06CC'],
    ['Arabic kaf for Urdu kaf', '\u0643\u0631\u06CC\u0645', '\u06A9\u0631\u06CC\u0645'],
    ['full-width letters', '\uFF21\uFF4D\uFF49\uFF4E\uFF41', 'Amina'],
  ])('matches %s (finding 3)', (_label, text, term) => {
    expect(redactText(`x ${text} y`, [term])).toBe('x [PERSONAL] y');
  });

  it.each([
    ['Urdu digits', '\u06F0\u06F3\u06F0\u06F0-\u06F1\u06F2\u06F3\u06F4\u06F5\u06F6\u06F7'],
    [
      'Arabic-Indic digits',
      '\u0663\u0665\u0662\u0660\u0662-\u0661\u0662\u0663\u0664\u0665\u0666\u0667-\u0661',
    ],
    [
      'full-width digits',
      '\uFF14\uFF11\uFF11\uFF11 \uFF11\uFF11\uFF11\uFF11 \uFF11\uFF11\uFF11\uFF11 \uFF11\uFF11\uFF11\uFF11',
    ],
  ])('redacts a number in %s (finding 4)', (_label, number) => {
    const redacted = redactText(`number ${number} end`);
    expect(redacted).not.toMatch(/\p{Nd}/u);
  });

  it('redacts a term that holds a number pattern whole (finding 5)', () => {
    expect(redactText('Ali 123456789012 called', ['Ali 123456789012'])).toBe('[PERSONAL] called');
  });

  it.each([
    ['a zero-width space before the combining dot', 'I\u200B\u0307lker', '\u0130lker'],
    ['a zero-width joiner before an accent', 'Jose\u200D\u0301', 'Jos\u00E9'],
    ['alef with hamza above', '\u0623\u062D\u0645\u062F', '\u0627\u062D\u0645\u062F'],
    ['alef with madda', '\u0622\u0635\u0641', '\u0627\u0635\u0641'],
  ])('matches across %s (re-review)', (_label, text, term) => {
    expect(redactText(`x ${text} y`, [term])).toBe('x [PERSONAL] y');
  });

  it('turns many styled digits into ASCII quickly (cached digit values)', () => {
    const messages = Array.from({ length: 50 }, () => ({
      role: 'user' as const,
      content: '\u{1D7FF}'.repeat(10_000),
    }));
    const started = performance.now();
    redactMessages(messages, []);
    expect(performance.now() - started).toBeLessThan(TIME_BUDGET_MS);
  });

  it.each([
    ['a number glued to letters', 'ref abc123456789xyz', '123456789'],
    ['a number split by an invisible mark', 'card 4111\u200B1111\u200B1111\u200B1111', '1111'],
    ['a CNIC after a letter', 'idA35202-1234567-1', '35202'],
  ])('redacts %s (digit look-arounds)', (_label, text, leaked) => {
    expect(redactText(text)).not.toContain(leaked);
  });

  it.each([
    ['LRM', '\u200E'],
    ['RLM', '\u200F'],
    ['ALM', '\u061C'],
    ['an isolate', '\u2066'],
    ['a variation selector', '\uFE0F'],
  ])('ignores %s inside a name', (_label, mark) => {
    expect(redactText(`x Ami${mark}na y`, ['Amina'])).toBe('x [PERSONAL] y');
  });

  it.each([
    ['a non-breaking hyphen', '0300\u20111234567'],
    ['an en dash', '0300\u20131234567'],
    ['no-break spaces', '+92\u00A0300\u00A0123\u00A04567'],
    ['narrow no-break spaces', '+92\u202F300\u202F123\u202F4567'],
  ])('redacts a phone number written with %s', (_label, phone) => {
    expect(redactText(`call ${phone} now`)).toBe('call [PHONE] now');
  });

  it.each([
    '00354 555 1234',
    '00974.3312.3456',
    '00971 50 1234567',
    '00123 (021) 3456-7890',
    '00123 0300.123.4567',
  ])('redacts the international number %s with its 00 prefix', (phone) => {
    expect(redactText(phone)).toBe('[PHONE]');
  });

  it('redacts an email written with full-width punctuation', () => {
    expect(redactText('mail amina.test\uFF20example.org')).toBe('mail [EMAIL]');
  });

  it('keeps every position when folding, for any text', () => {
    for (const text of ['amina \u0130stanbul', '\u1E9E\u0130\u03C2\uD83D\uDE00x', 'abc']) {
      expect(foldCase(text)).toHaveLength(text.length);
    }
  });

  it('never matches a term inside the placeholder of another', () => {
    expect(redactText('Amina Testcase here', ['Amina Testcase', 'personal'])).toBe(
      '[PERSONAL] here',
    );
  });

  it('treats a term as a literal, never as a pattern', () => {
    expect(redactText('a.b and axb', ['a.b'])).toBe('[PERSONAL] and axb');
  });

  it('keeps ordinary learning text', () => {
    const text =
      'In 2026, pi is about 3.14159 and 12 + 30 = 42. Read chapter 7 on the years 1990-2000, due 2026-12-25.';
    expect(redactText(text)).toBe(text);
  });

  it('keeps roles and order of messages', () => {
    const messages = [
      { role: 'system', content: 'Be kind.' },
      { role: 'user', content: 'I am Amina, amina.test@example.org' },
    ] as const;
    expect(redactMessages(messages, ['Amina'])).toEqual([
      { role: 'system', content: 'Be kind.' },
      { role: 'user', content: 'I am [PERSONAL], [EMAIL]' },
    ]);
  });
});
