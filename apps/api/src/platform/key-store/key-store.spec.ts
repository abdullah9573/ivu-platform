import { isEnvelope } from '../audit/encryption/envelope.js';
import {
  DecryptMeter,
  KeyStoreError,
  normalizeEmail,
  normalizePhone,
  personKeyId,
  storedCiphertext,
  type DecryptPrincipal,
} from './key-store.js';
import { LocalKeyStore } from './testing/local-key-store.js';

// The personal-data key store (database design D14; threat model PG-10,
// TOP-8): per-person keys, envelopes, keyed blind indexes and decrypt
// metering per principal.

const READER: DecryptPrincipal = { kind: 'person', id: '01900000-0000-7000-8000-0000000000f1' };

describe('personal-data key store (D14)', () => {
  it('encrypts under a per-person key into the envelope format and decrypts it back', async () => {
    const store = new LocalKeyStore({ nodeEnv: 'test' });
    const dekId = await store.createDataKey();

    const ciphertext = await store.encrypt(personKeyId(dekId), Buffer.from('Example Name'));

    expect(ciphertext.keyId).toBe(`dek:${dekId}`);
    expect(isEnvelope(ciphertext.bytes)).toBe(true);
    expect(Buffer.from(ciphertext.bytes).toString('utf8')).not.toContain('Example Name');
    const reread = storedCiphertext(dekId, ciphertext.bytes);
    expect((await store.decrypt(READER, reread)).toString('utf8')).toBe('Example Name');
  });

  it('cannot decrypt after the person key is destroyed (crypto-shredding)', async () => {
    const store = new LocalKeyStore({ nodeEnv: 'test' });
    const dekId = await store.createDataKey();
    const ciphertext = await store.encrypt(personKeyId(dekId), Buffer.from('Example Name'));

    store.destroyDataKey(dekId);

    await expect(store.decrypt(READER, ciphertext)).rejects.toThrow(KeyStoreError);
  });

  it('gives one blind index per normalized value and purpose', async () => {
    const store = new LocalKeyStore({ nodeEnv: 'test' });

    const a = await store.blindIndex('email', normalizeEmail(' Person.One@Example.COM '));
    const b = await store.blindIndex('email', normalizeEmail('person.one@example.com'));
    const phone = await store.blindIndex('phone', normalizeEmail('person.one@example.com'));

    expect(a.hmac.equals(b.hmac)).toBe(true);
    expect(a.hmac).toHaveLength(32);
    expect(a.keyVersion).toBe(1);
    expect(phone.hmac.equals(a.hmac)).toBe(false);
  });

  it('normalizes phone numbers to the E.164 shape', () => {
    expect(normalizePhone('+1 (000) 000-0000')).toBe('+10000000000');
    expect(() => normalizePhone('0000')).toThrow(KeyStoreError);
    expect(() => normalizeEmail('not an email')).toThrow(KeyStoreError);
  });

  it('refuses a data key id that is not a UUID', () => {
    expect(() => personKeyId('../other')).toThrow(KeyStoreError);
  });

  it('is refused in production', () => {
    expect(() => new LocalKeyStore({ nodeEnv: 'production' })).toThrow(KeyStoreError);
  });
});

describe('decrypt metering per principal (threat model: "decrypts many records")', () => {
  it('counts per principal and window, and alerts once when the limit is passed', () => {
    let now = 0;
    const alerts: string[] = [];
    const meter = new DecryptMeter({
      limit: 2,
      windowMs: 1_000,
      now: () => now,
      onLimitExceeded: (principal, count) => alerts.push(`${principal.id}:${count}`),
    });
    const other: DecryptPrincipal = { kind: 'service', id: 'fake-service' };

    meter.record(READER);
    meter.record(READER);
    meter.record(other);
    expect(alerts).toEqual([]);
    meter.record(READER);
    meter.record(READER);
    expect(alerts).toEqual([`${READER.id}:3`]);
    expect(meter.countFor(READER)).toBe(4);
    expect(meter.countFor(other)).toBe(1);

    now = 1_000;
    expect(meter.countFor(READER)).toBe(0);
    meter.record(READER);
    expect(meter.countFor(READER)).toBe(1);
  });

  it('meters every decrypt of the local store', async () => {
    const store = new LocalKeyStore({ nodeEnv: 'test' });
    const dekId = await store.createDataKey();
    const ciphertext = await store.encrypt(personKeyId(dekId), Buffer.from('x'));

    await store.decrypt(READER, ciphertext);
    await store.decrypt(READER, ciphertext);

    expect(store.meter.countFor(READER)).toBe(2);
  });
});
