import { PLACEHOLDERS, redactMessages, redactText } from './redaction.js';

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
