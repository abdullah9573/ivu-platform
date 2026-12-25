import { Body, Controller, Get, Header, Inject, Param, Post } from '@nestjs/common';
import { OwnFranchiseRenewalSchema, type OwnFranchiseRenewal } from '@ivu/contracts';
import {
  API_DATABASE,
  ApiRoute,
  BodyLimit,
  CurrentAuthorization,
  CurrentIdempotencyRequest,
  CurrentPrincipal,
  Idempotent,
  RequirePermission,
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
  readOwnRenewal,
  submitOwnRemediationEvidence,
} from '../application/franchise-remediation.js';
import {
  RemediationItemParamsDto,
  RenewalParamsDto,
  SubmitRemediationEvidenceDto,
} from './renewal.controller.js';

// The franchise's own renewal routes (Milestone 1 task 50, FMS-10; owner
// decision 2026-12-24). The franchise admin reads its own franchise's
// renewal case (`franchise.agreement.read`) and submits evidence for the
// open items HQ assigned to the franchise
// (`franchise.remediation_evidence.submit`), each on the franchise in the
// path (404 outside the caller's scope); the database checks both codes
// again. The answer shows no HQ staff person id (owner decision
// 2026-12-25). HQ's routes on the same case stay under `.../renewal`.
// Submitting needs an Idempotency-Key.

const TENANT = { type: 'tenant', from: 'param', name: 'tenantId' } as const;
const SMALL_BODY_BYTES = 2048;

/** The franchise's own renewal routes. */
@Controller('franchises/:tenantId/renewal/own')
export class FranchiseRenewalController {
  constructor(@Inject(API_DATABASE) private readonly api: DatabaseClients) {}

  @Get()
  @RequirePermission('franchise.agreement.read', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary:
      "The franchise's own renewal: its current agreement version, latest renewal case and reminders",
    status: 200,
    response: OwnFranchiseRenewalSchema,
    errors: [403, 404, 503],
  })
  read(
    @Param() params: RenewalParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<OwnFranchiseRenewal> {
    return readOwnRenewal(
      this.api.reader,
      onboardingCallerOf(principal, authorization),
      params.tenantId,
    );
  }

  @Post('remediation-items/:itemId/evidence')
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  @RequirePermission('franchise.remediation_evidence.submit', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary:
      "Submit the caller's checked evidence upload for an open item HQ assigned to the franchise",
    status: 201,
    response: OwnFranchiseRenewalSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async submitEvidence(
    @Param() params: RemediationItemParamsDto,
    @Body() body: SubmitRemediationEvidenceDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<OwnFranchiseRenewal>> {
    const outcome = await submitOwnRemediationEvidence(
      this.api.writer,
      onboardingWriteOf(principal, authorization, idempotency, params.tenantId),
      params.itemId,
      body,
    );
    return idempotentResponse(outcome.outcome, outcome.renewal);
  }
}
