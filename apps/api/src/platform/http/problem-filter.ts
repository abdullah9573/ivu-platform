import { STATUS_CODES } from 'node:http';
import {
  Catch,
  HttpException,
  Logger,
  type ArgumentsHost,
  type ExceptionFilter,
} from '@nestjs/common';
import { ZodValidationException } from 'nestjs-zod';
import { getCorrelationId } from '../context/correlation-context.js';

// The standard error shape (RFC 9457 problem details; Milestone 0 task 14;
// threat model API-5, PG-8; contract ProblemSchema in @ivu/contracts). One
// global filter turns every error into
//   { type: 'about:blank', title, status, code, correlationId, errors? }
// with the media type application/problem+json:
//
// - an HttpException keeps its status; its `code` is used when it is a
//   fixed machine code (for example `idempotency.request_mismatch`),
//   otherwise the status gives one (`not_found`, `rate_limited`, ...);
// - a refused request body, query or path (Zod) is 400 `validation_failed`
//   with the path and issue code of each refused field, never its value;
// - a 4xx HttpException may name refused fields itself (`errors`, path and
//   code only, for example the missing fields of an incomplete application,
//   CMS-ADM-02, Milestone 1 task 24); only well-formed entries pass;
// - Fastify's own refusals (413 body too large, 415 media type, 400 bad
//   JSON) keep their status;
// - anything else is 500 `internal` with the correlation ID only: no
//   message, SQL error, constraint name or stack reaches the client, and the
//   log gets the error's name and code only (a database message can quote
//   a value, TOP-8).
// Headers set before the throw (WWW-Authenticate, Retry-After, CORS) stay.

/** The fixed code per status when the exception names none. */
const STATUS_CODE_NAMES: Readonly<Record<number, string>> = {
  400: 'bad_request',
  401: 'unauthorized',
  403: 'forbidden',
  404: 'not_found',
  405: 'method_not_allowed',
  409: 'conflict',
  413: 'payload_too_large',
  415: 'unsupported_media_type',
  422: 'unprocessable',
  429: 'rate_limited',
  500: 'internal',
  503: 'service_unavailable',
};

const CODE = /^[a-z][a-z0-9_.]{0,99}$/;
const MAX_FIELD_ERRORS = 50;
/** A field path an exception may name: dotted names and indexes, never a value. */
const FIELD_PATH = /^[A-Za-z0-9_.]{1,200}$/;
/** A field issue code (ProblemFieldSchema). */
const FIELD_CODE = /^[a-z][a-z0-9_]{0,63}$/;

/** One refused field: path and issue code only. */
interface FieldError {
  readonly path: string;
  readonly code: string;
}

/** The problem details body (the ProblemSchema contract). */
export interface ProblemBody {
  readonly type: 'about:blank';
  readonly title: string;
  readonly status: number;
  readonly code: string;
  readonly correlationId: string;
  readonly errors?: readonly FieldError[];
}

interface ProblemReply {
  readonly sent?: boolean;
  status(code: number): ProblemReply;
  header(name: string, value: string): ProblemReply;
  send(body: unknown): unknown;
}

interface ZodIssueLike {
  readonly code?: unknown;
  readonly path?: readonly PropertyKey[];
  readonly keys?: readonly string[];
}

function fieldErrors(exception: ZodValidationException): FieldError[] {
  const error = exception.getZodError() as { issues?: readonly ZodIssueLike[] } | undefined;
  const issues = Array.isArray(error?.issues) ? error.issues : [];
  const result: FieldError[] = [];
  for (const issue of issues) {
    const code = typeof issue.code === 'string' && CODE.test(issue.code) ? issue.code : 'invalid';
    const base = (issue.path ?? []).map(String);
    // An unknown key is named by its own path (the client sent it).
    const keys = code === 'unrecognized_keys' && Array.isArray(issue.keys) ? issue.keys : [null];
    for (const key of keys) {
      const path = (key === null ? base : [...base, String(key)]).join('.').slice(0, 200);
      result.push({ path, code });
      if (result.length >= MAX_FIELD_ERRORS) return result;
    }
  }
  return result;
}

/** Field errors a 4xx HttpException names itself: well-formed path and code only. */
function namedFieldErrors(exception: HttpException): FieldError[] | undefined {
  const response = exception.getResponse();
  const errors =
    typeof response === 'object' && response !== null
      ? (response as { errors?: unknown }).errors
      : undefined;
  if (!Array.isArray(errors)) return undefined;
  const result: FieldError[] = [];
  for (const entry of errors as unknown[]) {
    const path = (entry as { path?: unknown } | null)?.path;
    const code = (entry as { code?: unknown } | null)?.code;
    if (typeof path !== 'string' || !FIELD_PATH.test(path)) continue;
    if (typeof code !== 'string' || !FIELD_CODE.test(code)) continue;
    result.push({ path, code });
    if (result.length >= MAX_FIELD_ERRORS) break;
  }
  return result.length === 0 ? undefined : result;
}

function statusOf(exception: unknown): number {
  if (exception instanceof HttpException) return exception.getStatus();
  // Fastify's own errors (body too large, bad media type, bad JSON) carry a
  // statusCode; only client errors are passed through.
  const status = (exception as { statusCode?: unknown } | null)?.statusCode;
  return typeof status === 'number' && status >= 400 && status < 500 ? status : 500;
}

function codeOf(exception: unknown, status: number): string {
  if (exception instanceof ZodValidationException) return 'validation_failed';
  if (exception instanceof HttpException && status < 500) {
    const response = exception.getResponse();
    const code =
      typeof response === 'object' && response !== null
        ? (response as { code?: unknown }).code
        : undefined;
    if (typeof code === 'string' && CODE.test(code)) return code;
  }
  return STATUS_CODE_NAMES[status] ?? `http_${status}`;
}

/** Builds the problem body of an error (exported for tests). */
export function problemFor(exception: unknown, correlationId: string): ProblemBody {
  const status = statusOf(exception);
  const errors =
    exception instanceof ZodValidationException
      ? fieldErrors(exception)
      : exception instanceof HttpException && status < 500
        ? namedFieldErrors(exception)
        : undefined;
  return {
    type: 'about:blank',
    title: STATUS_CODES[status] ?? 'Error',
    status,
    code: codeOf(exception, status),
    correlationId,
    ...(errors !== undefined ? { errors } : {}),
  };
}

/** The global exception filter of the API (registered by configureApiApp). */
@Catch()
export class ProblemExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger('Http');

  catch(exception: unknown, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    const reply = http.getResponse<ProblemReply>();
    // Errors raised while Fastify reads the body run outside the correlation
    // context; the request's own id (the same server UUIDv7) stands in.
    const requestId = http.getRequest<{ id?: unknown } | undefined>()?.id;
    const body = problemFor(
      exception,
      getCorrelationId() ?? (typeof requestId === 'string' ? requestId : 'unknown'),
    );
    if (body.status >= 500) {
      // Name and code only: messages can quote values (TOP-8, API-5).
      const name = exception instanceof Error ? exception.name : typeof exception;
      const code = (exception as { code?: unknown } | null)?.code;
      this.logger.error(
        { errorName: name, errorCode: typeof code === 'string' ? code.slice(0, 64) : undefined },
        'Request failed with a server error',
      );
    }
    if (reply.sent === true) return;
    reply
      .status(body.status)
      .header('content-type', 'application/problem+json; charset=utf-8')
      .header('cache-control', 'no-store')
      .send(body);
  }
}
