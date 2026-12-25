import { Body, Controller, Get, Header, Inject, Param, Post } from '@nestjs/common';
import {
  CreateRemediationItemRequestSchema,
  DecideRemediationItemRequestSchema,
  FranchiseParamsSchema,
  FranchiseRenewalSchema,
  OpenRenewalCaseRequestSchema,
  RemediationItemParamsSchema,
  RenewalDecisionRequestSchema,
  SubmitRemediationEvidenceRequestSchema,
  type FranchiseRenewal,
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
  createRemediationItem,
  decideRemediationItem,
  submitRemediationEvidence,
} from '../application/remediation.js';
import { readFranchiseRenewal } from '../application/renewal-reads.js';
import { type RenewalOutcome } from '../application/renewal-steps.js';
import { decideRenewal, openRenewalCase } from '../application/renewal.js';

// Franchise renewal and remediation (Milestone 1 task 50, go-live gate (e);
// SRS FMS-10, §27 `/v1/franchises/{id}`). HQ renewal managers
// (`franchise.renewal.manage`, franchise_director, HQ, inherits down) work
// the renewal of a franchise in their scope (404 outside it); the database
// checks the code again. Accepting evidence and the renewal decision are
// approvals and need a fresh second-factor sign-in. State-changing routes
// need an Idempotency-Key. The franchise's own routes on its case are in
// franchise-renewal.controller.ts (owner decision 2026-12-24).

/** Path of the renewal routes. */
export class RenewalParamsDto extends createZodDto(FranchiseParamsSchema) {}
/** Path of one remediation item. */
export class RemediationItemParamsDto extends createZodDto(RemediationItemParamsSchema) {}
/** Body of opening a case. */
export class OpenRenewalCaseDto extends createZodDto(OpenRenewalCaseRequestSchema) {}
/** Body of a new remediation item. */
export class CreateRemediationItemDto extends createZodDto(CreateRemediationItemRequestSchema) {}
/** Body of submitted evidence. */
export class SubmitRemediationEvidenceDto extends createZodDto(
  SubmitRemediationEvidenceRequestSchema,
) {}
/** Body of the decision on evidence. */
export class DecideRemediationItemDto extends createZodDto(DecideRemediationItemRequestSchema) {}
/** Body of the renewal decision. */
export class RenewalDecisionDto extends createZodDto(RenewalDecisionRequestSchema) {}

const TENANT = { type: 'tenant', from: 'param', name: 'tenantId' } as const;
const SMALL_BODY_BYTES = 2048;

function respond(outcome: RenewalOutcome): IdempotentResponse<FranchiseRenewal> {
  return idempotentResponse(outcome.outcome, outcome.renewal);
}

/** HQ's renewal routes on a franchise. */
@Controller('franchises/:tenantId/renewal')
export class RenewalController {
  constructor(@Inject(API_DATABASE) private readonly api: DatabaseClients) {}

  @Get()
  @RequirePermission('franchise.renewal.manage', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: "The franchise's current agreement version, its latest renewal case and reminders",
    status: 200,
    response: FranchiseRenewalSchema,
    errors: [403, 404, 503],
  })
  read(
    @Param() params: RenewalParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<FranchiseRenewal> {
    return readFranchiseRenewal(
      this.api.reader,
      onboardingCallerOf(principal, authorization),
      params.tenantId,
    );
  }

  @Post()
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  @RequirePermission('franchise.renewal.manage', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Open the renewal case of the current agreement version before its first reminder',
    status: 201,
    response: FranchiseRenewalSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async open(
    @Param() params: RenewalParamsDto,
    @Body() _body: OpenRenewalCaseDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<FranchiseRenewal>> {
    return respond(
      await openRenewalCase(
        this.api.writer,
        onboardingWriteOf(principal, authorization, idempotency, params.tenantId),
      ),
    );
  }

  @Post('remediation-items')
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  @RequirePermission('franchise.renewal.manage', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Record a remediation item on the open case: what, its owner and its due date',
    status: 201,
    response: FranchiseRenewalSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async createItem(
    @Param() params: RenewalParamsDto,
    @Body() body: CreateRemediationItemDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<FranchiseRenewal>> {
    return respond(
      await createRemediationItem(
        this.api.writer,
        onboardingWriteOf(principal, authorization, idempotency, params.tenantId),
        body,
      ),
    );
  }

  @Post('remediation-items/:itemId/evidence')
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  @RequirePermission('franchise.renewal.manage', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: "Submit the caller's checked evidence upload for an open remediation item",
    status: 201,
    response: FranchiseRenewalSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async submitEvidence(
    @Param() params: RemediationItemParamsDto,
    @Body() body: SubmitRemediationEvidenceDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<FranchiseRenewal>> {
    return respond(
      await submitRemediationEvidence(
        this.api.writer,
        onboardingWriteOf(principal, authorization, idempotency, params.tenantId),
        params.itemId,
        body,
      ),
    );
  }

  @Post('remediation-items/:itemId/decision')
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  @RequireStepUp()
  @RequirePermission('franchise.renewal.manage', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Accept the submitted evidence (closing the item) or reopen it; never its submitter',
    status: 200,
    response: FranchiseRenewalSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async decideItem(
    @Param() params: RemediationItemParamsDto,
    @Body() body: DecideRemediationItemDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<FranchiseRenewal>> {
    return respond(
      await decideRemediationItem(
        this.api.writer,
        onboardingWriteOf(principal, authorization, idempotency, params.tenantId),
        params.itemId,
        body,
      ),
    );
  }

  @Post('decision')
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  @RequireStepUp()
  @RequirePermission('franchise.renewal.manage', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary:
      'Decide the renewal once: renew (needs closed remediation and a fresh funding check; creates the next draft version) or not',
    status: 200,
    response: FranchiseRenewalSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async decide(
    @Param() params: RenewalParamsDto,
    @Body() body: RenewalDecisionDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<FranchiseRenewal>> {
    return respond(
      await decideRenewal(
        this.api.writer,
        onboardingWriteOf(principal, authorization, idempotency, params.tenantId),
        body,
      ),
    );
  }
}
