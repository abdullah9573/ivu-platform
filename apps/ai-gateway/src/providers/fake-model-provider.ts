import { createHash } from 'node:crypto';
import type { ModelProvider, ModelRequest, ModelResult } from '../model-calls/application/ports.js';

// The deterministic fake model (Milestone 2 task 17; AGENTS.md section 4):
// the same request always gives the same answer, so the gateway and the
// safety tests are repeatable. It never echoes the prompt, holds no
// credential and calls nothing outside the process. The configuration
// refuses it in production (config.ts, LOCAL_MODEL_PROVIDERS).

/** The provider code agent versions name to use the fake. */
export const FAKE_PROVIDER_CODE = 'fake';

/** Rough token count: about four characters per token. */
function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

/** A deterministic stand-in for a model provider; development and test only. */
export class FakeModelProvider implements ModelProvider {
  readonly code = FAKE_PROVIDER_CODE;

  complete(request: ModelRequest): Promise<ModelResult> {
    if (request.signal.aborted) return Promise.reject(new Error('aborted'));
    const prompt = JSON.stringify(request.messages);
    const digest = createHash('sha256').update(request.modelId).update(prompt).digest('hex');
    const words = Math.min(request.maxOutputTokens, 12);
    const text = `Fake answer ${digest.slice(0, 16)} from ${request.modelId} (${words} words).`;
    return Promise.resolve({
      text,
      inputTokens: estimateTokens(prompt),
      outputTokens: Math.min(request.maxOutputTokens, estimateTokens(text)),
      inferenceProfile: null,
      inferenceGeo: 'local',
    });
  }
}
