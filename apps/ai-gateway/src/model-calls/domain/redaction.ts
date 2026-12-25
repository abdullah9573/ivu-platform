import type { ModelMessage } from '@ivu/contracts';

// Personal-data redaction before the provider (SRS §19 "model gateway with
// ... redaction"; SEC-11; Milestone 2 task 17). Two layers:
// - patterns for values no caller should send: email addresses, phone and
//   card numbers, national identity numbers, IBANs, IP addresses and long
//   digit runs;
// - the caller's own terms: values it knows are personal (a name, say),
//   matched case-insensitively, longest first.
// It replaces values with fixed placeholders and keeps no map back: the
// provider, the stored prompt and the traces never see the originals.
// Pattern redaction is a safety net, not a guarantee; callers still send
// only what the task needs (data minimisation, SRS §18).

/** Placeholders, each naming only the kind of value removed. */
export const PLACEHOLDERS = {
  term: '[PERSONAL]',
  email: '[EMAIL]',
  iban: '[IBAN]',
  nationalId: '[ID_NUMBER]',
  card: '[CARD]',
  phone: '[PHONE]',
  ip: '[IP]',
  number: '[NUMBER]',
} as const;

/** Digits in a match. */
function digitCount(value: string): number {
  return value.replace(/\D/g, '').length;
}

/**
 * Pattern rules in the order they run; earlier, more specific rules win. A
 * rule with a test replaces a match only when the test passes.
 */
const PATTERNS: readonly (readonly [RegExp, string, ((match: string) => boolean)?])[] = [
  // Every part is bounded and the start is anchored by a look-behind, so a
  // long text without an `@` costs linear time (ReDoS, CWE-1333; security
  // review of task 17).
  [
    /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){0,8}\.[A-Za-z]{2,24}/g,
    PLACEHOLDERS.email,
  ],
  [/\b[A-Z]{2}\d{2}(?:[ ]?[A-Z0-9]{4}){2,7}(?:[ ]?[A-Z0-9]{1,4})?\b/gi, PLACEHOLDERS.iban],
  // A Pakistani CNIC (12345-1234567-1) and similar grouped identity numbers.
  [/\b\d{5}-\d{7}-\d\b/g, PLACEHOLDERS.nationalId],
  [/\b(?:\d[ -]?){12,18}\d\b/g, PLACEHOLDERS.card],
  [/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, PLACEHOLDERS.ip],
  // Grouped phone numbers (0300-1234567, +92 300 123 4567, (021) 555-0100):
  // separated groups with 9 to 15 digits in all, so a year range such as
  // 1990-2000 or a date such as 2026-12-25 (8 digits) stays.
  [
    /(?:\+|\b00)?\(?\d{1,4}\)?(?:[ .-]\(?\d{2,8}\)?){1,5}\b/g,
    PLACEHOLDERS.phone,
    (match) => digitCount(match) >= 9 && digitCount(match) <= 15,
  ],
  [/\b\d{9,}\b/g, PLACEHOLDERS.number],
];

/** A private-use character marking a replaced term until all terms are done. */
const TERM_MARK = '\uE000';

/**
 * A length-preserving case fold: each code point becomes its lower-case
 * form when that has the same UTF-16 length, else stays as it is (for
 * example U+0130, whose lower case has two code points), and the final
 * sigma folds to sigma. Because every position keeps its length, an index
 * found in the folded text is the same index in the original, for every
 * input: matching never falls back to case-sensitive search (commit review
 * of task 17: a fallback let a name slip through).
 */
export function foldCase(text: string): string {
  let folded = '';
  for (const char of text) {
    if (char === '\u03C2') {
      folded += '\u03C3';
      continue;
    }
    const lower = char.toLowerCase();
    folded += lower.length === char.length ? lower : char;
  }
  return folded;
}

/**
 * Replaces every case-insensitive occurrence of one literal term in the
 * text, given the text's fold, scanning left to right without overlaps. No
 * regular expression is built from caller input (Semgrep
 * detect-non-literal-regexp; ReDoS).
 */
function replaceTerm(text: string, term: string): string {
  const haystack = foldCase(text);
  const needle = foldCase(term);
  let result = '';
  let from = 0;
  for (let at = haystack.indexOf(needle); at !== -1; at = haystack.indexOf(needle, from)) {
    result += text.slice(from, at) + TERM_MARK;
    from = at + needle.length;
  }
  return result + text.slice(from);
}

/** Replaces the caller's terms, longest first, so a short term never splits a longer one. */
function redactTerms(text: string, terms: readonly string[]): string {
  const ordered = [
    ...new Set(terms.map((term) => term.trim()).filter((term) => term.length >= 2)),
  ].sort((left, right) => right.length - left.length);
  // A private-use mark stands in until the end, so a later, shorter term can
  // never match inside the placeholder text of an earlier one.
  return ordered.reduce(replaceTerm, text).split(TERM_MARK).join(PLACEHOLDERS.term);
}

/**
 * Redacts one text: the patterns first (so a term never splits an email
 * address), then the caller's terms.
 */
export function redactText(text: string, terms: readonly string[] = []): string {
  let result = text;
  for (const [pattern, placeholder, test] of PATTERNS) {
    result = result.replace(pattern, (match) =>
      test === undefined || test(match) ? placeholder : match,
    );
  }
  return redactTerms(result, terms);
}

/** Redacts every message; roles and order stay as they were. */
export function redactMessages(
  messages: readonly ModelMessage[],
  terms: readonly string[],
): ModelMessage[] {
  return messages.map((message) => ({
    role: message.role,
    content: redactText(message.content, terms),
  }));
}
