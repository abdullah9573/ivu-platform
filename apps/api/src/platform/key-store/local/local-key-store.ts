import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  hkdfSync,
  randomBytes,
  randomUUID,
} from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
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
  personKeyId,
  type BlindIndex,
  type BlindIndexPurpose,
  type DecryptPrincipal,
  type PersonalDataKeyStore,
} from '../key-store.js';

// Local fake of the personal-data key store (D14): AES-256-GCM per key id and
// one HMAC key for blind indexes. Never for real data, and refused in
// production (the real store, KMS-backed, is Milestone 1 task 14).
//
// Two modes:
// - memory (the default, tests): random keys that live in this process only;
// - shared (local development, Milestone 1 task 3): every key is derived
//   with HKDF-SHA-256 from one master secret kept in a git-ignored file
//   (DEV_KEY_STORE_FILE, mode 0600), so the API, which encrypts a new staff
//   member's name and email, and the worker, which decrypts them to create
//   the Keycloak user, use the same keys, also after a restart (decision log
//   2026-12-20, like the local audit signing key of 2026-12-18). A destroyed
//   data key stays destroyed only until the process restarts in this mode.
// It lives outside testing/ because the API and the worker construct it in
// development, only through createPersonalDataKeyStore() (key-store-factory.ts);
// tests keep importing it from testing/.

const GCM_TAG_LENGTH = 16;
const HMAC_KEY_VERSION = 1;
const MASTER_KEY_BYTES = 32;

/** Where the development master secret is kept: apps/api/.local/dev-key-store.json (git-ignored). */
export const DEV_KEY_STORE_FILE: string = fileURLToPath(
  new URL('../../../../.local/dev-key-store.json', import.meta.url),
);

/** Options of the local key store. */
export interface LocalKeyStoreOptions {
  /** The validated NODE_ENV; `production` is refused. */
  readonly nodeEnv: 'development' | 'test' | 'production';
  /** Decrypt metering; defaults to 1,000 calls per principal per minute with no alert. */
  readonly meter?: DecryptMeter;
  /**
   * Derive every key from the master secret in this file (created with mode
   * 0600 on first use), so several local processes share the keys. Default:
   * random keys in memory.
   */
  readonly masterKeyFile?: string;
}

function loadOrCreateMasterKey(file: string): Buffer {
  try {
    const stored = JSON.parse(readFileSync(file, 'utf8')) as { masterKey?: unknown };
    const key =
      typeof stored.masterKey === 'string' ? Buffer.from(stored.masterKey, 'base64') : undefined;
    if (key?.length !== MASTER_KEY_BYTES) throw new KeyStoreError('keystore.local_master_invalid');
    return key;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new KeyStoreError('keystore.local_master_unreadable; delete the file to start over', {
        cause: error,
      });
    }
  }
  const key = randomBytes(MASTER_KEY_BYTES);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  try {
    writeFileSync(file, JSON.stringify({ masterKey: key.toString('base64') }), {
      mode: 0o600,
      flag: 'wx',
    });
  } catch (error) {
    // The other process created it first: use its key.
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return loadOrCreateMasterKey(file);
    throw error;
  }
  chmodSync(file, 0o600);
  return key;
}

/** Key store for tests and local development only. */
export class LocalKeyStore implements PersonalDataKeyStore {
  private readonly keys = new Map<string, Buffer>();
  private readonly destroyed = new Set<string>();
  private readonly master: Buffer | undefined;
  private readonly hmacKey: Buffer;
  readonly meter: DecryptMeter;

  constructor(options: LocalKeyStoreOptions) {
    if (options.nodeEnv === 'production') {
      throw new KeyStoreError('keystore.local_store_in_production');
    }
    this.master =
      options.masterKeyFile === undefined
        ? undefined
        : loadOrCreateMasterKey(options.masterKeyFile);
    this.hmacKey = this.master === undefined ? randomBytes(32) : this.derive('hmac:email-phone');
    this.meter =
      options.meter ??
      new DecryptMeter({ limit: 1_000, windowMs: 60_000, onLimitExceeded: () => undefined });
  }

  createDataKey(): Promise<string> {
    const dekId = randomUUID();
    this.keys.set(
      `dek:${dekId}`,
      this.master === undefined ? randomBytes(32) : this.derive(`dek:${dekId}`),
    );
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

  /**
   * Destroys a data key (crypto-shredding, D14). In shared mode the key is
   * derived from the master secret, so it stays destroyed only in this
   * process until it restarts (local development; the KMS store of task 14
   * deletes the key for good).
   */
  destroyDataKey(dekId: string): Promise<void> {
    try {
      personKeyId(dekId);
    } catch (error) {
      return Promise.reject(
        error instanceof Error ? error : new KeyStoreError('keystore.dek_id_invalid'),
      );
    }
    this.keys.delete(`dek:${dekId}`);
    this.destroyed.add(`dek:${dekId}`);
    return Promise.resolve();
  }

  private derive(label: string): Buffer {
    if (this.master === undefined) throw new KeyStoreError('keystore.key_unknown');
    return Buffer.from(hkdfSync('sha256', this.master, Buffer.alloc(0), `ivu-local:${label}`, 32));
  }

  private key(keyId: string): Buffer {
    const key = this.keys.get(keyId);
    if (key !== undefined) return key;
    if (!keyId.startsWith('dek:') && !keyId.startsWith('ctx:')) {
      throw new KeyStoreError('keystore.key_id_invalid');
    }
    // Audit context keys (`ctx:`) are made on first use, like the audit fake.
    if (keyId.startsWith('ctx:')) {
      const created = this.master === undefined ? randomBytes(32) : this.derive(keyId);
      this.keys.set(keyId, created);
      return created;
    }
    // Shared mode: a data key another process created (D14 erasure is
    // simulated only for keys destroyed in this process).
    if (this.master !== undefined && !this.destroyed.has(keyId)) {
      const derived = this.derive(keyId);
      this.keys.set(keyId, derived);
      return derived;
    }
    throw new KeyStoreError('keystore.key_unknown');
  }
}
