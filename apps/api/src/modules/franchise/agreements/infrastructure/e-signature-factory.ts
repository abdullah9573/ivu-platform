import type { AppConfig } from '../../../../platform/index.js';
import { UnconfiguredESignatureProvider, type ESignatureProvider } from '../domain/e-signature.js';
import { LocalFakeESignatureProvider } from './local-fake-e-signature.js';

/** The settings the e-signature provider reads. */
export type ESignatureConfig = Pick<AppConfig, 'NODE_ENV' | 'ESIGNATURE_PROVIDER'>;

/**
 * The ESignatureProvider of this process (FMS-06; Milestone 1 task 20, Q-19):
 * none until the owner chooses a provider, or the local fake, which the
 * config and the fake itself both refuse outside development and test.
 */
export function createESignatureProvider(config: ESignatureConfig): ESignatureProvider {
  switch (config.ESIGNATURE_PROVIDER) {
    case 'none':
      return new UnconfiguredESignatureProvider();
    case 'local-fake':
      return new LocalFakeESignatureProvider({ nodeEnv: config.NODE_ENV });
  }
}
