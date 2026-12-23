// The input of a person's identity HMAC (Milestone 1 task 25; database
// design D14 "Keyed hashes, not plain hashes"; data model 2.2
// `persons.identity_hmac`; decision log 2026-12-23).
//
// The HMAC itself is computed by the key store (purpose `identity`) with a
// key that never enters the database (threat model PG-10); a plain hash of
// a name and a birth date could be reversed by enumeration. This file only
// builds the normalised text, so two records of one person give the same
// input however the name was typed: Unicode compatibility forms folded,
// accents and other combining marks removed, letters lower-cased, and any
// run of spaces, hyphens, apostrophes or other punctuation made one space.
//
// The pilot form collects no national ID (milestone Decisions 51: identity
// is never a required field), so the input is the name and the date of
// birth. A national ID, once collected, gets its own blind index
// (`person_identifiers.value_hmac`, data model 2.2) rather than joining
// this input, so a record with an ID still matches one without.

/** What the identity HMAC covers. */
export interface IdentityAttributes {
  readonly givenName: string;
  readonly familyName: string;
  /** A civil date `YYYY-MM-DD`. */
  readonly birthDate: string;
}

/** The version of the input format below; a change needs a new version and a re-index. */
export const IDENTITY_INPUT_VERSION = 'v1';

/** Field separator: a control character no normalised name can hold. */
const SEPARATOR = '\u001f';

const CIVIL_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** One name part, normalised for matching (never stored, never logged). */
export function normalizeIdentityName(value: string): string {
  return value
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

function validCivilDate(value: string): boolean {
  const match = CIVIL_DATE.exec(value);
  if (match === null) return false;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
  );
}

/**
 * The normalised HMAC input, or undefined when a part is missing (an empty
 * name after normalisation, or a date that does not exist): such a person
 * is never indexed, so they can never match by accident.
 */
export function identityIndexInput(attributes: IdentityAttributes): string | undefined {
  const given = normalizeIdentityName(attributes.givenName);
  const family = normalizeIdentityName(attributes.familyName);
  if (given === '' || family === '' || !validCivilDate(attributes.birthDate)) return undefined;
  return [IDENTITY_INPUT_VERSION, given, family, attributes.birthDate].join(SEPARATOR);
}
