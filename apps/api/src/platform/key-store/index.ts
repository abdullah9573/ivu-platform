// Public entry point of platform/key-store (database design D14): the
// personal-data key-store port and its helpers. The local fake is exported
// only from ./testing/.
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
