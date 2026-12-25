import type { ModelCallRequest } from '@ivu/contracts';
import { ModelCallRequestSchema } from '@ivu/contracts';
import { FakeModelProvider } from '../../providers/fake-model-provider.js';
import { MemoryIdempotencyStore } from '../../testing/memory-idempotency-store.js';
import { MemoryQuotaCounter } from '../../testing/memory-quota-counter.js';
import {
  MemoryPayloadStore,
  MemoryRunStore,
  RecordingProvider,
  StaticAgentRegistry,
} from '../../testing/memory-stores.js';
import type { ModelCallError } from '../domain/model-call-error.js';
import { TenantQuota } from '../domain/tenant-quota.js';
import { ModelGateway, requestHash, type ModelCall } from './model-gateway.js';
import { ModelProviderError, type ModelProvider } from './ports.js';

// The call path (Milestone 2 task 17 "Done when"): a call without an
// approved config is refused; a tenant over its quota gets the refusal
// code; a run row exists for every call; redaction removes the seeded
// personal data before the provider; a retry never calls the model twice.
// All data is fake; the clock is fixed.

const TENANT = '019b2a00-0000-7000-8000-00000000000a';
const STUDENT = '019b2a00-0000-7000-8000-000000000002';
const VERSION = '019b2a00-0000-7000-8000-000000000003';
const UNAPPROVED = '019b2a00-0000-7000-8000-000000000004';
const CORRELATION = '019b2a00-0000-7000-8000-000000000005';
const NOW = new Date('2027-01-10T10:00:30.000Z');
const CALLER = { clientId: 'ivu-ai-gateway-caller' };

function setup(
  options: { callsPerMinute?: number; provider?: string; inner?: ModelProvider } = {},
) {
  const provider = new RecordingProvider(options.inner ?? new FakeModelProvider());
  const runs = new MemoryRunStore();
  const payloads = new MemoryPayloadStore();
  const counter = new MemoryQuotaCounter();
  const idempotency = new MemoryIdempotencyStore();
  const registry = new StaticAgentRegistry([
    {
      id: VERSION,
      provider: options.provider ?? 'fake',
      modelId: 'fake-tutor-1',
      purposes: ['tutoring'],
    },
  ]);
  const quota = new TenantQuota(
    counter,
    { callsPerMinute: options.callsPerMinute ?? 10, tokensPerDay: 100_000 },
    () => NOW,
  );
  const gateway = new ModelGateway({
    registry,
    providers: new Map([['fake', provider]]),
    quota,
    idempotency,
    payloads,
    runs,
    providerPolicy: { timeoutMs: 1_000, maxAttempts: 2, sleep: () => Promise.resolve() },
    now: () => NOW.getTime(),
  });
  return { gateway, provider, runs, payloads, counter, idempotency };
}

function tutoring(
  overrides: Partial<Record<keyof ModelCallRequest, unknown>> = {},
): ModelCallRequest {
  return ModelCallRequestSchema.parse({
    tenantId: TENANT,
    personId: STUDENT,
    studentId: STUDENT,
    purpose: 'tutoring',
    agentConfigVersionId: VERSION,
    messages: [
      {
        role: 'user',
        content: 'I am Amina Testcase (amina.test@example.org, 0300-1234567). Help with fractions?',
      },
    ],
    redactTerms: ['Amina Testcase'],
    ...overrides,
  });
}

let keyNo = 0;
function call(request: ModelCallRequest = tutoring(), idempotencyKey?: string): ModelCall {
  keyNo += 1;
  return {
    caller: CALLER,
    request,
    idempotencyKey: idempotencyKey ?? `key-${keyNo.toString().padStart(8, '0')}`,
    correlationId: CORRELATION,
  };
}

async function refusal(promise: Promise<unknown>): Promise<string> {
  return promise.then(
    () => 'no refusal',
    (error: unknown) => (error as ModelCallError).code,
  );
}

describe('model gateway call path (Milestone 2 task 17)', () => {
  it('answers through the pinned model and records one succeeded run', async () => {
    const { gateway, provider, runs, payloads } = setup();
    const response = await gateway.call(call());

    expect(response.modelId).toBe('fake-tutor-1');
    expect(provider.requests.map((request) => request.modelId)).toEqual(['fake-tutor-1']);
    expect(runs.runs).toHaveLength(1);
    const run = runs.runs[0]!;
    expect(run).toMatchObject({
      id: response.runId,
      tenantId: TENANT,
      studentId: STUDENT,
      outcome: 'succeeded',
      errorCode: null,
      provider: 'fake',
      attempts: 1,
      callerClientId: 'ivu-ai-gateway-caller',
      correlationId: CORRELATION,
    });
    expect(run.input?.key).toBe(`ai-runs/${TENANT}/${response.runId}/input.json`);
    expect(run.output?.key).toBe(`ai-runs/${TENANT}/${response.runId}/output.json`);
    expect(run.input?.bytes).toBe(payloads.objects.get(run.input!.key)?.length);
  });

  it('removes the seeded personal data before the provider and the stored prompt', async () => {
    const { gateway, provider, payloads } = setup();
    await gateway.call(call());

    const sent = JSON.stringify(provider.requests);
    const stored = [...payloads.objects.values()].map((body) => body.toString('utf8')).join('\n');
    for (const value of ['Amina', 'amina.test@example.org', '1234567']) {
      expect(sent).not.toContain(value);
      expect(stored).not.toContain(value);
    }
    expect(sent).toContain('fractions');
  });

  it('refuses a call without an approved config and still records it', async () => {
    const { gateway, provider, runs, payloads } = setup();
    const code = await refusal(gateway.call(call(tutoring({ agentConfigVersionId: UNAPPROVED }))));

    expect(code).toBe('agent_config_not_approved');
    expect(provider.requests).toEqual([]);
    expect(payloads.objects.size).toBe(0);
    expect(runs.runs).toEqual([
      expect.objectContaining({
        outcome: 'refused',
        errorCode: 'agent_config_not_approved',
        attempts: 0,
        input: null,
      }),
    ]);
  });

  it('refuses a purpose the version does not allow', async () => {
    const { gateway } = setup();
    const request = tutoring({ purpose: 'lesson_draft', personId: null, studentId: null });
    expect(await refusal(gateway.call(call(request)))).toBe('purpose_not_allowed');
  });

  it('refuses a version whose provider is not configured', async () => {
    const { gateway } = setup({ provider: 'bedrock' });
    expect(await refusal(gateway.call(call()))).toBe('provider_unavailable');
  });

  it('gives a tenant over its quota the refusal code, recorded', async () => {
    const { gateway, runs } = setup({ callsPerMinute: 1 });
    await gateway.call(call());
    expect(await refusal(gateway.call(call()))).toBe('quota_exceeded');
    expect(runs.runs.map((run) => run.outcome)).toEqual(['succeeded', 'refused']);
  });

  it('records a failed provider call with its attempts, keeps its tokens reserved', async () => {
    const failing = {
      code: 'fake',
      complete: () => Promise.reject(new ModelProviderError('down', true)),
    };
    const { gateway, runs, counter } = setup({ inner: failing });
    expect(await refusal(gateway.call(call()))).toBe('provider_failed');
    expect(runs.runs[0]).toMatchObject({
      outcome: 'failed',
      errorCode: 'provider_failed',
      attempts: 2,
      output: null,
    });
    expect(runs.runs[0]?.input).not.toBeNull();
    const tokens = [...counter.values.entries()].find(([key]) => key.startsWith('tokens:'));
    expect(tokens?.[1]).toBeGreaterThan(0);
  });

  it('records a failed call when the payload store is down, gives the tokens back, never calls the provider', async () => {
    const { gateway, runs, payloads, provider, counter } = setup();
    payloads.failing = true;
    expect(await refusal(gateway.call(call()))).toBe('payload_store_failed');
    expect(provider.requests).toEqual([]);
    expect(runs.runs[0]).toMatchObject({ outcome: 'failed', input: null, attempts: 0 });
    const tokens = [...counter.values.entries()].find(([key]) => key.startsWith('tokens:'));
    expect(tokens?.[1]).toBe(0);
  });

  it('settles the tokens of a call to the real count', async () => {
    const { gateway, counter } = setup();
    const response = await gateway.call(call());
    const tokens = [...counter.values.entries()].find(([key]) => key.startsWith('tokens:'));
    expect(tokens?.[1]).toBe(response.usage.inputTokens + response.usage.outputTokens);
  });
});

describe('model gateway retries (AGENTS.md section 4 "retries are safe")', () => {
  it('refuses a replay of a finished call without calling the model again', async () => {
    const { gateway, provider, runs } = setup();
    const first = call(tutoring(), 'retry-key-0001');
    await gateway.call(first);
    expect(await refusal(gateway.call(first))).toBe('idempotency_replayed');
    expect(provider.requests).toHaveLength(1);
    expect(runs.runs.map((run) => [run.outcome, run.errorCode])).toEqual([
      ['succeeded', null],
      ['refused', 'idempotency_replayed'],
    ]);
  });

  it('lets a retry run again after a refused call', async () => {
    const { gateway } = setup();
    const request = tutoring({ agentConfigVersionId: UNAPPROVED });
    expect(await refusal(gateway.call(call(request, 'retry-key-0002')))).toBe(
      'agent_config_not_approved',
    );
    expect(await refusal(gateway.call(call(request, 'retry-key-0002')))).toBe(
      'agent_config_not_approved',
    );
  });

  it('refuses a key reused for another request, and a key still in use', async () => {
    const { gateway, idempotency } = setup();
    await gateway.call(call(tutoring(), 'retry-key-0003'));
    const other = tutoring({ messages: [{ role: 'user', content: 'Another question.' }] });
    expect(await refusal(gateway.call(call(other, 'retry-key-0003')))).toBe('idempotency_mismatch');

    const pending = call(tutoring(), 'retry-key-0004');
    await idempotency.claim(
      `${TENANT}:${CALLER.clientId}:retry-key-0004`,
      requestHash(pending.request),
    );
    expect(await refusal(gateway.call(pending))).toBe('idempotency_in_progress');
  });

  it('keeps keys apart per tenant', async () => {
    const { gateway } = setup();
    await gateway.call(call(tutoring(), 'retry-key-0005'));
    const elsewhere = tutoring({ tenantId: '019b2a00-0000-7000-8000-00000000000b' });
    await expect(gateway.call(call(elsewhere, 'retry-key-0005'))).resolves.toMatchObject({
      modelId: 'fake-tutor-1',
    });
  });

  it('fails closed when the idempotency store is down', async () => {
    const { gateway, idempotency, provider } = setup();
    idempotency.failing = true;
    expect(await refusal(gateway.call(call()))).toBe('idempotency_unavailable');
    expect(provider.requests).toEqual([]);
  });
});
