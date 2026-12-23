import type { Ciphertext } from '../audit/encryption/envelope.js';
import { KeyStoreError, type BlindIndex, type PersonalDataKeyStore } from './key-store.js';
import { DEV_KEY_STORE_FILE, LocalKeyStore } from './local/local-key-store.js';

// Which personal-data key store a process uses (database design D14;
// Milestone 1 rule "fakes never reach production"; Milestone 1 task 3). The
// API needs one to encrypt staff it creates and to hash invitation emails;
// the worker needs it to decrypt the name and email it sends to Keycloak.
//
// - development: the local store in shared mode, keys derived from the
//   git-ignored master secret (DEV_KEY_STORE_FILE), so API and worker agree;
// - test: the local store with in-memory keys;
// - production: no fake ever. Until the KMS-backed store exists (Milestone 1
//   task 14) every call fails closed with `keystore.not_configured`, which the
//   routes answer as 503; the process still starts, so routes without
//   personal data keep working.

/** The store that refuses every call: production before the KMS store exists. */
export class UnconfiguredKeyStore implements PersonalDataKeyStore {
  createDataKey(): Promise<string> {
    return Promise.reject(new KeyStoreError('keystore.not_configured'));
  }

  encrypt(): Promise<Ciphertext> {
    return Promise.reject(new KeyStoreError('keystore.not_configured'));
  }

  decrypt(): Promise<Buffer> {
    return Promise.reject(new KeyStoreError('keystore.not_configured'));
  }

  blindIndex(): Promise<BlindIndex> {
    return Promise.reject(new KeyStoreError('keystore.not_configured'));
  }

  destroyDataKey(): Promise<void> {
    return Promise.reject(new KeyStoreError('keystore.not_configured'));
  }
}

/**
 * The key store for this process. Never returns the local fake outside
 * development and test (Milestone 1 rule "fakes never reach production").
 */
export function createPersonalDataKeyStore(
  nodeEnv: 'development' | 'test' | 'production',
  options: { readonly masterKeyFile?: string } = {},
): PersonalDataKeyStore {
  switch (nodeEnv) {
    case 'development':
      return new LocalKeyStore({
        nodeEnv,
        masterKeyFile: options.masterKeyFile ?? DEV_KEY_STORE_FILE,
      });
    case 'test':
      return new LocalKeyStore({ nodeEnv });
    case 'production':
      // TODO(M1-14): return the KMS-backed key store here.
      return new UnconfiguredKeyStore();
  }
}
