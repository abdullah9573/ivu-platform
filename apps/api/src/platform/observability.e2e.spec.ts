import 'reflect-metadata';
import { Body, Controller, Get, Logger, Module, Post } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { Logger as PinoNestLogger } from 'nestjs-pino';
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  type ReadableSpan,
} from '@opentelemetry/sdk-trace';
import { propagation } from '@opentelemetry/api';
import { Writable } from 'node:stream';
import { getCorrelationId } from './context/correlation-context.js';
import { parseConfig } from './config/config.js';
import { ConfigModule } from './config/config.module.js';
import { BodyLimit } from './http/body-limit.js';
import { createFastifyAdapter } from './http/fastify-adapter.js';
import { LoggingModule } from './logging/logging.module.js';
import {
  CLIENT_REQUEST_ID_ATTRIBUTE,
  CORRELATION_ID_ATTRIBUTE,
  shutdownTracing,
  startTracing,
} from './tracing/tracing.js';

// Routes that write application log lines, as real handlers will.
@Controller('probe')
class ProbeController {
  private readonly logger = new Logger(ProbeController.name);

  @Get()
  probe(): { ok: true } {
    this.logger.log('handling probe');
    return { ok: true };
  }

  @Post('echo')
  // The chunked-body test sends 256 KiB, above the 16 KiB default (task 14).
  @BodyLimit(512 * 1024)
  async echo(@Body() body: { size: number }): Promise<Record<string, unknown>> {
    await new Promise((resolve) => setTimeout(resolve, 1));
    this.logger.log('handling body');
    return {
      size: body.size,
      correlationId: getCorrelationId(),
      hasBaggage: propagation.getActiveBaggage() !== undefined,
    };
  }
}

@Module({ controllers: [ProbeController] })
class ProbeModule {}

const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe('correlation ID in logs and traces (NFR-10)', () => {
  const exporter = new InMemorySpanExporter();
  const logChunks: string[] = [];
  let app: NestFastifyApplication;

  beforeAll(async () => {
    const config = parseConfig({ NODE_ENV: 'test', LOG_LEVEL: 'info' });
    // Tracing must start before the Fastify instance is created.
    startTracing(config, [new SimpleSpanProcessor({ exporter })]);

    const destination = new Writable({
      write(chunk: Buffer, _encoding, callback) {
        logChunks.push(chunk.toString());
        callback();
      },
    });
    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot(config),
        LoggingModule.forRoot(config, destination),
        ProbeModule,
      ],
    }).compile();
    app = moduleRef.createNestApplication<NestFastifyApplication>(createFastifyAdapter(), {
      bufferLogs: true,
    });
    app.useLogger(app.get(PinoNestLogger));
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });

  afterAll(async () => {
    await app.close();
    await shutdownTracing();
  });

  beforeEach(() => {
    exporter.reset();
    logChunks.length = 0;
  });

  function logLines(): Record<string, unknown>[] {
    return logChunks
      .join('')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  }

  // The request span ends in Fastify's onResponse hook, which can run just
  // after inject() resolves, so wait for it briefly.
  async function requestSpanFor(correlationId: string): Promise<ReadableSpan> {
    return vi.waitFor(() => {
      const span = exporter
        .getFinishedSpans()
        .find((candidate) => candidate.attributes[CORRELATION_ID_ATTRIBUTE] === correlationId);
      if (span === undefined) throw new Error('Request span not exported yet.');
      return span;
    });
  }

  it('always uses a server UUIDv7 as correlation ID and keeps a valid client ID only as a separate field', async () => {
    const clientId = '6f1c2a34-5b6d-4e7f-8a9b-0c1d2e3f4a5b';

    const response = await app.inject({
      method: 'GET',
      url: '/probe',
      headers: { 'x-request-id': clientId },
    });

    expect(response.statusCode).toBe(200);
    const serverId = String(response.headers['x-request-id']);
    expect(serverId).toMatch(UUID_V7);
    expect(serverId).not.toBe(clientId);
    expect(response.headers['x-client-request-id']).toBe(clientId);

    const lines = logLines();
    expect(lines.map((line) => line.msg)).toEqual(['handling probe', 'request completed']);
    for (const line of lines) {
      expect(line.correlationId).toBe(serverId);
      expect(line.clientRequestId).toBe(clientId);
    }
    expect(lines[1]).toMatchObject({ req: { id: serverId } });

    const span = await requestSpanFor(serverId);
    expect(span.name).toBe('request');
    expect(span.attributes[CLIENT_REQUEST_ID_ATTRIBUTE]).toBe(clientId);
    // The log lines point to the same trace.
    expect(lines[0]?.trace_id).toBe(span.spanContext().traceId);
  });

  it('drops an invalid x-request-id, notes the rejection and never echoes the value', async () => {
    const invalid = 'not-a-uuid-fake-value-123';

    const response = await app.inject({
      method: 'GET',
      url: '/probe',
      headers: { 'x-request-id': invalid },
    });

    const serverId = String(response.headers['x-request-id']);
    expect(serverId).toMatch(UUID_V7);
    expect(response.headers).not.toHaveProperty('x-client-request-id');
    for (const line of logLines()) {
      expect(line.correlationId).toBe(serverId);
      expect(line).not.toHaveProperty('clientRequestId');
      expect(line.clientRequestIdRejected).toBe(true);
    }
    expect(logChunks.join('')).not.toContain(invalid);
    const span = await requestSpanFor(serverId);
    expect(span.attributes).not.toHaveProperty(CLIENT_REQUEST_ID_ATTRIBUTE);
    expect(JSON.stringify(span.attributes)).not.toContain(invalid);
  });

  it('generates a UUIDv7 when no x-request-id is sent, also for unknown routes', async () => {
    const response = await app.inject({ method: 'GET', url: '/does-not-exist' });

    expect(response.statusCode).toBe(404);
    expect(response.headers['x-request-id']).toMatch(UUID_V7);
  });

  it('never logs the authorization header or cookies of a request', async () => {
    await app.inject({
      method: 'GET',
      url: '/probe',
      headers: { authorization: 'Bearer fake-token-abc', cookie: 'session=fake-cookie' },
    });

    const text = logChunks.join('');
    expect(text).not.toContain('fake-token-abc');
    expect(text).not.toContain('fake-cookie');
  });

  it('keeps the correlation ID through body parsing for a request with a JSON body', async () => {
    // A real socket, with the body sent in chunks after the headers, so body
    // parsing runs in later I/O callbacks (inject() would hide the problem).
    await app.listen(0, '127.0.0.1');
    const url = await app.getUrl();
    const body = JSON.stringify({ size: 3, filler: 'x'.repeat(256 * 1024) });
    const chunks = [body.slice(0, 10), body.slice(10)];
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        const next = chunks.shift();
        if (next === undefined) return controller.close();
        await new Promise((resolve) => setTimeout(resolve, 20));
        controller.enqueue(new TextEncoder().encode(next));
      },
    });

    const response = await fetch(`${url}/probe/echo`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: stream,
      duplex: 'half',
    } as RequestInit);

    expect(response.status).toBe(201);
    const serverId = String(response.headers.get('x-request-id'));
    expect(await response.json()).toMatchObject({ size: 3, correlationId: serverId });
    const handlerLine = logLines().find((line) => line.msg === 'handling body');
    expect(handlerLine?.correlationId).toBe(serverId);
  });

  it('logs only the route pattern, method and allow-listed headers, never the query, IP or user agent (SEC-08)', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/probe?token=fake-query-token&email=student@example.com',
      headers: { 'user-agent': 'FakeAgent/1.0', 'x-forwarded-for': '192.0.2.10' },
      remoteAddress: '192.0.2.10',
    });

    const serverId = String(response.headers['x-request-id']);
    const completed = logLines().find((line) => line.msg === 'request completed');
    expect(completed?.req).toEqual({
      id: serverId,
      method: 'GET',
      route: '/probe',
      headers: { host: 'localhost:80' },
    });
    const span = await requestSpanFor(serverId);
    const spans = exporter
      .getFinishedSpans()
      .filter((candidate) => candidate.spanContext().traceId === span.spanContext().traceId);
    const exported = JSON.stringify([logChunks, spans.map((candidate) => candidate.attributes)]);
    for (const value of ['fake-query-token', 'student@example.com', 'FakeAgent', '192.0.2.10']) {
      expect(exported).not.toContain(value);
    }
  });

  it('ignores incoming traceparent and baggage from public clients', async () => {
    const remoteTraceId = '0af7651916cd43dd8448eb211c80319c';

    const response = await app.inject({
      method: 'POST',
      url: '/probe/echo',
      payload: { size: 1 },
      headers: {
        traceparent: `00-${remoteTraceId}-b7ad6b7169203331-01`,
        tracestate: 'vendor=fake',
        baggage: 'tenant=fake-tenant',
      },
    });

    expect(response.json()).toMatchObject({ hasBaggage: false });
    const span = await requestSpanFor(String(response.headers['x-request-id']));
    expect(span.spanContext().traceId).not.toBe(remoteTraceId);
    expect(span.parentSpanContext).toBeUndefined();
  });
});
