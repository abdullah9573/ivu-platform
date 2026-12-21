import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

/** AES-GCM tag length in bytes, pinned so a shorter tag is never accepted. */
const GCM_TAG_LENGTH = 16;
import {
  createCiphertextFromKeyStore,
  ENVELOPE_HEADER,
  ENVELOPE_NONCE_BYTES,
  ENVELOPE_TAG_BYTES,
  type AuditKeyStore,
  type Ciphertext,
} from '../encryption/envelope.js';

// Local fake of the key store (the real one is Milestone 1 task 14, behind
// the same port): AES-256-GCM with one random in-memory key per key id.
// Tests and local development only.

export class FakeKeyStore implements AuditKeyStore {
  private readonly keys = new Map<string, Buffer>();

  private key(keyId: string): Buffer {
    let key = this.keys.get(keyId);
    if (key === undefined) {
      key = randomBytes(32);
      this.keys.set(keyId, key);
    }
    return key;
  }

  encrypt(keyId: string, plaintext: Uint8Array): Promise<Ciphertext> {
    const nonce = randomBytes(ENVELOPE_NONCE_BYTES);
    const cipher = createCipheriv('aes-256-gcm', this.key(keyId), nonce, {
      authTagLength: GCM_TAG_LENGTH,
    });
    const body = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const envelope = Buffer.concat([ENVELOPE_HEADER, nonce, body, cipher.getAuthTag()]);
    return Promise.resolve(createCiphertextFromKeyStore(keyId, envelope));
  }

  decrypt(ciphertext: Ciphertext): Buffer {
    const bytes = Buffer.from(ciphertext.bytes);
    const nonce = bytes.subarray(
      ENVELOPE_HEADER.length,
      ENVELOPE_HEADER.length + ENVELOPE_NONCE_BYTES,
    );
    const tag = bytes.subarray(bytes.length - ENVELOPE_TAG_BYTES);
    const body = bytes.subarray(
      ENVELOPE_HEADER.length + ENVELOPE_NONCE_BYTES,
      bytes.length - ENVELOPE_TAG_BYTES,
    );
    const decipher = createDecipheriv('aes-256-gcm', this.key(ciphertext.keyId), nonce, {
      authTagLength: GCM_TAG_LENGTH,
    });
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(body), decipher.final()]);
  }
}
