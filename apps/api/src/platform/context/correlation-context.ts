import { isSpanContextValid, trace } from '@opentelemetry/api';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createUuidV7, isValidCorrelationId } from '../http/correlation-id.js';

export interface CorrelationContext {
  /** Server-generated UUIDv7; the ID every log line and span carries. */
  readonly correlationId: string;
  /** The caller's validated x-request-id; for support lookups only. */
  readonly clientRequestId?: string;
  /** Set when the caller sent an invalid x-request-id (value not kept). */
  readonly clientRequestIdRejected?: true;
  /** Set when a job carried an invalid correlation ID that was replaced. */
  readonly correlationIdReplaced?: true;
}

export interface ClientRequestFields {
  readonly clientRequestId?: string | undefined;
  readonly clientRequestIdRejected?: boolean;
}

const storage = new AsyncLocalStorage<CorrelationContext>();

/**
 * Runs `fn` with a correlation ID that every log line inside it carries.
 * HTTP requests enter it automatically with a new server ID. Background jobs
 * (BullMQ, later) pass the server ID stored in the job data when the job was
 * queued; a missing or invalid value gets a new UUIDv7, so a job is always
 * traceable.
 */
export function runWithCorrelationId<T>(
  correlationId: string | undefined,
  fn: () => T,
  client: ClientRequestFields = {},
): T {
  const valid = correlationId !== undefined && isValidCorrelationId(correlationId);
  const context: CorrelationContext = {
    correlationId: valid ? correlationId.toLowerCase() : createUuidV7(),
    ...(correlationId !== undefined && !valid ? { correlationIdReplaced: true } : {}),
    ...(client.clientRequestId === undefined ? {} : { clientRequestId: client.clientRequestId }),
    ...(client.clientRequestIdRejected === true ? { clientRequestIdRejected: true } : {}),
  };
  return storage.run(context, fn);
}

/** The correlation ID of the current request or job, if there is one. */
export function getCorrelationId(): string | undefined {
  return storage.getStore()?.correlationId;
}

/** The full correlation context (with the client ID fields), if any. */
export function getCorrelationContext(): CorrelationContext | undefined {
  return storage.getStore();
}

/** What a queued job stores so its run continues the same request story. */
export interface JobContext {
  readonly correlationId: string;
  /** W3C traceparent of the active span, to link the job's trace (task 10). */
  readonly traceparent?: string;
}

/**
 * Captures the current correlation ID and, when a span is active, its W3C
 * traceparent. Call it when queueing a job; the worker passes correlationId
 * to runWithCorrelationId. Returns undefined outside a request or job.
 */
export function captureJobContext(): JobContext | undefined {
  const correlationId = getCorrelationId();
  if (correlationId === undefined) return undefined;
  const spanContext = trace.getActiveSpan()?.spanContext();
  if (spanContext === undefined || !isSpanContextValid(spanContext)) return { correlationId };
  const flags = (spanContext.traceFlags & 0xff).toString(16).padStart(2, '0');
  return {
    correlationId,
    traceparent: `00-${spanContext.traceId}-${spanContext.spanId}-${flags}`,
  };
}
