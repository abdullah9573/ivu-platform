import { ModelProviderError, type ModelProvider, type ModelResult } from '../application/ports.js';
import { ModelCallError } from './model-call-error.js';
import { callProvider } from './provider-call.js';

// Timeouts and bounded retries (Milestone 2 task 17).

const RESULT: ModelResult = {
  text: 'ok',
  inputTokens: 1,
  outputTokens: 1,
  inferenceProfile: null,
  inferenceGeo: 'local',
};
const INPUT = {
  modelId: 'm',
  messages: [{ role: 'user', content: 'hi' }],
  maxOutputTokens: 10,
} as const;
const noSleep = () => Promise.resolve();

/** A provider that answers with the given steps, one per call. */
function scripted(
  steps: readonly (() => Promise<ModelResult>)[],
): ModelProvider & { calls: number } {
  const provider = {
    code: 'test',
    calls: 0,
    complete: () => {
      const step = steps[Math.min(provider.calls, steps.length - 1)]!;
      provider.calls += 1;
      return step();
    },
  };
  return provider;
}

async function failure(promise: Promise<unknown>): Promise<ModelCallError> {
  const error = await promise.then(
    () => undefined,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(ModelCallError);
  return error as ModelCallError;
}

describe('provider call (SRS §19 timeout, bounded retries)', () => {
  it('retries a retryable failure and reports the attempts', async () => {
    const provider = scripted([
      () => Promise.reject(new ModelProviderError('throttled', true)),
      () => Promise.resolve(RESULT),
    ]);
    const outcome = await callProvider(provider, INPUT, {
      timeoutMs: 1000,
      maxAttempts: 2,
      sleep: noSleep,
    });
    expect(outcome).toEqual({ result: RESULT, attempts: 2 });
  });

  it('never retries a failure that is not retryable', async () => {
    const provider = scripted([() => Promise.reject(new ModelProviderError('bad request', false))]);
    const error = await failure(
      callProvider(provider, INPUT, { timeoutMs: 1000, maxAttempts: 3, sleep: noSleep }),
    );
    expect([error.code, error.attempts, provider.calls]).toEqual(['provider_failed', 1, 1]);
  });

  it('stops after the last attempt', async () => {
    const provider = scripted([() => Promise.reject(new ModelProviderError('down', true))]);
    const error = await failure(
      callProvider(provider, INPUT, { timeoutMs: 1000, maxAttempts: 3, sleep: noSleep }),
    );
    expect([error.code, error.attempts, provider.calls]).toEqual(['provider_failed', 3, 3]);
  });

  it('times out a slow attempt and aborts it', async () => {
    let aborted = false;
    const provider: ModelProvider = {
      code: 'slow',
      complete: ({ signal }) =>
        new Promise((_, reject) => {
          signal.addEventListener('abort', () => {
            aborted = true;
            reject(new Error('aborted'));
          });
        }),
    };
    const error = await failure(
      callProvider(provider, INPUT, { timeoutMs: 20, maxAttempts: 1, sleep: noSleep }),
    );
    expect([error.code, error.attempts, aborted]).toEqual(['provider_timeout', 1, true]);
  });

  it('never passes the provider message on', async () => {
    const provider = scripted([() => Promise.reject(new Error('secret upstream detail'))]);
    const error = await failure(
      callProvider(provider, INPUT, { timeoutMs: 1000, maxAttempts: 1, sleep: noSleep }),
    );
    expect(error.message).not.toContain('secret');
  });
});
