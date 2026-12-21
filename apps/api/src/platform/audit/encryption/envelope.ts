// The ciphertext envelope for encrypted audit columns (database design D12,
// D14; threat model AUD-5). Encrypted `details`, `src_ip_enc` and
// `user_agent_enc` must hold this envelope; CHECK constraints on
// audit.events refuse anything else, so plaintext with a made-up key id
// cannot be stored:
//
//   bytes 0-3   header: 'IVE' and format version 0x01
//   bytes 4-15  nonce (12 bytes)
//   bytes 16-   ciphertext followed by the 16-byte authentication tag
//
// Key ids carry the key store's fixed prefixes: `dek:` for a person's data
// key (crypto-shredding covers the details, D14) and `ctx:` for the monthly
// security-context key (source IP and user agent, destroyed after 13 months).
//
// `Ciphertext` is a branded type: only a key store implementation creates
// one, through createCiphertextFromKeyStore(). The personal-data key store
// port (platform/key-store, task 12) extends AuditKeyStore; its KMS-backed
// implementation comes with Milestone 1 task 14. Locally and in tests,
// testing/fake-key-store.ts and platform/key-store/testing are the fakes.

export const ENVELOPE_HEADER: Buffer = Buffer.from([0x49, 0x56, 0x45, 0x01]);
export const ENVELOPE_NONCE_BYTES = 12;
export const ENVELOPE_TAG_BYTES = 16;
export const ENVELOPE_MIN_BYTES =
  ENVELOPE_HEADER.length + ENVELOPE_NONCE_BYTES + ENVELOPE_TAG_BYTES;

export const DETAILS_KEY_ID = /^dek:[A-Za-z0-9_.:-]{1,120}$/;
export const CONTEXT_KEY_ID = /^ctx:[A-Za-z0-9_.:-]{1,120}$/;

declare const ciphertextBrand: unique symbol;

/** Bytes encrypted by the key store, in the envelope format, with their key id. */
export interface Ciphertext {
  readonly keyId: string;
  readonly bytes: Uint8Array;
  readonly [ciphertextBrand]: true;
}

export class CiphertextError extends Error {
  override readonly name = 'CiphertextError';
}

/** True when `bytes` has the envelope header and the minimum length. */
export function isEnvelope(bytes: Uint8Array): boolean {
  return (
    bytes.length >= ENVELOPE_MIN_BYTES &&
    Buffer.from(bytes.subarray(0, ENVELOPE_HEADER.length)).equals(ENVELOPE_HEADER)
  );
}

/**
 * For key store implementations only: wraps envelope bytes they produced.
 * Throws when the key id or the envelope is malformed.
 */
export function createCiphertextFromKeyStore(keyId: string, bytes: Uint8Array): Ciphertext {
  if (!DETAILS_KEY_ID.test(keyId) && !CONTEXT_KEY_ID.test(keyId)) {
    throw new CiphertextError('audit.key_id_invalid');
  }
  if (!isEnvelope(bytes)) throw new CiphertextError('audit.envelope_invalid');
  return { keyId, bytes: Uint8Array.from(bytes) } as Ciphertext;
}

/** The key store port the audit writer's callers use (PersonalDataKeyStore extends it). */
export interface AuditKeyStore {
  encrypt(keyId: string, plaintext: Uint8Array): Promise<Ciphertext>;
}
