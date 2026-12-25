import { Body, Controller, HttpCode, Inject, Logger, Post, Req, UseGuards } from '@nestjs/common';
import { createHash } from 'node:crypto';
import {
  CALL_SCOPE_HEADER,
  canonicalJson,
  IDEMPOTENCY_KEY_PATTERN,
  ModelCallBodySchema,
  type CallScope,
  type ModelCallBody,
  type ModelCallResponse,
} from '@ivu/contracts';
import {
  CallScopeVerifier,
  InvalidCallScopeError,
  MAX_AGE_SECONDS,
  MAX_SCOPE_CLOCK_TOLERANCE_SECONDS,
  type VerifiedCallScope,
} from '../../auth/call-scope-verifier.js';
import { SCOPE_REPLAY_GUARD, type ScopeReplayGuard } from '../../auth/scope-replay-guard.js';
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
    @Inject(SCOPE_REPLAY_GUARD) private readonly replays: ScopeReplayGuard,
  ) {}

  @Post()
  @HttpCode(201)
  async create(@Body() body: unknown, @Req() request: GatewayRequest): Promise<ModelCallResponse> {
    const caller = request.caller;
    if (caller === undefined) throw new ProblemException(401, 'unauthenticated');
    const parsed = parseBody(body);
    const idempotencyKey = request.headers['idempotency-key'];
    if (typeof idempotencyKey !== 'string' || !IDEMPOTENCY_KEY_PATTERN.test(idempotencyKey)) {
      throw new ProblemException(400, 'idempotency_key_required');
    }
    const scope = await this.verifyScope(request.headers[CALL_SCOPE_HEADER], {
      callerClientId: caller.clientId,
      idempotencyKey,
      bodyDigest: bodyDigest(body),
    });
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

  /**
   * The verified scope of a token bound to this very request (caller,
   * idempotency key, body) and seen for the first time. A missing, invalid,
   * foreign or replayed token is a plain 401, its reason logged only; a
   * replay guard that cannot answer refuses the call (503, fail closed).
   */
  private async verifyScope(
    header: string | string[] | undefined,
    expected: VerifiedCallScope['binding'],
  ): Promise<CallScope> {
    if (typeof header !== 'string') throw new ProblemException(401, 'call_scope_invalid');
    let verified: VerifiedCallScope;
    try {
      verified = await this.scopes.verify(header);
      const { binding } = verified;
      if (
        binding.callerClientId !== expected.callerClientId ||
        binding.idempotencyKey !== expected.idempotencyKey ||
        binding.bodyDigest !== expected.bodyDigest
      ) {
        throw new InvalidCallScopeError('binding');
      }
    } catch (error) {
      const reason = error instanceof InvalidCallScopeError ? error.reason : 'unknown';
      this.logger.warn(`call scope refused: ${reason}`);
      throw new ProblemException(401, 'call_scope_invalid');
    }
    await this.claimToken(verified.tokenId);
    return verified.scope;
  }

  /**
   * Accepts a token id once, remembered for the whole window in which the
   * verifier would accept the token: its lifetime with the clock skew on
   * both sides, and a margin (commit review of task 18a).
   */
  private async claimToken(tokenId: string): Promise<void> {
    let first: boolean;
    try {
      first = await this.replays.claimOnce(tokenId, REPLAY_WINDOW_MS);
    } catch {
      throw new ProblemException(503, 'call_scope_unavailable');
    }
    if (!first) {
      this.logger.warn('call scope refused: replayed');
      throw new ProblemException(401, 'call_scope_invalid');
    }
  }
}

/** How long a claimed token id is kept: lifetime, twice the skew, and 5 seconds of margin. */
export const REPLAY_WINDOW_MS =
  (MAX_AGE_SECONDS + 2 * MAX_SCOPE_CLOCK_TOLERANCE_SECONDS + 5) * 1000;

/** The SHA-256 (base64url) of the canonical JSON of the request body, as the API signed it. */
function bodyDigest(body: unknown): string {
  return createHash('sha256').update(canonicalJson(body), 'utf8').digest('base64url');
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
