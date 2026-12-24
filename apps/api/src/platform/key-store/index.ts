// Public entry point of platform/key-store (database design D14): the
// personal-data key-store port, its helpers and the factory that picks the
// store for a process (never the local fake in production). The local fake
// itself is exported only from ./testing/.
export {
  DecryptMeter,
  KeyStoreError,
  PERSONAL_DATA_KEY_STORE,
  normalizeEmail,
  normalizePhone,
  personKeyId,
  storedCiphertext,
} from './key-store.js';
export type {
  BlindIndex,
  BlindIndexPurpose,
  DecryptMeterOptions,
  DecryptPrincipal,
  PersonalDataKeyStore,
} from './key-store.js';
export { UnconfiguredKeyStore, createPersonalDataKeyStore } from './key-store-factory.js';
export { ROW_KEY_SWEEP_PAGE, runRowKeySweep } from './row-key-sweep.js';
export type { RowKeySweep, RowKeySweepResult } from './row-key-sweep.js';
