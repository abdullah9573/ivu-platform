import { Body, Controller, Get, Header, Inject, Param, Post } from '@nestjs/common';
import {
  OffboardingSchema,
  OffboardingStepResultSchema,
  type Offboarding,
  type OffboardingStepResult,
} from '@ivu/contracts';
import {
  API_DATABASE,
  ApiRoute,
  BodyLimit,
  CurrentAuthorization,
  CurrentIdempotencyRequest,
  CurrentPrincipal,
  Idempotent,
  PERSONAL_DATA_KEY_STORE,
  RequirePermission,
  RequireStepUp,
  idempotentResponse,
  type DatabaseClients,
  type IdempotencyRequest,
  type IdempotentResponse,
  type PersonalDataKeyStore,
  type Principal,
  type RequestAuthorization,
} from '../../../../platform/index.js';
import { deleteOffboardingLocalCopies } from '../application/local-copies.js';
import { readOffboarding } from '../application/offboarding-checklist.js';
import {
  releaseOffboardingExport,
  requestOffboardingExport,
} from '../application/offboarding-export.js';
import {
  openOffboarding,
  reviewOffboarding,
  submitOffboarding,
} from '../application/offboarding-lifecycle.js';
import {
  checkOffboardingIdentities,
  disableOffboardingIntegrations,
  revokeOffboardingDomains,
} from '../application/offboarding-steps.js';
import {
  EXPORT_BODY_BYTES,
  OffboardingParamsDto,
  OffboardingStepDto,
  RequestOffboardingExportDto,
  SMALL_BODY_BYTES,
  TENANT,
  callerOf,
  writeOf,
} from './offboarding-request.js';

// Tenant offboarding of an exited franchise (Milestone 1 task 52, go-live
// gate (e); SRS TEN-09; threat model API-1, TOP-6). Under
// `/v1/tenants/{tenantId}/offboarding`; the id is the exited franchise,
// checked against the caller's server-side scope (404 outside it).
// hq_network_admin (`core.tenant.offboard`) works the checklist; every step
// revokes, disables, deletes or exports, so it needs a fresh second-factor
// sign-in and an Idempotency-Key. security_auditor
// (`core.offboarding.review`) reads it and closes it as the independent
// reviewer. The export's second approval is the task 57 route
// (`/v1/data-exports/{id}/approve`). The recipient downloads under
// `/v1/offboarding-exports/{exportId}` with the self rule
// `core.self.download_export`: the database answers only the export's own
// recipient while the export is open to them. Nothing is cached.

/** HQ's routes on an exited franchise's offboarding checklist. */
@Controller('tenants/:tenantId/offboarding')
export class OffboardingController {
  constructor(
    @Inject(API_DATABASE) private readonly api: DatabaseClients,
    @Inject(PERSONAL_DATA_KEY_STORE) private readonly keyStore: PersonalDataKeyStore,
  ) {}

  @Get()
  @RequirePermission('core.tenant.offboard', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'The termination checklist of an exited franchise with its evidence',
    status: 200,
    response: OffboardingSchema,
    errors: [403, 404, 503],
  })
  read(
    @Param() params: OffboardingParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<Offboarding> {
    return readOffboarding(this.api.writer, callerOf(principal, authorization), params.tenantId);
  }

  @Get('review')
  @RequirePermission('core.offboarding.review', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'The checklist and its evidence, for the independent reviewer',
    status: 200,
    response: OffboardingSchema,
    errors: [403, 404, 503],
  })
  readForReview(
    @Param() params: OffboardingParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<Offboarding> {
    return readOffboarding(this.api.writer, callerOf(principal, authorization), params.tenantId);
  }

  @Post()
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  @RequireStepUp()
  @RequirePermission('core.tenant.offboard', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Open the termination checklist of an exited franchise (one per franchise)',
    status: 201,
    response: OffboardingSchema,
    errors: [403, 404, 409, 503],
  })
  async open(
    @Param() params: OffboardingParamsDto,
    @Body() _body: OffboardingStepDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<Offboarding>> {
    const done = await openOffboarding(
      this.api.writer,
      writeOf(principal, authorization, idempotency, params.tenantId),
    );
    return idempotentResponse(done.outcome, done.body);
  }

  @Post('identities')
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  @RequireStepUp()
  @RequirePermission('core.tenant.offboard', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Verify and record that no membership, grant or invitation of the franchise is live',
    status: 200,
    response: OffboardingStepResultSchema,
    errors: [403, 404, 409, 503],
  })
  async identities(
    @Param() params: OffboardingParamsDto,
    @Body() _body: OffboardingStepDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<OffboardingStepResult>> {
    const done = await checkOffboardingIdentities(
      this.api.writer,
      writeOf(principal, authorization, idempotency, params.tenantId),
    );
    return idempotentResponse(done.outcome, done.body);
  }

  @Post('domains')
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  @RequireStepUp()
  @RequirePermission('core.tenant.offboard', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Revoke every domain of the franchise and its centres',
    status: 200,
    response: OffboardingStepResultSchema,
    errors: [403, 404, 409, 503],
  })
  async domains(
    @Param() params: OffboardingParamsDto,
    @Body() _body: OffboardingStepDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<OffboardingStepResult>> {
    const done = await revokeOffboardingDomains(
      this.api.writer,
      writeOf(principal, authorization, idempotency, params.tenantId),
    );
    return idempotentResponse(done.outcome, done.body);
  }

  @Post('integrations')
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  @RequireStepUp()
  @RequirePermission('core.tenant.offboard', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Disable every payment provider account: its webhooks and checkouts stop working',
    status: 200,
    response: OffboardingStepResultSchema,
    errors: [403, 404, 409, 503],
  })
  async integrations(
    @Param() params: OffboardingParamsDto,
    @Body() _body: OffboardingStepDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<OffboardingStepResult>> {
    const done = await disableOffboardingIntegrations(
      this.api.writer,
      writeOf(principal, authorization, idempotency, params.tenantId),
    );
    return idempotentResponse(done.outcome, done.body);
  }

  @Post('local-copies')
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  @RequireStepUp()
  @RequirePermission('core.tenant.offboard', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary:
      'Delete eligible local copies by key destruction (never under a legal hold) and record what is kept',
    status: 200,
    response: OffboardingStepResultSchema,
    errors: [403, 404, 409, 503],
  })
  async localCopies(
    @Param() params: OffboardingParamsDto,
    @Body() _body: OffboardingStepDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<OffboardingStepResult>> {
    const done = await deleteOffboardingLocalCopies(
      this.api.writer,
      this.keyStore,
      writeOf(principal, authorization, idempotency, params.tenantId),
    );
    return idempotentResponse(done.outcome, done.body);
  }

  @Post('export')
  @Idempotent()
  @BodyLimit(EXPORT_BODY_BYTES)
  @RequireStepUp()
  @RequirePermission('core.tenant.offboard', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary:
      "Ask for the export of the franchise's own records to a verified recipient (a second person approves)",
    status: 201,
    response: OffboardingSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async requestExport(
    @Param() params: OffboardingParamsDto,
    @Body() body: RequestOffboardingExportDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<Offboarding>> {
    const done = await requestOffboardingExport(
      this.api.writer,
      writeOf(principal, authorization, idempotency, params.tenantId),
      body,
    );
    return idempotentResponse(done.outcome, done.body);
  }

  @Post('export/release')
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  @RequireStepUp()
  @RequirePermission('core.tenant.offboard', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Package and release the approved export (refused without the second approval)',
    status: 200,
    response: OffboardingSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async releaseExport(
    @Param() params: OffboardingParamsDto,
    @Body() _body: OffboardingStepDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<Offboarding>> {
    const done = await releaseOffboardingExport(
      this.api.writer,
      writeOf(principal, authorization, idempotency, params.tenantId),
    );
    return idempotentResponse(done.outcome, done.body);
  }

  @Post('submit')
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  @RequireStepUp()
  @RequirePermission('core.tenant.offboard', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Submit the finished checklist for its independent review',
    status: 200,
    response: OffboardingSchema,
    errors: [403, 404, 409, 503],
  })
  async submit(
    @Param() params: OffboardingParamsDto,
    @Body() _body: OffboardingStepDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<Offboarding>> {
    const done = await submitOffboarding(
      this.api.writer,
      writeOf(principal, authorization, idempotency, params.tenantId),
    );
    return idempotentResponse(done.outcome, done.body);
  }

  @Post('review')
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  @RequireStepUp()
  @RequirePermission('core.offboarding.review', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary:
      'Close the checklist as the independent reviewer (who ran no step and took no part in the export)',
    status: 200,
    response: OffboardingSchema,
    errors: [403, 404, 409, 503],
  })
  async review(
    @Param() params: OffboardingParamsDto,
    @Body() _body: OffboardingStepDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<Offboarding>> {
    const done = await reviewOffboarding(
      this.api.writer,
      writeOf(principal, authorization, idempotency, params.tenantId),
    );
    return idempotentResponse(done.outcome, done.body);
  }
}
