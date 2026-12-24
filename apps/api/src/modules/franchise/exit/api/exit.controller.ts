import { Body, Controller, Get, Header, Inject, Param, Post } from '@nestjs/common';
import {
  ExitCaseSchema,
  ExitStepRequestSchema,
  ExitStepResultSchema,
  FranchiseParamsSchema,
  type ExitCase,
  type ExitStepResult,
} from '@ivu/contracts';
import { createZodDto } from 'nestjs-zod';
import {
  API_DATABASE,
  ApiRoute,
  BodyLimit,
  CurrentAuthorization,
  CurrentIdempotencyRequest,
  CurrentPrincipal,
  Idempotent,
  RequirePermission,
  RequireStepUp,
  idempotentResponse,
  type DatabaseClients,
  type IdempotencyRequest,
  type IdempotentResponse,
  type Principal,
  type RequestAuthorization,
} from '../../../../platform/index.js';
import {
  onboardingCallerOf,
  onboardingWriteOf,
} from '../../onboarding/api/onboarding.controller.js';
import {
  moveExitStudents,
  openExitCase,
  readExitCase,
  removeExitAccess,
} from '../application/exit.js';

// The exit case of an ended franchise (Milestone 1 task 51; SRS FMS-10,
// REG-06, §27 ExitPlan). Under `/v1/franchises/{tenantId}/exit-case`, like
// the lifecycle routes (milestone rule "Tenant in the path"); the id is the
// franchise tenant, checked against the caller's server-side scope (404
// outside it). Every route needs `franchise.exit.approve` on the franchise
// (franchise_director); the database checks a standard HQ grant and the
// franchise's status (terminated or expired) again. The steps change access
// and student links, so they need a fresh second-factor sign-in and an
// Idempotency-Key. The exit itself is the lifecycle's two-person step
// (`POST /v1/franchises/{tenantId}/exit`).

/** Path of the exit case routes. */
export class ExitCaseParamsDto extends createZodDto(FranchiseParamsSchema) {}
/** Body of an exit step (empty). */
export class ExitStepDto extends createZodDto(ExitStepRequestSchema) {}

const TENANT = { type: 'tenant', from: 'param', name: 'tenantId' } as const;
const SMALL_BODY_BYTES = 256;

/** HQ's exit case of a franchise. */
@Controller('franchises/:tenantId/exit-case')
export class ExitCaseController {
  constructor(@Inject(API_DATABASE) private readonly api: DatabaseClients) {}

  @Get()
  @RequirePermission('franchise.exit.approve', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'The exit case with what still stops the exit and the open refund obligations',
    status: 200,
    response: ExitCaseSchema,
    errors: [403, 404, 503],
  })
  read(
    @Param() params: ExitCaseParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<ExitCase> {
    return readExitCase(
      this.api.writer,
      onboardingCallerOf(principal, authorization),
      params.tenantId,
    );
  }

  @Post()
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  @RequireStepUp()
  @RequirePermission('franchise.exit.approve', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary:
      'Open the exit case of a terminated or expired franchise; its approved teach-out plan becomes active',
    status: 201,
    response: ExitCaseSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async open(
    @Param() params: ExitCaseParamsDto,
    @Body() _body: ExitStepDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<ExitCase>> {
    const done = await openExitCase(
      this.api.writer,
      onboardingWriteOf(principal, authorization, idempotency, params.tenantId),
    );
    return idempotentResponse(done.outcome, done.body);
  }

  @Post('remove-access')
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  @RequireStepUp()
  @RequirePermission('franchise.exit.approve', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary:
      "End every franchise person's access: memberships, role grants and sessions; students keep theirs",
    status: 200,
    response: ExitStepResultSchema,
    errors: [403, 404, 409, 503],
  })
  async removeAccess(
    @Param() params: ExitCaseParamsDto,
    @Body() _body: ExitStepDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<ExitStepResult>> {
    const done = await removeExitAccess(
      this.api.writer,
      onboardingWriteOf(principal, authorization, idempotency, params.tenantId),
    );
    return idempotentResponse(done.outcome, done.body);
  }

  @Post('move-students')
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  @RequireStepUp()
  @RequirePermission('franchise.exit.approve', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary:
      'Move every student out of the franchise to HQ, the successor; records and learning stay untouched',
    status: 200,
    response: ExitStepResultSchema,
    errors: [403, 404, 409, 503],
  })
  async moveStudents(
    @Param() params: ExitCaseParamsDto,
    @Body() _body: ExitStepDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<ExitStepResult>> {
    const done = await moveExitStudents(
      this.api.writer,
      onboardingWriteOf(principal, authorization, idempotency, params.tenantId),
    );
    return idempotentResponse(done.outcome, done.body);
  }
}
