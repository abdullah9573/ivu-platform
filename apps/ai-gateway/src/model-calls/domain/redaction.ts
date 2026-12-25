import type { ModelMessage } from '@ivu/contracts';
import { canonicalize, foldCase } from './text-fold.js';

export { foldCase } from './text-fold.js';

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
  // Number patterns use digit look-arounds, not \b, so a number glued to a
  // letter (abc123456789) is still found (commit review of task 17).
  // A Pakistani CNIC (12345-1234567-1) and similar grouped identity numbers.
  [/(?<!\d)\d{5}-\d{7}-\d(?!\d)/g, PLACEHOLDERS.nationalId],
  // An international number (+ or 00 and a country code) before the card
  // rule, which would otherwise take a long one such as 00971 50 1234567.
  [
    /(?:\+|(?<!\d)00)\(?\d{1,4}\)?(?:[ .-]\(?\d{2,8}\)?){1,5}(?!\d)/g,
    PLACEHOLDERS.phone,
    (match) => digitCount(match) >= 9,
  ],
  [/(?<!\d)(?:\d[ -]?){12,18}\d(?!\d)/g, PLACEHOLDERS.card],
  [/(?<!\d)(?:\d{1,3}\.){3}\d{1,3}(?!\d)/g, PLACEHOLDERS.ip],
  // Grouped phone numbers (0300-1234567, +92 300 123 4567, (021) 555-0100):
  // separated groups with 9 digits or more in all (no upper limit:
  // matching too much is the safe side), so a year range such as 1990-2000
  // or a date such as 2026-12-25 (8 digits) stays.
  [
    /(?:\+|(?<!\d)00|(?<!\d))\(?\d{1,4}\)?(?:[ .-]\(?\d{2,8}\)?){1,5}(?!\d)/g,
    PLACEHOLDERS.phone,
    (match) => digitCount(match) >= 9,
  ],
  [/(?<!\d)\d{9,}(?!\d)/g, PLACEHOLDERS.number],
];

/** A private-use character marking a replaced term until all terms are done. */
const TERM_MARK = '\uE000';

/** A text and its fold, changed by the same slices so their indices stay equal. */
interface FoldedText {
  readonly text: string;
  readonly folded: string;
}

/**
 * Replaces every occurrence of one folded term, left to right without
 * overlaps, in both the text and its fold. No regular expression is built
 * from caller input (Semgrep detect-non-literal-regexp; ReDoS).
 */
function replaceTerm(current: FoldedText, needle: string): FoldedText {
  let at = current.folded.indexOf(needle);
  if (at === -1) return current;
  let text = '';
  let folded = '';
  let from = 0;
  for (; at !== -1; at = current.folded.indexOf(needle, from)) {
    text += current.text.slice(from, at) + TERM_MARK;
    folded += current.folded.slice(from, at) + TERM_MARK;
    from = at + needle.length;
  }
  return { text: text + current.text.slice(from), folded: folded + current.folded.slice(from) };
}

/** The pattern pass of one canonical text. */
function applyPatterns(text: string): string {
  let result = text;
  for (const [pattern, placeholder, test] of PATTERNS) {
    result = result.replace(pattern, (match) =>
      test === undefined || test(match) ? placeholder : match,
    );
  }
  return result;
}

/** Shortest word of a several-word term that is also redacted on its own. */
const MIN_PART_LENGTH = 3;

/**
 * The caller's terms ready to match, longest first (so a short term never
 * splits a longer one), folded. Each term is canonicalized and passed
 * through the patterns like the text, so a term with a number in it still
 * matches the text after its pattern pass; each word of a several-word term
 * (3 characters or more) is a term too, so other spacing between the words
 * cannot hide the name (security review of task 17).
 */
function prepareTerms(terms: readonly string[]): string[] {
  const whole = terms
    .map((term) => applyPatterns(canonicalize(term)).trim())
    .filter((term) => term.length >= 2);
  const parts = whole.flatMap((term) =>
    term.split(/\s+/u).filter((part) => part.length >= MIN_PART_LENGTH && !part.startsWith('[')),
  );
  const folded = [...whole, ...parts].map(foldCase);
  return [...new Set(folded)].sort((left, right) => right.length - left.length);
}

/** Replaces the prepared terms; the text is folded once for all of them. */
function redactTerms(text: string, needles: readonly string[]): string {
  if (needles.length === 0) return text;
  const done = needles.reduce(replaceTerm, { text, folded: foldCase(text) });
  // The private-use mark stands in until the end, so a later, shorter term
  // can never match inside the placeholder text of an earlier one.
  return done.text.split(TERM_MARK).join(PLACEHOLDERS.term);
}

/** The patterns, then the prepared terms, on the canonical form of the text. */
function redactPrepared(text: string, needles: readonly string[]): string {
  return redactTerms(applyPatterns(canonicalize(text)), needles);
}

/**
 * Redacts one text: canonicalized (text-fold.ts: NFC, invisible
 * characters, ASCII digits), the patterns first (so a term never splits an
 * email address), then the caller's terms.
 */
export function redactText(text: string, terms: readonly string[] = []): string {
  return redactPrepared(text, prepareTerms(terms));
}

/** Redacts every message, with the terms prepared once; roles and order stay. */
export function redactMessages(
  messages: readonly ModelMessage[],
  terms: readonly string[],
): ModelMessage[] {
  const needles = prepareTerms(terms);
  return messages.map((message) => ({
    role: message.role,
    content: redactPrepared(message.content, needles),
  }));
}
