import {
  KeyStoreError,
  personKeyId,
  type PersonalDataKeyStore,
} from '../../../../platform/index.js';
import { LocalKeyStore } from '../../../../platform/key-store/testing/local-key-store.js';
import { decryptOrNull } from './accommodation-rows.js';

// Decrypting accommodation details (task 67c review, SEC-08, D14): only a
// key the store no longer knows reads as gone; any other fault fails, so an
// export is never silently incomplete.

const DEK = '019b2a00-0000-7000-8000-0000000000c1';
let sealed: Buffer;

beforeAll(async () => {
  const store = new LocalKeyStore({ nodeEnv: 'test' });
  const dekId = await store.createDataKey();
  sealed = Buffer.from(
    (await store.encrypt(personKeyId(dekId), Buffer.from('Example (fake).', 'utf8'))).bytes,
  );
});

function failingStore(message: string): PersonalDataKeyStore {
  return {
    decrypt: () => Promise.reject(new KeyStoreError(message)),
  } as unknown as PersonalDataKeyStore;
}

describe('decryptOrNull (M1-67c)', () => {
  it('reads a destroyed key as gone', async () => {
    await expect(
      decryptOrNull(failingStore('keystore.key_unknown'), DEK, DEK, sealed),
    ).resolves.toBeNull();
  });

  it.each(['keystore.decrypt', 'keystore.not_configured', 'keystore.key_id_invalid'])(
    'fails on %s instead of hiding the details',
    async (message) => {
      await expect(decryptOrNull(failingStore(message), DEK, DEK, sealed)).rejects.toThrow(message);
    },
  );
});
