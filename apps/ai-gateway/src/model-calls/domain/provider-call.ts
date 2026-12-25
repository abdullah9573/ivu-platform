import { ModelProviderError, type ModelProvider, type ModelResult } from '../application/ports.js';
import type { ModelMessage } from '@ivu/contracts';
import { ModelCallError } from './model-call-error.js';

// One provider call with a timeout per attempt and bounded retries (SRS §19
// "model gateway with timeout"; architecture R6). Only a retryable provider
// error or a timeout is tried again, with a short growing pause; the number
// of attempts is capped by configuration (1 to 3).

/** How the gateway calls a provider. */
export interface ProviderCallPolicy {
  readonly timeoutMs: number;
  readonly maxAttempts: number;
  /** Waits between attempts; injected so tests do not sleep. */
  readonly sleep?: (ms: number) => Promise<void>;
}

/** What to send. */
export interface ProviderCallInput {
  readonly modelId: string;
  readonly messages: readonly ModelMessage[];
  readonly maxOutputTokens: number;
}

/** A provider result and the attempts it took. */
export interface ProviderCallResult {
  readonly result: ModelResult;
  readonly attempts: number;
}

/** Pause before attempt n + 1: 200 ms, 400 ms, ... */
const BACKOFF_MS = 200;

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Runs one attempt, aborted when the timeout runs out. */
async function attempt(
  provider: ModelProvider,
  input: ProviderCallInput,
  timeoutMs: number,
): Promise<ModelResult> {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      // Settle the race first: the abort may make the provider reject at once.
      reject(new ModelCallError('provider_timeout'));
      controller.abort();
    }, timeoutMs);
  });
  try {
    return await Promise.race([
      provider.complete({ ...input, signal: controller.signal }),
      timeout,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** True when the failure may pass on another attempt. */
function retryable(error: unknown): boolean {
  if (error instanceof ModelCallError) return error.code === 'provider_timeout';
  return error instanceof ModelProviderError && error.retryable;
}

/**
 * Calls the provider. Throws ModelCallError `provider_timeout` when the last
 * attempt timed out, `provider_failed` for any other failure; never passes
 * a provider's own message on.
 */
export async function callProvider(
  provider: ModelProvider,
  input: ProviderCallInput,
  policy: ProviderCallPolicy,
): Promise<ProviderCallResult> {
  const sleep = policy.sleep ?? defaultSleep;
  for (let attempts = 1; ; attempts += 1) {
    try {
      const result = await attempt(provider, input, policy.timeoutMs);
      return { result, attempts };
    } catch (error) {
      if (attempts >= policy.maxAttempts || !retryable(error)) {
        const timedOut = error instanceof ModelCallError && error.code === 'provider_timeout';
        throw new ModelCallError(timedOut ? 'provider_timeout' : 'provider_failed', attempts);
      }
      await sleep(BACKOFF_MS * attempts);
    }
  }
}
