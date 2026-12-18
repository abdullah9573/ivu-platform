import { FakeKeyStore } from '../testing/fake-key-store.js';
import { CiphertextError, createCiphertextFromKeyStore, isEnvelope } from './envelope.js';

describe('audit ciphertext envelope (D12, D14, threat model AUD-5)', () => {
  it('lets the fake key store produce envelopes it can decrypt', async () => {
    const store = new FakeKeyStore();
    const ciphertext = await store.encrypt('ctx:2026-12', Buffer.from('203.0.113.7'));

    expect(isEnvelope(ciphertext.bytes)).toBe(true);
    expect(store.decrypt(ciphertext).toString()).toBe('203.0.113.7');
  });

  it('refuses plaintext JSON dressed up with a key id', () => {
    expect(() =>
      createCiphertextFromKeyStore('dek:example', Buffer.from('{"name":"Example Seller"}')),
    ).toThrow(CiphertextError);
  });

  it.each(['person-dek:example', 'dek:', 'ctx:a b', 'kms:other'])(
    'refuses a key id without the key store prefix: %s',
    async (keyId) => {
      const envelope = (await new FakeKeyStore().encrypt('dek:x', Buffer.from('x'))).bytes;
      expect(() => createCiphertextFromKeyStore(keyId, envelope)).toThrow('audit.key_id_invalid');
    },
  );
});
