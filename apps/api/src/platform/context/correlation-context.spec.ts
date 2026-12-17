import { context, trace, TraceFlags } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import {
  captureJobContext,
  getCorrelationContext,
  getCorrelationId,
  runWithCorrelationId,
} from './correlation-context.js';

const KNOWN_ID = '6f1c2a34-5b6d-4e7f-8a9b-0c1d2e3f4a5b';

describe('correlation context for jobs and requests (NFR-10)', () => {
  it('has no correlation ID outside a context', () => {
    expect(getCorrelationId()).toBeUndefined();
  });

  it('keeps a valid ID across awaits inside the context', async () => {
    const seen = await runWithCorrelationId(KNOWN_ID, async () => {
      await new Promise((resolve) => setTimeout(resolve, 1));
      return getCorrelationId();
    });

    expect(seen).toBe(KNOWN_ID);
    expect(getCorrelationId()).toBeUndefined();
  });

  it('marks the context when a job carried an invalid ID that was replaced', () => {
    const replaced = runWithCorrelationId('not-a-uuid', () => getCorrelationContext());
    const missing = runWithCorrelationId(undefined, () => getCorrelationContext());
    const kept = runWithCorrelationId(KNOWN_ID, () => getCorrelationContext());

    expect(replaced?.correlationIdReplaced).toBe(true);
    expect(missing).not.toHaveProperty('correlationIdReplaced');
    expect(kept).not.toHaveProperty('correlationIdReplaced');
  });

  it('starts a new UUIDv7 when a job carries no ID or an invalid one', () => {
    const fromMissing = runWithCorrelationId(undefined, () => getCorrelationId());
    const fromInvalid = runWithCorrelationId('not-a-uuid', () => getCorrelationId());

    expect(fromMissing).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(fromInvalid).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(fromInvalid).not.toBe(fromMissing);
  });

  it('keeps parallel contexts apart', async () => {
    const otherId = '019b7ca9-8f2e-7000-8000-000000000001';
    const [first, second] = await Promise.all([
      runWithCorrelationId(KNOWN_ID, async () => {
        await new Promise((resolve) => setTimeout(resolve, 2));
        return getCorrelationId();
      }),
      runWithCorrelationId(otherId, async () => getCorrelationId()),
    ]);

    expect(first).toBe(KNOWN_ID);
    expect(second).toBe(otherId);
  });

  it('carries a validated client request ID next to, never instead of, the correlation ID', () => {
    const clientId = '019b7ca9-8f2e-7000-8000-000000000002';

    const context = runWithCorrelationId(KNOWN_ID, () => getCorrelationContext(), {
      clientRequestId: clientId,
    });

    expect(context).toEqual({ correlationId: KNOWN_ID, clientRequestId: clientId });
  });
});

describe('captureJobContext (for queued jobs, task 10)', () => {
  const contextManager = new AsyncLocalStorageContextManager();

  beforeAll(() => {
    context.setGlobalContextManager(contextManager.enable());
  });

  afterAll(() => {
    context.disable();
  });

  it('returns nothing outside a request or job', () => {
    expect(captureJobContext()).toBeUndefined();
  });

  it('captures the correlation ID and the W3C traceparent of the active span', () => {
    const span = trace.wrapSpanContext({
      traceId: '0af7651916cd43dd8448eb211c80319c',
      spanId: 'b7ad6b7169203331',
      traceFlags: TraceFlags.SAMPLED,
    });

    const captured = runWithCorrelationId(KNOWN_ID, () =>
      context.with(trace.setSpan(context.active(), span), () => captureJobContext()),
    );

    expect(captured).toEqual({
      correlationId: KNOWN_ID,
      traceparent: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01',
    });
  });

  it('captures only the correlation ID when no span is active', () => {
    const captured = runWithCorrelationId(KNOWN_ID, () => captureJobContext());

    expect(captured).toEqual({ correlationId: KNOWN_ID });
  });
});
