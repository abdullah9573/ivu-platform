import {
  Injectable,
  InternalServerErrorException,
  Logger,
  type CallHandler,
  type ExecutionContext,
  type NestInterceptor,
  type PipeTransform,
  type Type,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { createZodValidationPipe } from 'nestjs-zod';
import { map, type Observable } from 'rxjs';
import type * as z from 'zod';

// The API contract of each route (architecture: "Zod schemas -> OpenAPI";
// Milestone 0 task 14; threat model API-4, API-5, TOP-8). Requests are
// validated by nestjs-zod DTOs (createZodDto over the schemas in
// @ivu/contracts) through the global validation pipe; the schemas are strict,
// so an unknown key is refused with 400. Responses are declared with
// @ApiRoute() and checked on the way out: a body that breaks its schema
// (an extra field, a missing one) is a bug and answers 500 instead of
// leaking what the schema does not list. The OpenAPI document is built
// from the same declarations (openapi.ts).

/** What a route answers on success. */
export interface ApiRouteContract {
  /** One line for the OpenAPI document. */
  readonly summary: string;
  /**
   * The success status (201 for a creation; 202 for an accepted request
   * that answers nothing, as the public inquiry of Milestone 1 task 33).
   */
  readonly status: 200 | 201 | 202 | 204;
  /** The success body schema; omitted for 202 without a body and 204. */
  readonly response?: z.ZodType;
  /** Error statuses the route may answer besides 400, 401, 429 and 500. */
  readonly errors?: readonly (403 | 404 | 409 | 413 | 415 | 422 | 503)[];
}

/** Route metadata read by the response check and the OpenAPI builder. */
export const ApiRouteMetadata = Reflector.createDecorator<ApiRouteContract>();

/** Declares a route's success contract (and makes it part of the OpenAPI document). */
export const ApiRoute = (contract: ApiRouteContract): MethodDecorator => ApiRouteMetadata(contract);

/**
 * The global validation pipe: nestjs-zod checks every @Body(), @Query() and
 * @Param() whose type is a Zod DTO and throws ZodValidationException (400,
 * mapped to the problem shape by ProblemExceptionFilter).
 */
export const ApiValidationPipe: Type<PipeTransform> = createZodValidationPipe();

/**
 * Checks every response body against its route's declared schema
 * (registered first, so it runs last on the way out, after the idempotency
 * interceptor has unwrapped the body).
 */
@Injectable()
export class ResponseContractInterceptor implements NestInterceptor {
  private readonly logger = new Logger('Http');

  constructor(private readonly reflector: Reflector) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const contract = this.reflector.get(ApiRouteMetadata, context.getHandler());
    const schema = contract?.response;
    if (schema === undefined) return next.handle();
    return next.handle().pipe(
      map((body: unknown) => {
        const parsed = schema.safeParse(body);
        if (parsed.success) return parsed.data;
        // Paths and codes only: the body may hold data the schema does not allow.
        this.logger.error(
          {
            issues: parsed.error.issues
              .slice(0, 10)
              .map((issue) => `${issue.path.join('.')}:${issue.code}`),
          },
          'Response broke its declared contract',
        );
        throw new InternalServerErrorException({ code: 'contract.response_invalid' });
      }),
    );
  }
}
