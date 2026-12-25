import { FastifyOtelInstrumentation } from '@fastify/otel';
import { context, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-proto';
import { registerInstrumentations } from '@opentelemetry/instrumentation';
import { HttpInstrumentation } from '@opentelemetry/instrumentation-http';
import { resourceFromAttributes } from '@opentelemetry/resources';
import {
  AlwaysOnSampler,
  BatchSpanProcessor,
  ConsoleSpanExporter,
  SimpleSpanProcessor,
  TracerProvider,
  type Span,
  type SpanProcessor,
} from '@opentelemetry/sdk-trace';
import type { AppConfig } from '../config/config.js';
import { CORRELATION_ID_HEADER, parseClientRequestId } from '../http/correlation-id.js';

/**
 * The tracing settings: the same three in the API's and the worker's
 * configuration, so each process's preload passes its own parsed settings.
 */
export type TracingConfig = Pick<
  AppConfig,
  'OTEL_SERVICE_NAME' | 'OTEL_TRACES_EXPORTER' | 'OTEL_EXPORTER_OTLP_TRACES_ENDPOINT'
>;

/** Span attribute that holds the request's correlation ID (NFR-10). */
export const CORRELATION_ID_ATTRIBUTE = 'app.correlation_id';
/** Span attribute with the caller's validated x-request-id, if any. */
export const CLIENT_REQUEST_ID_ATTRIBUTE = 'app.client_request_id';

/**
 * Attributes never exported: full URLs and query strings (may hold tokens or
 * emails), client IP addresses and user agents (personal data, decision
 * 2026-12-17). Old and stable semantic-convention names are both listed.
 * The query string is also cut from url.path.
 */
export const DROPPED_SPAN_ATTRIBUTES: readonly string[] = [
  'url.full',
  'url.query',
  'http.url',
  'http.target',
  'client.address',
  'client.port',
  'network.peer.address',
  'network.peer.port',
  'net.peer.ip',
  'net.peer.port',
  'net.sock.peer.addr',
  'net.sock.peer.port',
  'http.client_ip',
  'user_agent.original',
  'http.user_agent',
];

/** Removes DROPPED_SPAN_ATTRIBUTES before any exporter sees the span. */
class DropAttributesProcessor implements SpanProcessor {
  onStart(): void {}

  onEnding(span: Span): void {
    const attributes = span.attributes as Record<string, unknown>;
    for (const name of DROPPED_SPAN_ATTRIBUTES) delete attributes[name];
    // @fastify/otel puts the raw URL (with its query string) in url.path.
    const path = attributes['url.path'];
    if (typeof path === 'string' && path.includes('?')) {
      attributes['url.path'] = path.slice(0, path.indexOf('?'));
    }
  }

  onEnd(): void {}

  forceFlush(): Promise<void> {
    return Promise.resolve();
  }

  shutdown(): Promise<void> {
    return Promise.resolve();
  }
}

let running: { shutdown: () => Promise<void> } | undefined;

function exportProcessorsFor(config: TracingConfig): SpanProcessor[] {
  switch (config.OTEL_TRACES_EXPORTER) {
    case 'otlp':
      return [
        new BatchSpanProcessor({
          exporter: new OTLPTraceExporter({ url: config.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT }),
        }),
      ];
    case 'console':
      return [new SimpleSpanProcessor({ exporter: new ConsoleSpanExporter() })];
    case 'none':
      return [];
  }
}

/**
 * Starts tracing. Must run before Fastify is loaded: the preload files
 * `register.ts` (API) and `register-worker.ts` (worker) call it through
 * `node --import`. Returns false (and starts
 * nothing) when tracing is off.
 *
 * No propagator is registered, on purpose (decision 2026-12-17): incoming
 * `traceparent`, `tracestate` and `baggage` from public clients are ignored,
 * so every request starts a new root trace and no baggage flows on. Add the
 * W3C propagators only for trusted internal callers, when they exist.
 * Environment-based SDK configuration is not used: only this function and the
 * Zod schema decide what is traced and where it goes.
 *
 * @param exportProcessors overrides the exporter chosen by config (tests pass
 *   an in-memory exporter here). Attribute dropping always applies first.
 */
export function startTracing(config: TracingConfig, exportProcessors?: SpanProcessor[]): boolean {
  if (running !== undefined) return true;
  const processors = exportProcessors ?? exportProcessorsFor(config);
  if (processors.length === 0) return false;

  const provider = new TracerProvider({
    resource: resourceFromAttributes({ 'service.name': config.OTEL_SERVICE_NAME }),
    // Root spans only (no remote parent is ever extracted); sample them all.
    sampler: new AlwaysOnSampler(),
    spanProcessors: [new DropAttributesProcessor(), ...processors],
  });
  const contextManager = new AsyncLocalStorageContextManager().enable();
  context.setGlobalContextManager(contextManager);
  trace.setGlobalTracerProvider(provider);

  const unregister = registerInstrumentations({
    tracerProvider: provider,
    instrumentations: [
      new HttpInstrumentation(),
      new FastifyOtelInstrumentation({
        registerOnInitialization: true,
        requestHook: (span, request) => {
          // request.id is the server correlation ID (see createFastifyAdapter).
          span.setAttribute(CORRELATION_ID_ATTRIBUTE, request.id);
          const { clientRequestId } = parseClientRequestId(request.headers[CORRELATION_ID_HEADER]);
          if (clientRequestId !== undefined) {
            span.setAttribute(CLIENT_REQUEST_ID_ATTRIBUTE, clientRequestId);
          }
        },
      }),
    ],
  });

  running = {
    shutdown: async () => {
      unregister();
      await provider.shutdown();
      trace.disable();
      context.disable();
    },
  };
  return true;
}

export function isTracingStarted(): boolean {
  return running !== undefined;
}

/** Flushes buffered spans and stops tracing. Safe to call when not started. */
export async function shutdownTracing(): Promise<void> {
  const current = running;
  running = undefined;
  await current?.shutdown();
}
