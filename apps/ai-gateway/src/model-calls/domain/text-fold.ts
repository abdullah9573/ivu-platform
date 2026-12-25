// Text canonicalization and the matching fold for redaction (Milestone 2
// task 17; commit and security reviews). Two steps:
// - canonicalize() rewrites a text before any matching, for the text and
//   the caller's terms alike: invisible characters removed, NFC, a dotted i
//   written with U+0307 made a plain i, every decimal digit, full-width
//   form, space separator and dash made ASCII, NFC again; the patterns then
//   see plain ASCII punctuation. It may change lengths; the result is what the provider receives.
// - foldCase() maps a canonical text to its matching form, one UTF-16 unit
//   for one unit, so an index found in the fold is the same index in the
//   text. It folds letter case, compatibility forms (full-width letters),
//   Turkish I, Greek final sigma, Urdu and Arabic letter variants,
//   whitespace, apostrophes and dashes. Matching too much is the safe side.
// Known limits: Arabic vowel marks (harakat) inside a name still stop a
// match, because stripping them would damage Arabic learning content; styled
// mathematical letters are not folded, because NFKC would change their
// length.

/**
 * Characters that never carry meaning inside a name or a number: every
 * default-ignorable code point (soft hyphen, zero-width characters, word
 * joiner, byte-order mark, variation selectors ...), every bidirectional
 * control (LRM, RLM, ALM, embeddings, isolates) and the Arabic tatweel.
 */
const IGNORABLE = /[\p{Default_Ignorable_Code_Point}\p{Bidi_Control}\u0640]/gu;

/** Space separators (no-break and narrow spaces ...): made a plain space. */
const SPACE_SEPARATOR = /\p{Zs}/gu;

/** Dash punctuation (non-breaking hyphen, en and em dashes ...) and the minus sign: made '-'. */
const DASH = /[\p{Pd}\u2212]/gu;

/** Full-width ASCII forms (U+FF01 to U+FF5E): made ASCII. */
const FULL_WIDTH = /[\uFF01-\uFF5E]/g;

/** A dotted i written as two code points (a capital one only when NFC left it apart). */
const DOTTED_I = /[iI]\u0307/g;

/** Any decimal digit of any script. */
const DECIMAL_DIGIT = /\p{Nd}/gu;

/** The ASCII digit of each non-ASCII decimal digit, worked out once per code point. */
const DIGIT_VALUES = new Map<number, string>();

/** The ASCII digit of a decimal digit: its place in its run of decimal digits. */
function asciiDigit(char: string): string {
  const point = char.codePointAt(0)!;
  const known = DIGIT_VALUES.get(point);
  if (known !== undefined) return known;
  let start = point;
  // Decimal digits come in contiguous runs of 0-9 (a Unicode stability
  // rule); several runs may follow each other, so count from the span start.
  // Cached, so each of the few hundred digits costs this walk once.
  while (start > 0 && /\p{Nd}/u.test(String.fromCodePoint(start - 1))) start -= 1;
  const value = String((point - start) % 10);
  DIGIT_VALUES.set(point, value);
  return value;
}

/**
 * The canonical form of a text, for matching and for the provider. The
 * invisible characters go first, so NFC can compose what they separated;
 * NFC runs again at the end for the same reason after the dotted-i fix.
 */
export function canonicalize(text: string): string {
  return text
    .replace(IGNORABLE, '')
    .normalize('NFC')
    .replace(DOTTED_I, 'i')
    .replace(DECIMAL_DIGIT, (digit) =>
      digit.length === 1 && digit <= '9' ? digit : asciiDigit(digit),
    )
    .replace(FULL_WIDTH, (char) => String.fromCharCode(char.charCodeAt(0) - 0xfee0))
    .replace(SPACE_SEPARATOR, ' ')
    .replace(DASH, '-')
    .normalize('NFC');
}

/** One-unit folds that lower-casing alone does not make. */
const SPECIAL_FOLDS: Readonly<Record<string, string>> = {
  '\u0130': 'i', // dotted capital I
  '\u0131': 'i', // dotless i
  '\u03C2': '\u03C3', // final sigma
  '\u2018': "'",
  '\u2019': "'",
  '\u02BC': "'",
  '\u2010': '-',
  '\u2011': '-',
  '\u2012': '-',
  '\u2013': '-',
  '\u2014': '-',
  '\u2015': '-',
  '\u2212': '-',
  // Urdu and Arabic keyboards write the same names with different letters.
  '\u064A': '\u06CC', // yeh
  '\u0649': '\u06CC', // alef maksura
  '\u0643': '\u06A9', // kaf
  '\u0647': '\u06C1', // heh
  '\u06BE': '\u06C1', // heh doachashmee
  '\u0622': '\u0627', // alef with madda
  '\u0623': '\u0627', // alef with hamza above
  '\u0625': '\u0627', // alef with hamza below
  '\u0671': '\u0627', // alef wasla
};

/** True for plain ASCII, whose lower case never changes a length. */
function isAscii(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) > 0x7f) return false;
  }
  return true;
}

/** The fold of one code point, or the code point itself when a fold would change its length. */
function foldChar(char: string): string {
  const special = SPECIAL_FOLDS[char];
  if (special !== undefined) return special;
  if (/\s/u.test(char)) return ' ';
  const compatible = char.normalize('NFKC');
  const base = compatible.length === char.length ? compatible : char;
  const lower = base.toLowerCase();
  const folded = lower.length === char.length ? lower : base;
  return SPECIAL_FOLDS[folded] ?? folded;
}

/**
 * The length-preserving matching form of a canonical text: every position
 * keeps its UTF-16 length, so indices in the fold are indices in the text.
 */
export function foldCase(text: string): string {
  if (isAscii(text)) return text.toLowerCase().replace(/\s/g, ' ');
  let folded = '';
  for (const char of text) folded += foldChar(char);
  return folded;
}
