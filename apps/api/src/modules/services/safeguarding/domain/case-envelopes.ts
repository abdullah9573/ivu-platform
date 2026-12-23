// The envelopes of a safeguarding case (Milestone 1 task 45; database
// design D14, D15; decision log 2026-12-20: "the reporter's identity is
// encrypted and never shown to the subject"). The report text, each note and
// the reporter's person id are encrypted under the case's own data key; the
// reporter is also matched by a keyed HMAC of their person id, so their own
// status read and the per-person limit work without the id in the clear.
// Pure functions: no key store and no database here.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Thrown when a stored envelope does not hold what it should (500, never echoed). */
export class CaseEnvelopeError extends Error {
  override readonly name = 'CaseEnvelopeError';
}

/**
 * The value whose HMAC identifies a reporter (purpose
 * `safeguarding_reporter`): their person id in lower case, the one form a
 * UUID has after normalising.
 */
export function reporterIndexValue(personId: string): string {
  const value = personId.toLowerCase();
  if (!UUID.test(value)) throw new CaseEnvelopeError('services.reporter_invalid');
  return value;
}

/** The plaintext of the reporter envelope: their person id as a small JSON document. */
export function reporterPlaintext(personId: string): Buffer {
  return Buffer.from(JSON.stringify({ personId: reporterIndexValue(personId) }), 'utf8');
}

/** The reporter's person id from a decrypted reporter envelope. */
export function reporterFromPlaintext(plaintext: Buffer): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(plaintext.toString('utf8'));
  } catch {
    throw new CaseEnvelopeError('services.reporter_envelope_invalid');
  }
  const personId =
    typeof parsed === 'object' && parsed !== null
      ? (parsed as { personId?: unknown }).personId
      : undefined;
  if (typeof personId !== 'string' || !UUID.test(personId)) {
    throw new CaseEnvelopeError('services.reporter_envelope_invalid');
  }
  return personId;
}
