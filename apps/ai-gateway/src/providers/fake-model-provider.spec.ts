import { loadGatewayConfig } from '../config/config.js';
import { FakeModelProvider } from './fake-model-provider.js';
import { createModelProviders } from './model-providers.js';
import { gatewayEnv } from '../testing/gateway-env.js';

// The deterministic fake (Milestone 2 task 17 "production config with the
// fake fails to start").

const request = {
  modelId: 'fake-tutor-1',
  messages: [{ role: 'user', content: 'What is 2 + 2?' }],
  maxOutputTokens: 100,
} as const;

describe('fake model provider', () => {
  it('answers the same request the same way, without echoing it', async () => {
    const provider = new FakeModelProvider();
    const first = await provider.complete({ ...request, signal: new AbortController().signal });
    const second = await provider.complete({ ...request, signal: new AbortController().signal });
    expect(first).toEqual(second);
    expect(first.text).not.toContain('2 + 2');
    expect(first.inferenceGeo).toBe('local');
  });

  it('answers differently for another prompt', async () => {
    const provider = new FakeModelProvider();
    const signal = new AbortController().signal;
    const one = await provider.complete({ ...request, signal });
    const two = await provider.complete({
      ...request,
      messages: [{ role: 'user', content: 'x' }],
      signal,
    });
    expect(one.text).not.toBe(two.text);
  });

  it('is refused in production, by the settings and by the wiring', () => {
    expect(() => loadGatewayConfig(gatewayEnv({ NODE_ENV: 'production' }))).toThrow(
      /AI_MODEL_PROVIDER/,
    );
    expect(() =>
      createModelProviders({ NODE_ENV: 'production', AI_MODEL_PROVIDER: 'fake' }),
    ).toThrow();
    expect(
      createModelProviders({ NODE_ENV: 'development', AI_MODEL_PROVIDER: 'fake' }).has('fake'),
    ).toBe(true);
  });
});
