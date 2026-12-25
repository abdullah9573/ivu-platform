import { foldCase, PLACEHOLDERS, redactMessages, redactText } from './redaction.js';

// Redaction before the provider (Milestone 2 task 17 "redaction removes the
// seeded personal data before the provider"). All values are fake.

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

  it('redacts the largest allowed prompt in linear time (ReDoS)', () => {
    const messages = Array.from({ length: 50 }, () => ({
      role: 'user' as const,
      content: 'a'.repeat(20_000),
    }));
    const started = performance.now();
    redactMessages(messages, ['Amina Testcase']);
    expect(performance.now() - started).toBeLessThan(500);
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
