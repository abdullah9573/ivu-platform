import { Body, Controller, HttpCode, Inject, Logger, Post, Req, UseGuards } from '@nestjs/common';
import {
  CALL_SCOPE_HEADER,
  IDEMPOTENCY_KEY_PATTERN,
  ModelCallBodySchema,
  type CallScope,
  type ModelCallBody,
  type ModelCallResponse,
} from '@ivu/contracts';
import { CallScopeVerifier, InvalidCallScopeError } from '../../auth/call-scope-verifier.js';
import { ServiceAuthGuard, type AuthenticatedRequest } from '../../auth/service-auth.guard.js';
import { ProblemException } from '../../http/problem.js';
import { ModelGateway } from '../application/model-gateway.js';
import { ModelCallError } from '../domain/model-call-error.js';

/** A request with its correlation ID (app.ts). */
interface GatewayRequest extends AuthenticatedRequest {
  correlationId?: string;
}

/**
 * `POST /v1/model-calls`: the one call path (Milestone 2 task 17). The
 * calling service signs in with its service token; the tenant, person,
 * student and purpose come only from the scope token the API signed for
 * this request (task 18a). Logs the run outcome by code only: never the
 * messages, the terms or the answer.
 */
@Controller('v1/model-calls')
@UseGuards(ServiceAuthGuard)
export class ModelCallsController {
  private readonly logger = new Logger('ModelCalls');

  constructor(
    @Inject(ModelGateway) private readonly gateway: ModelGateway,
    @Inject(CallScopeVerifier) private readonly scopes: CallScopeVerifier,
  ) {}

  @Post()
  @HttpCode(201)
  async create(@Body() body: unknown, @Req() request: GatewayRequest): Promise<ModelCallResponse> {
    const caller = request.caller;
    if (caller === undefined) throw new ProblemException(401, 'unauthenticated');
    const parsed = parseBody(body);
    const scope = await this.verifyScope(request.headers[CALL_SCOPE_HEADER]);
    const idempotencyKey = request.headers['idempotency-key'];
    if (typeof idempotencyKey !== 'string' || !IDEMPOTENCY_KEY_PATTERN.test(idempotencyKey)) {
      throw new ProblemException(400, 'idempotency_key_required');
    }
    try {
      const response = await this.gateway.call({
        caller,
        request: { ...parsed, ...scope },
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

  /** The verified scope; a missing or invalid token is a plain 401 (reason logged only). */
  private async verifyScope(header: string | string[] | undefined): Promise<CallScope> {
    if (typeof header !== 'string') throw new ProblemException(401, 'call_scope_invalid');
    try {
      return await this.scopes.verify(header);
    } catch (error) {
      const reason = error instanceof InvalidCallScopeError ? error.reason : 'unknown';
      this.logger.warn(`call scope refused: ${reason}`);
      throw new ProblemException(401, 'call_scope_invalid');
    }
  }
}

/** The strict body, or a 400 with the refused fields (paths and codes only). */
function parseBody(body: unknown): ModelCallBody {
  const parsed = ModelCallBodySchema.safeParse(body);
  if (parsed.success) return parsed.data;
  const fields = parsed.error.issues.slice(0, 50).map((issue) => ({
    path: issue.path.join('.').slice(0, 200),
    code: issue.code,
  }));
  throw new ProblemException(400, 'validation_failed', fields);
}
