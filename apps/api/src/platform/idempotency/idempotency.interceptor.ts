import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  createParamDecorator,
  Injectable,
  UnprocessableEntityException,
  type CallHandler,
  type ExecutionContext,
  type NestInterceptor,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { catchError, map, throwError, type Observable } from 'rxjs';
import {
  IdempotencyError,
  idempotencyRequestHash,
  parseIdempotencyKey,
  type IdempotencyRequest,
  type IdempotentOutcome,
} from './idempotency.js';

// The HTTP side of idempotency (SRS §19; database design D13; threat model
// OBX-5). On a route marked @Idempotent() the interceptor requires an
// `Idempotency-Key` header, hashes the method, route pattern and body, and
// hands the handler an IdempotencyRequest. The handler runs its work through
// executeIdempotent() in its own transaction (only it knows the tenant and
// the person) and returns idempotentResponse(); the interceptor then sets the
// stored status code and the `Idempotency-Replayed` header. The hash covers
// the method, the route pattern, the path parameters, the query and the body,
// so the same key on another object is a different request (review B1). A
// reused key with another request becomes 422; a missing or malformed key 400.

/** Header that carries the client key. */
export const IDEMPOTENCY_KEY_HEADER = 'idempotency-key';
/** Response header: `true` when the result is a replay of the first request. */
export const IDEMPOTENCY_REPLAYED_HEADER = 'idempotency-replayed';

/** Marks a state-changing route that accepts and requires an idempotency key. */
export const IdempotentMetadata = Reflector.createDecorator<true>();
export const Idempotent = (): MethodDecorator => IdempotentMetadata(true);

interface IdempotentHttpRequest {
  method: string;
  headers: Record<string, string | string[] | undefined>;
  params?: unknown;
  query?: unknown;
  body?: unknown;
  routeOptions?: { url?: string };
  idempotency?: IdempotencyRequest;
}

interface HttpReply {
  status(code: number): unknown;
  header(name: string, value: string): unknown;
}

const RESPONSE = Symbol('idempotent-response');

/** What an @Idempotent() handler returns: the outcome and the body to send. */
export interface IdempotentResponse<B> {
  readonly [RESPONSE]: true;
  readonly outcome: IdempotentOutcome<unknown>;
  readonly body: B;
}

/**
 * Wraps a handler's outcome. The body of a replay must be rebuilt from the
 * stored resource id (no response body is stored, D13), for example by
 * reading the resource again.
 */
export function idempotentResponse<B>(
  outcome: IdempotentOutcome<unknown>,
  body: B,
): IdempotentResponse<B> {
  return { [RESPONSE]: true, outcome, body };
}

function isIdempotentResponse(value: unknown): value is IdempotentResponse<unknown> {
  return typeof value === 'object' && value !== null && RESPONSE in value;
}

/** Injects the IdempotencyRequest the interceptor built for this request. */
export const CurrentIdempotencyRequest = createParamDecorator(
  (_data: unknown, context: ExecutionContext): IdempotencyRequest | undefined =>
    context.switchToHttp().getRequest<IdempotentHttpRequest>().idempotency,
);

/** Global interceptor; inactive on routes without @Idempotent(). */
@Injectable()
export class IdempotencyInterceptor implements NestInterceptor {
  constructor(private readonly reflector: Reflector) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (this.reflector.get(IdempotentMetadata, context.getHandler()) !== true) {
      return next.handle();
    }
    const http = context.switchToHttp();
    const request = http.getRequest<IdempotentHttpRequest>();
    const reply = http.getResponse<HttpReply>();
    try {
      const header = request.headers[IDEMPOTENCY_KEY_HEADER];
      const key = parseIdempotencyKey(Array.isArray(header) ? undefined : header);
      const pattern = request.routeOptions?.url ?? '';
      const route = `${request.method.toUpperCase()} ${pattern}`;
      request.idempotency = {
        key,
        route,
        requestHash: idempotencyRequestHash({
          method: request.method.toUpperCase(),
          route: pattern,
          params: request.params,
          query: request.query,
          body: request.body,
        }),
      };
    } catch (error) {
      return throwError(() => toHttpError(error));
    }
    return next.handle().pipe(
      map((value) => {
        if (!isIdempotentResponse(value)) return value;
        reply.status(value.outcome.result.statusCode);
        reply.header(IDEMPOTENCY_REPLAYED_HEADER, String(value.outcome.replayed));
        return value.body;
      }),
      catchError((error: unknown) => throwError(() => toHttpError(error))),
    );
  }
}

function toHttpError(error: unknown): unknown {
  if (!(error instanceof IdempotencyError)) return error;
  switch (error.code) {
    case 'idempotency.request_mismatch':
      return new UnprocessableEntityException({
        code: error.code,
        message: 'this idempotency key was used with a different request',
      });
    case 'idempotency.key_invalid':
      return new BadRequestException({
        code: error.code,
        message: 'send an Idempotency-Key header of 8 to 128 letters, digits, _ . : or -',
      });
    case 'idempotency.in_progress':
      return new ConflictException({
        code: error.code,
        message: 'a request with this idempotency key is still running; retry later',
      });
    case 'idempotency.principal_mismatch':
      // Keys belong to a person; service principals get them with tasks 12-13.
      return new ForbiddenException({
        code: error.code,
        message: 'this caller cannot use idempotency keys',
      });
    case 'idempotency.body_not_json':
      return new BadRequestException({ code: error.code, message: 'the body is not plain JSON' });
    default:
      // A route or result the server built wrongly: a bug, not the client's fault.
      return error;
  }
}
