import { Body, Controller, Header, Inject, Param, Post } from '@nestjs/common';
import { FranchiseLifecycleChangeSchema, type TenantStatusChange } from '@ivu/contracts';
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
  type DatabaseClients,
  type IdempotencyRequest,
  type IdempotentResponse,
  type Principal,
  type RequestAuthorization,
} from '../../../../platform/index.js';
import {
  approveLifecycleChange,
  rejectLifecycleChange,
  requestExit,
  requestExpiry,
  requestTermination,
} from '../application/franchise-lifecycle.js';
import {
  FranchiseChangeParamsDto,
  FranchiseParamsDto,
  LifecycleStepDto,
  RejectLifecycleChangeDto,
  SMALL_BODY_BYTES,
  TENANT,
  respond,
} from './lifecycle-request.js';
import { onboardingWriteOf } from './onboarding.controller.js';

// How a franchise ends (Milestone 1 tasks 21, 50 and 51; FMS-08, FMS-10):
// termination, expiry and exit, each requested by one HQ person and
// approved by a second; a second person rejects it, or the requester
// withdraws it. See franchise-lifecycle.controller.ts for the route rules.

/** HQ's routes that end a franchise. */
@Controller('franchises/:tenantId')
export class FranchiseEndingController {
  /** The routes keep the operation ids they had in FranchiseLifecycleController. */
  static readonly operationGroup = 'FranchiseLifecycle';

  constructor(@Inject(API_DATABASE) private readonly api: DatabaseClients) {}

  @Post('terminate')
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  @RequireStepUp()
  @RequirePermission('franchise.lifecycle.terminate', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary:
      'Request termination (also of a franchise that never went live); a second HQ person approves; students keep access',
    status: 201,
    response: FranchiseLifecycleChangeSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async terminate(
    @Param() params: FranchiseParamsDto,
    @Body() body: LifecycleStepDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<TenantStatusChange>> {
    return respond(
      await requestTermination(
        this.api.writer,
        onboardingWriteOf(principal, authorization, idempotency, params.tenantId),
        body,
      ),
    );
  }

  @Post('terminate/:changeId/approve')
  @Idempotent()
  @RequireStepUp()
  @RequirePermission('franchise.lifecycle.terminate', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Approve a termination as the second HQ person',
    status: 200,
    response: FranchiseLifecycleChangeSchema,
    errors: [403, 404, 409, 503],
  })
  async approveTermination(
    @Param() params: FranchiseChangeParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<TenantStatusChange>> {
    return respond(
      await approveLifecycleChange(
        this.api.writer,
        onboardingWriteOf(principal, authorization, idempotency, params.tenantId),
        params.changeId,
        'terminate',
      ),
    );
  }

  @Post('terminate/:changeId/reject')
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  @RequireStepUp()
  @RequirePermission('franchise.lifecycle.terminate', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Reject a pending termination; the requester may withdraw it',
    status: 200,
    response: FranchiseLifecycleChangeSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async rejectTermination(
    @Param() params: FranchiseChangeParamsDto,
    @Body() body: RejectLifecycleChangeDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<TenantStatusChange>> {
    return respond(
      await rejectLifecycleChange(
        this.api.writer,
        onboardingWriteOf(principal, authorization, idempotency, params.tenantId),
        params.changeId,
        'terminate',
        body,
      ),
    );
  }

  // FMS-08 `expired` (Milestone 1 task 50): the agreement lapsed without a
  // renewal (FMS-10); the same two-person code as termination.
  @Post('expire')
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  @RequireStepUp()
  @RequirePermission('franchise.lifecycle.terminate', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary:
      'Request expiry once the agreement has lapsed without renewal; a second HQ person approves; students keep access',
    status: 201,
    response: FranchiseLifecycleChangeSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async expire(
    @Param() params: FranchiseParamsDto,
    @Body() body: LifecycleStepDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<TenantStatusChange>> {
    return respond(
      await requestExpiry(
        this.api.writer,
        onboardingWriteOf(principal, authorization, idempotency, params.tenantId),
        body,
      ),
    );
  }

  @Post('expire/:changeId/approve')
  @Idempotent()
  @RequireStepUp()
  @RequirePermission('franchise.lifecycle.terminate', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Approve an expiry as the second HQ person',
    status: 200,
    response: FranchiseLifecycleChangeSchema,
    errors: [403, 404, 409, 503],
  })
  async approveExpiry(
    @Param() params: FranchiseChangeParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<TenantStatusChange>> {
    return respond(
      await approveLifecycleChange(
        this.api.writer,
        onboardingWriteOf(principal, authorization, idempotency, params.tenantId),
        params.changeId,
        'expire',
      ),
    );
  }

  @Post('expire/:changeId/reject')
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  @RequireStepUp()
  @RequirePermission('franchise.lifecycle.terminate', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Reject a pending expiry; the requester may withdraw it',
    status: 200,
    response: FranchiseLifecycleChangeSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async rejectExpiry(
    @Param() params: FranchiseChangeParamsDto,
    @Body() body: RejectLifecycleChangeDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<TenantStatusChange>> {
    return respond(
      await rejectLifecycleChange(
        this.api.writer,
        onboardingWriteOf(principal, authorization, idempotency, params.tenantId),
        params.changeId,
        'expire',
        body,
      ),
    );
  }

  // FMS-10 exit (Milestone 1 task 51): `terminated` or `expired` -> `exited`,
  // only once the exit case is done; the same two-person code as
  // termination (core.tenant_status_permission()).
  @Post('exit')
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  @RequireStepUp()
  @RequirePermission('franchise.lifecycle.terminate', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary:
      'Request the exit once the exit case is done; a second HQ person approves; students keep everything',
    status: 201,
    response: FranchiseLifecycleChangeSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async exit(
    @Param() params: FranchiseParamsDto,
    @Body() body: LifecycleStepDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<TenantStatusChange>> {
    return respond(
      await requestExit(
        this.api.writer,
        onboardingWriteOf(principal, authorization, idempotency, params.tenantId),
        body,
      ),
    );
  }

  @Post('exit/:changeId/approve')
  @Idempotent()
  @RequireStepUp()
  @RequirePermission('franchise.lifecycle.terminate', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Approve the exit as the second HQ person',
    status: 200,
    response: FranchiseLifecycleChangeSchema,
    errors: [403, 404, 409, 503],
  })
  async approveExit(
    @Param() params: FranchiseChangeParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<TenantStatusChange>> {
    return respond(
      await approveLifecycleChange(
        this.api.writer,
        onboardingWriteOf(principal, authorization, idempotency, params.tenantId),
        params.changeId,
        'exit',
      ),
    );
  }

  @Post('exit/:changeId/reject')
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  @RequireStepUp()
  @RequirePermission('franchise.lifecycle.terminate', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Reject a pending exit; the requester may withdraw it',
    status: 200,
    response: FranchiseLifecycleChangeSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async rejectExit(
    @Param() params: FranchiseChangeParamsDto,
    @Body() body: RejectLifecycleChangeDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<TenantStatusChange>> {
    return respond(
      await rejectLifecycleChange(
        this.api.writer,
        onboardingWriteOf(principal, authorization, idempotency, params.tenantId),
        params.changeId,
        'exit',
        body,
      ),
    );
  }
}
