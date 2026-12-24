import {
  createCiphertextFromKeyStore,
  type AuditKeyStore,
  type Ciphertext,
} from '../audit/encryption/envelope.js';

// The key-store interface for personal data (database design D14; threat
// model PG-10, TOP-8; Milestone 0 task 12). Every person has a data key
// (DEK); `core.person_pii` holds only ciphertext envelopes under it and keyed
// HMAC blind indexes. The keys and the HMAC key live only behind this
// interface, never in the database or in any database role's reach, so a
// dump, a snapshot or a compromised login role cannot decrypt or brute-force
// them. The production store (KMS-wrapped keys in a separate small key
// database, D14) comes with the AWS work in Milestone 1 task 14; locally and in
// tests the fake in ./testing/ is used.
//
// It extends the audit key store (task 9): audit `details` are encrypted
// under the same person key (`dek:<dek_id>`), so crypto-shredding a person
// also shreds their audit details.

/** Who asks to decrypt. Decrypt calls are metered per principal (threat model, "decrypts many records"). */
export interface DecryptPrincipal {
  readonly kind: 'person' | 'service';
  /** The person or service principal id. */
  readonly id: string;
}

/**
 * What a blind index is for; each purpose has its own HMAC input domain.
 * Franchise leads use their own purposes (`lead_email`, `lead_phone`;
 * Milestone 1 task 23), so a lead's blind index never equals the person's
 * and leads cannot be joined with core.person_pii (D14, OPS-02). A
 * safeguarding reporter is matched by `safeguarding_reporter` over their
 * person id (Milestone 1 task 45), so a case never names its reporter in
 * the clear and the HMAC joins nothing else; a report's receipt token is
 * stored only as its `safeguarding_receipt` HMAC (task 45 hardening).
 */
export type BlindIndexPurpose =
  | 'email'
  | 'phone'
  | 'identity'
  | 'lead_email'
  | 'lead_phone'
  | 'safeguarding_reporter'
  | 'safeguarding_receipt';

/** A keyed HMAC-SHA-256 of a normalized value, with the HMAC key version. */
export interface BlindIndex {
  readonly hmac: Buffer;
  readonly keyVersion: number;
}

/** The personal-data key store port. */
export interface PersonalDataKeyStore extends AuditKeyStore {
  /** Creates a data key for one person; returns its id (`person_pii.dek_id`). */
  createDataKey(): Promise<string>;
  /**
   * Decrypts one value. Metered per principal: a principal that decrypts
   * more than the limit in the window raises an alert (outlier alerting
   * moves to the SIEM later).
   */
  decrypt(principal: DecryptPrincipal, ciphertext: Ciphertext): Promise<Buffer>;
  /** Keyed HMAC of an already normalized value (see normalizeEmail and normalizePhone). */
  blindIndex(purpose: BlindIndexPurpose, normalizedValue: string): Promise<BlindIndex>;
  /**
   * Destroys one person's data key (crypto-shredding, D14; Milestone 1 task
   * 46): every value encrypted under it, audit details included, becomes
   * unreadable. Destroying a key that is already gone succeeds, so an
   * erasure can be retried. Erasure completes when the last key-store
   * backup holding the key expires (D14).
   */
  destroyDataKey(dekId: string): Promise<void>;
}

/** Injection token for the PersonalDataKeyStore. */
export const PERSONAL_DATA_KEY_STORE = Symbol('PERSONAL_DATA_KEY_STORE');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Thrown for a malformed key id or value; the message never holds the value. */
export class KeyStoreError extends Error {
  override readonly name = 'KeyStoreError';
}

/** The key id of a person data key, as the envelope and audit details name it. */
export function personKeyId(dekId: string): string {
  if (!UUID.test(dekId)) throw new KeyStoreError('keystore.dek_id_invalid');
  return `dek:${dekId}`;
}

/**
 * Wraps envelope bytes read back from the database as ciphertext under the
 * person key, so they can be decrypted. Throws when the bytes are not an
 * envelope (the database CHECKs make that impossible for stored values).
 */
export function storedCiphertext(dekId: string, bytes: Uint8Array): Ciphertext {
  return createCiphertextFromKeyStore(personKeyId(dekId), bytes);
}

/**
 * The email form that is hashed: Unicode NFC, trimmed, lower case. Two
 * spellings of one address get the same blind index.
 */
export function normalizeEmail(email: string): string {
  const value = email.normalize('NFC').trim().toLowerCase();
  if (value.length < 3 || value.length > 320 || !/^[^\s@]+@[^\s@]+$/.test(value)) {
    throw new KeyStoreError('keystore.email_invalid');
  }
  return value;
}

/** The phone form that is hashed: `+` and digits only (E.164 shape). */
export function normalizePhone(phone: string): string {
  const value = phone.normalize('NFC').replace(/[\s().-]/g, '');
  if (!/^\+[1-9][0-9]{6,14}$/.test(value)) throw new KeyStoreError('keystore.phone_invalid');
  return value;
}

/** Options of the decrypt meter. */
export interface DecryptMeterOptions {
  /** Decrypt calls allowed per principal in one window. */
  readonly limit: number;
  readonly windowMs: number;
  readonly now?: () => number;
  /** Called once per window when a principal goes over the limit. */
  readonly onLimitExceeded: (principal: DecryptPrincipal, count: number) => void;
}

/**
 * Counts decrypt calls per principal in fixed windows (threat model: "decrypts
 * many records through the API in a short time"). Every key store calls it
 * before decrypting. It alerts; it does not block, so a legitimate bulk task
 * is never stopped by a guess at a limit.
 */
export class DecryptMeter {
  private readonly counts = new Map<string, { windowStart: number; count: number }>();
  private readonly now: () => number;

  constructor(private readonly options: DecryptMeterOptions) {
    this.now = options.now ?? Date.now;
  }

  /** Records one decrypt call; returns the count in the current window. */
  record(principal: DecryptPrincipal): number {
    const key = `${principal.kind}:${principal.id}`;
    const now = this.now();
    let entry = this.counts.get(key);
    if (entry === undefined || now - entry.windowStart >= this.options.windowMs) {
      entry = { windowStart: now, count: 0 };
      this.counts.set(key, entry);
    }
    entry.count += 1;
    if (entry.count === this.options.limit + 1) {
      this.options.onLimitExceeded(principal, entry.count);
    }
    return entry.count;
  }

  /** The count of a principal in the current window, for tests and metrics. */
  countFor(principal: DecryptPrincipal): number {
    const entry = this.counts.get(`${principal.kind}:${principal.id}`);
    if (entry === undefined || this.now() - entry.windowStart >= this.options.windowMs) return 0;
    return entry.count;
  }
}
