import type { GatewayConfig } from '../config/config.js';
import type { ModelProvider } from '../model-calls/application/ports.js';
import { FakeModelProvider } from './fake-model-provider.js';

/** The providers the gateway can call, by code. */
export type ModelProviders = ReadonlyMap<string, ModelProvider>;

/**
 * The configured provider. Only the fake exists, and the configuration
 * already refuses it in production; this repeats the rule, so no wiring
 * mistake can put the fake in front of real users.
 */
export function createModelProviders(
  config: Pick<GatewayConfig, 'NODE_ENV' | 'AI_MODEL_PROVIDER'>,
): ModelProviders {
  switch (config.AI_MODEL_PROVIDER) {
    case 'fake':
      if (config.NODE_ENV === 'production') {
        throw new Error('the fake model provider is refused in production');
      }
      return new Map([['fake', new FakeModelProvider()]]);
    // TODO(M2-66): the Bedrock adapter (Vercel AI SDK core, 01 §12 change 10).
  }
}
