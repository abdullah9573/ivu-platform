import { createHash, randomBytes } from 'node:crypto';

// The verification reference of an enrolment letter (Milestone 1 task 58;
// CMS-SIS-06, CMS-AWARD-03 as the model). 130 random bits written as 26
// Crockford base32 characters after `IVU-`, in groups a person can read
// out; only the SHA-256 of the normalized form is stored, so the database
// never holds a usable reference and a guess has no practical chance
// (2^130 values). Normalizing forgives case, spaces, hyphens and the
// characters Crockford's alphabet maps (I and L to 1, O to 0).

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
/** Characters of the random part. */
export const REFERENCE_LENGTH = 26;
const PREFIX = 'IVU';

/** A new reference as printed on the letter, for example `IVU-7K2M9-...`. */
export function newLetterReference(random: (size: number) => Buffer = randomBytes): string {
  // 17 bytes give 136 bits; the first 130 make the 26 characters.
  const bytes = random(17);
  let bits = 0n;
  for (const byte of bytes) bits = (bits << 8n) | BigInt(byte);
  bits >>= 6n;
  let body = '';
  for (let index = 0; index < REFERENCE_LENGTH; index += 1) {
    body = ALPHABET[Number(bits & 31n)]! + body;
    bits >>= 5n;
  }
  const groups = body.match(/.{1,5}/g)!;
  return `${PREFIX}-${groups.join('-')}`;
}

/**
 * The canonical form of a reference typed by a person, or undefined when it
 * cannot be one (wrong prefix, length or characters).
 */
export function normalizeLetterReference(input: string): string | undefined {
  const compact = input
    .toUpperCase()
    .replace(/[\s-]+/g, '')
    .replace(/[IL]/g, '1')
    .replace(/O/g, '0');
  // The prefix was mapped too ("IVU" has an I): accept its mapped form.
  const body = compact.startsWith('1VU') ? compact.slice(3) : undefined;
  if (body === undefined || body.length !== REFERENCE_LENGTH) return undefined;
  for (const character of body) {
    if (!ALPHABET.includes(character)) return undefined;
  }
  return `${PREFIX}${body}`;
}

/** The SHA-256 stored for a reference (of its canonical form). */
export function letterReferenceHash(reference: string): Buffer | undefined {
  const canonical = normalizeLetterReference(reference);
  return canonical === undefined
    ? undefined
    : createHash('sha256').update(canonical, 'utf8').digest();
}
