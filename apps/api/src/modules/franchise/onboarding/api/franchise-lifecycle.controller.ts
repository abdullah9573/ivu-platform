import { Body, Controller, Get, Header, Inject, Param, Post } from '@nestjs/common';
import {
  ActivationReadinessSchema,
  FranchiseChangeParamsSchema,
  FranchiseLifecycleChangeSchema,
  FranchiseParamsSchema,
  LifecycleStepRequestSchema,
  RejectTenantStatusChangeRequestSchema,
  ReviewSuspensionRequestSchema,
  type ActivationReadiness,
  type TenantStatusChange,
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
import type { LifecycleOutcome } from '../../../tenancy/index.js';
import {
  approveLifecycleChange,
  contractFranchise,
  readActivationReadiness,
  readLifecycleChange,
  rejectLifecycleChange,
  requestActivation,
  requestReinstatement,
  requestExit,
  requestExpiry,
  requestTermination,
  reviewSuspension,
  startOnboarding,
  suspendFranchise,
} from '../application/franchise-lifecycle.js';
import { onboardingCallerOf, onboardingWriteOf } from './onboarding.controller.js';

// The franchise lifecycle (Milestone 1 task 21; SRS §27 `POST
// /v1/franchises/{id}/activate`, FMS-07, FMS-08; milestone Decisions 9 and
// 12). The SRS names the route shape, so it keeps `/v1/franchises/{id}`
// (milestone rule "Tenant in the path": routes the list names keep their
// shape); the id is the franchise tenant, checked against the caller's
// server-side scope (404 outside it). Each route checks the permission of
// its own transition on the franchise (franchise_director, HQ, inherits
// down); the database checks it again on HQ with the two-person and four-
// eyes rules. Every step that changes the status needs a fresh second-
// factor sign-in. State-changing routes need an Idempotency-Key.

/** Path of the lifecycle routes. */
export class FranchiseParamsDto extends createZodDto(FranchiseParamsSchema) {}
/** Path of one change. */
export class FranchiseChangeParamsDto extends createZodDto(FranchiseChangeParamsSchema) {}
/** Body of a lifecycle step. */
export class LifecycleStepDto extends createZodDto(LifecycleStepRequestSchema) {}
/** Body of a rejection. */
export class RejectLifecycleChangeDto extends createZodDto(RejectTenantStatusChangeRequestSchema) {}
/** Body of a suspension review. */
export class ReviewSuspensionDto extends createZodDto(ReviewSuspensionRequestSchema) {}

const TENANT = { type: 'tenant', from: 'param', name: 'tenantId' } as const;
const SMALL_BODY_BYTES = 2048;

function respond(outcome: LifecycleOutcome): IdempotentResponse<TenantStatusChange> {
  return idempotentResponse(outcome.outcome, outcome.change);
}

/** HQ's lifecycle routes on a franchise. */
@Controller('franchises/:tenantId')
export class FranchiseLifecycleController {
  constructor(@Inject(API_DATABASE) private readonly api: DatabaseClients) {}

  @Get('activation-readiness')
  @RequirePermission('franchise.lifecycle.activate', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'What contracting and activation still need, with the caller as the requester',
    status: 200,
    response: ActivationReadinessSchema,
    errors: [403, 404, 503],
  })
  readiness(
    @Param() params: FranchiseParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<ActivationReadiness> {
    return readActivationReadiness(
      this.api.reader,
      onboardingCallerOf(principal, authorization),
      params.tenantId,
    );
  }

  @Post('contract')
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  @RequireStepUp()
  @RequirePermission('franchise.agreement.approve', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Move an approved franchise to contracted; needs a current signed agreement',
    status: 201,
    response: FranchiseLifecycleChangeSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async contract(
    @Param() params: FranchiseParamsDto,
    @Body() body: LifecycleStepDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<TenantStatusChange>> {
    return respond(
      await contractFranchise(
        this.api.writer,
        onboardingWriteOf(principal, authorization, idempotency, params.tenantId),
        body,
      ),
    );
  }

  @Post('start-onboarding')
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  @RequireStepUp()
  @RequirePermission('franchise.lifecycle.activate', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Move a contracted franchise to onboarding; the checklist opens',
    status: 201,
    response: FranchiseLifecycleChangeSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async startOnboarding(
    @Param() params: FranchiseParamsDto,
    @Body() body: LifecycleStepDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<TenantStatusChange>> {
    return respond(
      await startOnboarding(
        this.api.writer,
        onboardingWriteOf(principal, authorization, idempotency, params.tenantId),
        body,
      ),
    );
  }

  @Post('activate')
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  @RequireStepUp()
  @RequirePermission('franchise.lifecycle.activate', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary:
      'Request activation (SRS §27); refused while a precondition is missing; a second HQ person approves',
    status: 201,
    response: FranchiseLifecycleChangeSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async activate(
    @Param() params: FranchiseParamsDto,
    @Body() body: LifecycleStepDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<TenantStatusChange>> {
    return respond(
      await requestActivation(
        this.api.writer,
        onboardingWriteOf(principal, authorization, idempotency, params.tenantId),
        body,
      ),
    );
  }

  @Get('activate/:changeId')
  @RequirePermission('franchise.lifecycle.activate', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'One activation request and its approval evidence',
    status: 200,
    response: FranchiseLifecycleChangeSchema,
    errors: [403, 404, 503],
  })
  readActivation(
    @Param() params: FranchiseChangeParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<TenantStatusChange> {
    return readLifecycleChange(
      this.api.reader,
      onboardingCallerOf(principal, authorization),
      params.tenantId,
      params.changeId,
      'activate',
    );
  }

  @Post('activate/:changeId/approve')
  @Idempotent()
  @RequireStepUp()
  @RequirePermission('franchise.lifecycle.activate', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary:
      'Approve an activation as the second HQ person, who prepared none of the onboarding; the franchise goes live',
    status: 200,
    response: FranchiseLifecycleChangeSchema,
    errors: [403, 404, 409, 503],
  })
  async approveActivation(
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
        'activate',
      ),
    );
  }

  @Post('activate/:changeId/reject')
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  @RequireStepUp()
  @RequirePermission('franchise.lifecycle.activate', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Reject a pending activation; the requester may withdraw it',
    status: 200,
    response: FranchiseLifecycleChangeSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async rejectActivation(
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
        'activate',
        body,
      ),
    );
  }

  @Post('suspend')
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  @RequireStepUp()
  @RequirePermission('franchise.lifecycle.suspend', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary:
      'Suspend an active franchise at once: new recruitment and enrolment stop, existing students keep access; a second HQ person reviews it',
    status: 201,
    response: FranchiseLifecycleChangeSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async suspend(
    @Param() params: FranchiseParamsDto,
    @Body() body: LifecycleStepDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<TenantStatusChange>> {
    return respond(
      await suspendFranchise(
        this.api.writer,
        onboardingWriteOf(principal, authorization, idempotency, params.tenantId),
        body,
      ),
    );
  }

  @Post('suspend/:changeId/review')
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  @RequireStepUp()
  @RequirePermission('franchise.lifecycle.suspend', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Review a suspension as the second HQ person: upheld or overturned',
    status: 200,
    response: FranchiseLifecycleChangeSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async review(
    @Param() params: FranchiseChangeParamsDto,
    @Body() body: ReviewSuspensionDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<TenantStatusChange>> {
    return respond(
      await reviewSuspension(
        this.api.writer,
        onboardingWriteOf(principal, authorization, idempotency, params.tenantId),
        params.changeId,
        body,
      ),
    );
  }

  @Post('reinstate')
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  @RequireStepUp()
  @RequirePermission('franchise.lifecycle.reinstate', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Request reinstatement of a suspended franchise; a second HQ person approves',
    status: 201,
    response: FranchiseLifecycleChangeSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async reinstate(
    @Param() params: FranchiseParamsDto,
    @Body() body: LifecycleStepDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<TenantStatusChange>> {
    return respond(
      await requestReinstatement(
        this.api.writer,
        onboardingWriteOf(principal, authorization, idempotency, params.tenantId),
        body,
      ),
    );
  }

  @Post('reinstate/:changeId/approve')
  @Idempotent()
  @RequireStepUp()
  @RequirePermission('franchise.lifecycle.reinstate', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Approve a reinstatement as the second HQ person',
    status: 200,
    response: FranchiseLifecycleChangeSchema,
    errors: [403, 404, 409, 503],
  })
  async approveReinstatement(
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
        'reinstate',
      ),
    );
  }

  @Post('reinstate/:changeId/reject')
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  @RequireStepUp()
  @RequirePermission('franchise.lifecycle.reinstate', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Reject a pending reinstatement; the requester may withdraw it',
    status: 200,
    response: FranchiseLifecycleChangeSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async rejectReinstatement(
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
        'reinstate',
        body,
      ),
    );
  }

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
