import { createCipheriv, createDecipheriv, createHmac, randomBytes, randomUUID } from 'node:crypto';
import {
  createCiphertextFromKeyStore,
  ENVELOPE_HEADER,
  ENVELOPE_NONCE_BYTES,
  ENVELOPE_TAG_BYTES,
  type Ciphertext,
} from '../../audit/encryption/envelope.js';
import {
  DecryptMeter,
  KeyStoreError,
  type BlindIndex,
  type BlindIndexPurpose,
  type DecryptPrincipal,
  type PersonalDataKeyStore,
} from '../key-store.js';

// Local fake of the personal-data key store (D14): AES-256-GCM with one
// random in-memory key per key id, and one random in-memory HMAC key. Keys
// are lost on restart, so local data encrypted with it cannot be read after
// a restart: fine for tests and local work, never for real data. Refused in
// production (the real store, KMS-backed, comes with Milestone 1).

const GCM_TAG_LENGTH = 16;
const HMAC_KEY_VERSION = 1;

export interface LocalKeyStoreOptions {
  /** The validated NODE_ENV; `production` is refused. */
  readonly nodeEnv: 'development' | 'test' | 'production';
  /** Decrypt metering; defaults to 1,000 calls per principal per minute with no alert. */
  readonly meter?: DecryptMeter;
}

/** In-memory key store for tests and local development only. */
export class LocalKeyStore implements PersonalDataKeyStore {
  private readonly keys = new Map<string, Buffer>();
  private readonly hmacKey = randomBytes(32);
  readonly meter: DecryptMeter;

  constructor(options: LocalKeyStoreOptions) {
    if (options.nodeEnv === 'production') {
      throw new KeyStoreError('keystore.local_store_in_production');
    }
    this.meter =
      options.meter ??
      new DecryptMeter({ limit: 1_000, windowMs: 60_000, onLimitExceeded: () => undefined });
  }

  createDataKey(): Promise<string> {
    const dekId = randomUUID();
    this.keys.set(`dek:${dekId}`, randomBytes(32));
    return Promise.resolve(dekId);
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

  decrypt(principal: DecryptPrincipal, ciphertext: Ciphertext): Promise<Buffer> {
    try {
      return Promise.resolve(this.decryptNow(principal, ciphertext));
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new KeyStoreError('keystore.decrypt'));
    }
  }

  private decryptNow(principal: DecryptPrincipal, ciphertext: Ciphertext): Buffer {
    this.meter.record(principal);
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

  blindIndex(purpose: BlindIndexPurpose, normalizedValue: string): Promise<BlindIndex> {
    // The purpose is part of the input, so an email and a phone number never
    // share an index value.
    const hmac = createHmac('sha256', this.hmacKey).update(`${purpose}\u0000${normalizedValue}`);
    return Promise.resolve({ hmac: hmac.digest(), keyVersion: HMAC_KEY_VERSION });
  }

  /** Destroys a data key (crypto-shredding, D14). */
  destroyDataKey(dekId: string): void {
    this.keys.delete(`dek:${dekId}`);
  }

  private key(keyId: string): Buffer {
    const key = this.keys.get(keyId);
    if (key !== undefined) return key;
    if (!keyId.startsWith('dek:') && !keyId.startsWith('ctx:')) {
      throw new KeyStoreError('keystore.key_id_invalid');
    }
    // Audit context keys (`ctx:`) are made on first use, like the audit fake.
    if (keyId.startsWith('ctx:')) {
      const created = randomBytes(32);
      this.keys.set(keyId, created);
      return created;
    }
    throw new KeyStoreError('keystore.key_unknown');
  }
}
