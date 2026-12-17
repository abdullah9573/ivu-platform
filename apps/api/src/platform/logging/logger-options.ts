import { isSpanContextValid, trace } from '@opentelemetry/api';
import type { IncomingMessage } from 'node:http';
import type { LoggerOptions } from 'pino';
import type { Options as PinoHttpOptions } from 'pino-http';
import type { AppConfig } from '../config/config.js';
import { getCorrelationContext } from '../context/correlation-context.js';
import { routePatternOf } from '../http/request-route.js';

export const REDACTED = '[REDACTED]';
const TOO_DEEP = '[MaxDepth]';

// Field names whose values are secrets or personal data (SEC-08, NFR-10).
// Keys are compared after normalising: lower case, without '-' and '_', so
// `Authorization`, `set-cookie`, `X_API_KEY` and `date_of_birth` all match.
// Prefer logging IDs over personal data; this list is the safety net.
const SENSITIVE_KEYS = new Set(
  [
    // HTTP headers
    'authorization',
    'proxy-authorization',
    'cookie',
    'set-cookie',
    'x-api-key',
    'x-auth-token',
    'x-csrf-token',
    // Credentials
    'passwd',
    'pin',
    'otp',
    // Personal data (client IP and user agent are personal data too)
    'email',
    'phone',
    'phoneNumber',
    'mobile',
    'nationalId',
    'passport',
    'passportNumber',
    'dateOfBirth',
    'iban',
    'ip',
    'ipAddress',
    'clientIp',
    'remoteAddress',
    'x-forwarded-for',
    'x-real-ip',
    'forwarded',
    'user-agent',
  ].map(normaliseKey),
);
// Any key containing one of these is sensitive: password, newPassword,
// clientSecret, accessToken, refresh_token, x-csrf-token, apiKey ...
const SENSITIVE_PARTS = ['password', 'secret', 'token', 'apikey', 'credential'];
const MAX_DEPTH = 8;

function normaliseKey(key: string): string {
  return key.toLowerCase().replaceAll(/[-_]/g, '');
}

function isSensitiveKey(key: string): boolean {
  const normalised = normaliseKey(key);
  return (
    SENSITIVE_KEYS.has(normalised) || SENSITIVE_PARTS.some((part) => normalised.includes(part))
  );
}

interface ErrorSummary {
  type: string;
  message: string;
  stack?: string;
  code?: unknown;
}

/** Only type, message, stack and code: HTTP-client errors carry headers. */
function summariseError(error: unknown): ErrorSummary | unknown {
  if (typeof error !== 'object' || error === null) return error;
  const source = error as { name?: unknown; message?: unknown; stack?: unknown; code?: unknown };
  return {
    type: error.constructor?.name ?? (typeof source.name === 'string' ? source.name : 'Error'),
    message: typeof source.message === 'string' ? source.message : String(error),
    ...(typeof source.stack === 'string' ? { stack: source.stack } : {}),
    ...(source.code === undefined ? {} : { code: source.code }),
  };
}

/** Returns a redacted copy; never changes the caller's object. */
function censor(value: unknown, depth: number): unknown {
  if (typeof value !== 'object' || value === null) return value;
  if (value instanceof Error) return summariseError(value);
  if (value instanceof Date || Buffer.isBuffer(value)) return value;
  if (depth >= MAX_DEPTH) return TOO_DEEP;
  if (Array.isArray(value)) return value.map((item) => censor(item, depth + 1));
  const copy: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    copy[key] = isSensitiveKey(key) ? REDACTED : censor(item, depth + 1);
  }
  return copy;
}

// req, res and err have their own allow-list serializers (below); they hold
// raw Node objects that must not be copied here.
const SERIALIZED_KEYS = new Set(['req', 'res', 'err']);

function censorLogObject(object: Record<string, unknown>): Record<string, unknown> {
  const copy: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(object)) {
    if (SERIALIZED_KEYS.has(key)) copy[key] = value;
    else copy[key] = isSensitiveKey(key) ? REDACTED : censor(value, 1);
  }
  return copy;
}

/** Fields added to every log line: correlation ID and, when tracing, the trace. */
function contextFields(): Record<string, string | boolean> {
  const fields: Record<string, string | boolean> = {};
  const context = getCorrelationContext();
  if (context !== undefined) {
    fields.correlationId = context.correlationId;
    if (context.clientRequestId !== undefined) fields.clientRequestId = context.clientRequestId;
    if (context.clientRequestIdRejected === true) fields.clientRequestIdRejected = true;
    if (context.correlationIdReplaced === true) fields.correlationIdReplaced = true;
  }
  const spanContext = trace.getActiveSpan()?.spanContext();
  if (spanContext !== undefined && isSpanContextValid(spanContext)) {
    fields.trace_id = spanContext.traceId;
    fields.span_id = spanContext.spanId;
  }
  return fields;
}

export interface LoggerClock {
  /** Milliseconds since the Unix epoch. */
  now(): number;
}

const systemClock: LoggerClock = { now: () => Date.now() };

/** Base pino options shared by HTTP logging and any other logger. */
export function buildPinoOptions(
  config: AppConfig,
  { now }: LoggerClock = systemClock,
): LoggerOptions {
  return {
    level: config.LOG_LEVEL,
    base: { service: config.OTEL_SERVICE_NAME },
    timestamp: () => `,"time":"${new Date(now()).toISOString()}"`,
    formatters: {
      level: (label) => ({ level: label }),
      log: censorLogObject,
    },
    serializers: { err: summariseError },
    mixin: contextFields,
    // JSON everywhere except local development, where pino-pretty (a dev
    // dependency) prints readable lines.
    ...(config.NODE_ENV === 'development'
      ? { transport: { target: 'pino-pretty', options: { singleLine: true } } }
      : {}),
  };
}

// Request headers that may be logged. Everything else (authorization,
// cookies, user agent, forwarding headers with client IPs, the caller's
// x-request-id) is left out (SEC-08).
const LOGGED_REQUEST_HEADERS = ['host', 'content-type', 'content-length', 'accept'];

interface SerializedRequest {
  id?: unknown;
  method?: unknown;
  headers?: Record<string, unknown>;
  raw?: IncomingMessage;
}

/** Request log: id, method, route pattern and allow-listed headers only. */
function serializeRequest(req: SerializedRequest): Record<string, unknown> {
  const headers: Record<string, unknown> = {};
  for (const name of LOGGED_REQUEST_HEADERS) {
    const value = req.headers?.[name];
    if (value !== undefined) headers[name] = value;
  }
  return {
    id: req.id,
    method: req.method,
    // The pattern (`/users/:id`), never the URL with its query string.
    route: req.raw === undefined ? undefined : routePatternOf(req.raw),
    headers,
  };
}

/** Options for pino-http, used by nestjs-pino for request logs. */
export function buildPinoHttpOptions(config: AppConfig, clock?: LoggerClock): PinoHttpOptions {
  const base = buildPinoOptions(config, clock);
  return {
    ...base,
    // Fastify already set req.id to the server correlation ID.
    genReqId: (req: IncomingMessage & { id?: unknown }) =>
      typeof req.id === 'string' ? req.id : (getCorrelationContext()?.correlationId ?? 'unknown'),
    serializers: {
      ...base.serializers,
      req: serializeRequest,
      res: (res: { statusCode?: unknown }) => ({ statusCode: res.statusCode }),
    },
    customLogLevel: (_req, res, error) => {
      if (error !== undefined || res.statusCode >= 500) return 'error';
      if (res.statusCode >= 400) return 'warn';
      return 'info';
    },
  };
}
