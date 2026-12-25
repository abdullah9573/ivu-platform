import { Body, Controller, HttpCode, Inject, Logger, Post, Req, UseGuards } from '@nestjs/common';
import {
  IDEMPOTENCY_KEY_PATTERN,
  ModelCallRequestSchema,
  type ModelCallResponse,
} from '@ivu/contracts';
import { ServiceAuthGuard, type AuthenticatedRequest } from '../../auth/service-auth.guard.js';
import { ProblemException } from '../../http/problem.js';
import { ModelGateway } from '../application/model-gateway.js';
import { ModelCallError } from '../domain/model-call-error.js';

/** A request with its correlation ID (main.ts). */
interface GatewayRequest extends AuthenticatedRequest {
  correlationId?: string;
}

/**
 * `POST /v1/model-calls`: the one call path (Milestone 2 task 17). Logs
 * the run outcome by code only: never the messages, the terms or the answer.
 */
@Controller('v1/model-calls')
@UseGuards(ServiceAuthGuard)
export class ModelCallsController {
  private readonly logger = new Logger('ModelCalls');

  constructor(@Inject(ModelGateway) private readonly gateway: ModelGateway) {}

  @Post()
  @HttpCode(201)
  async create(@Body() body: unknown, @Req() request: GatewayRequest): Promise<ModelCallResponse> {
    const parsed = ModelCallRequestSchema.safeParse(body);
    if (!parsed.success) {
      const fields = parsed.error.issues.slice(0, 50).map((issue) => ({
        path: issue.path.join('.').slice(0, 200),
        code: issue.code,
      }));
      throw new ProblemException(400, 'validation_failed', fields);
    }
    // The scope in the body is asserted by an allow-listed internal caller.
    // TODO(M2-35): verify a signed per-request scope assertion from the API
    // instead (owner question on the trust model, decision log 2026-12-25).
    const caller = request.caller;
    if (caller === undefined) throw new ProblemException(401, 'unauthenticated');
    const idempotencyKey = request.headers['idempotency-key'];
    if (typeof idempotencyKey !== 'string' || !IDEMPOTENCY_KEY_PATTERN.test(idempotencyKey)) {
      throw new ProblemException(400, 'idempotency_key_required');
    }
    try {
      const response = await this.gateway.call({
        caller,
        request: parsed.data,
        idempotencyKey,
        correlationId: request.correlationId ?? '',
      });
      this.logger.log(`run ${response.runId} succeeded`);
      return response;
    } catch (error) {
      if (error instanceof ModelCallError) this.logger.warn(`model call ${error.code}`);
      throw error;
    }
  }
}
