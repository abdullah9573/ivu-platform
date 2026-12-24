import { Body, Controller, Get, Header, Inject, Param, Post, Query } from '@nestjs/common';
import {
  OffboardingExportDetailsSchema,
  OffboardingExportFileQuerySchema,
  OffboardingExportFileSchema,
  OffboardingExportLinkSchema,
  OffboardingExportParamsSchema,
  OffboardingParamsSchema,
  OffboardingSchema,
  OffboardingStepRequestSchema,
  OffboardingStepResultSchema,
  RequestOffboardingExportRequestSchema,
  type Offboarding,
  type OffboardingExportDetails,
  type OffboardingExportFile,
  type OffboardingExportLink,
  type OffboardingStepResult,
} from '@ivu/contracts';
import { createZodDto } from 'nestjs-zod';
import {
  API_DATABASE,
  ApiRoute,
  BodyLimit,
  CurrentAuthorization,
  CurrentIdempotencyRequest,
  CurrentPrincipal,
  HQ_TENANT_OBJECT,
  Idempotent,
  PERSONAL_DATA_KEY_STORE,
  RequirePermission,
  RequireStepUp,
  SelfPermission,
  idempotentResponse,
  type DatabaseClients,
  type IdempotencyRequest,
  type IdempotentResponse,
  type PersonalDataKeyStore,
  type Principal,
  type RequestAuthorization,
} from '../../../../platform/index.js';
import {
  checkOffboardingIdentities,
  createOffboardingExportLink,
  deleteOffboardingLocalCopies,
  disableOffboardingIntegrations,
  downloadOffboardingExport,
  openOffboarding,
  readOffboarding,
  readOffboardingExportDetails,
  releaseOffboardingExport,
  requestOffboardingExport,
  reviewOffboarding,
  revokeOffboardingDomains,
  submitOffboarding,
  type OffboardingCaller,
  type OffboardingWrite,
  type RecipientCaller,
} from '../application/offboarding.js';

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

/** Path of the offboarding routes of one franchise. */
export class OffboardingParamsDto extends createZodDto(OffboardingParamsSchema) {}
/** Body of a step route (empty). */
export class OffboardingStepDto extends createZodDto(OffboardingStepRequestSchema) {}
/** Body of POST .../offboarding/export. */
export class RequestOffboardingExportDto extends createZodDto(
  RequestOffboardingExportRequestSchema,
) {}
/** Path of the recipient's routes. */
export class OffboardingExportParamsDto extends createZodDto(OffboardingExportParamsSchema) {}
/** Query of the recipient's download. */
export class OffboardingExportFileQueryDto extends createZodDto(OffboardingExportFileQuerySchema) {}

/** A guard or interceptor result is missing: a wiring bug, never a client error. */
class GuardResultMissingError extends Error {
  constructor(what: string) {
    super(`offboarding route without ${what}`);
    this.name = 'GuardResultMissingError';
  }
}

function callerOf(
  principal: Principal | undefined,
  authorization: RequestAuthorization | undefined,
): OffboardingCaller {
  if (principal?.kind !== 'person') throw new GuardResultMissingError('a person principal');
  const access = authorization?.access;
  if (access === undefined) throw new GuardResultMissingError('a caller context');
  return { personId: principal.personId, tenantIds: access.tenantIds };
}

function writeOf(
  principal: Principal | undefined,
  authorization: RequestAuthorization | undefined,
  idempotency: IdempotencyRequest | undefined,
  tenantId: string,
): OffboardingWrite {
  if (idempotency === undefined) throw new GuardResultMissingError('an idempotency request');
  return { caller: callerOf(principal, authorization), tenantId, idempotency };
}

function recipientOf(principal: Principal | undefined): RecipientCaller {
  if (principal?.kind !== 'person') throw new GuardResultMissingError('a person principal');
  return { personId: principal.personId };
}

const TENANT = { type: 'tenant', from: 'param', name: 'tenantId' } as const;
const SMALL_BODY_BYTES = 256;
const EXPORT_BODY_BYTES = 1024;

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

/** The second approver's and the recipient's routes on an offboarding export. */
@Controller('offboarding-exports/:exportId')
export class OffboardingExportController {
  constructor(@Inject(API_DATABASE) private readonly api: DatabaseClients) {}

  @Get()
  @RequirePermission('core.data_export.approve', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary:
      'The recipient, lawful basis and size of an offboarding export, for its second approver',
    status: 200,
    response: OffboardingExportDetailsSchema,
    errors: [403, 404, 503],
  })
  details(
    @Param() params: OffboardingExportParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<OffboardingExportDetails> {
    return readOffboardingExportDetails(
      this.api.writer,
      callerOf(principal, authorization),
      params.exportId,
    );
  }

  @Post('links')
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  // Bulk data about other people: a fresh second-factor sign-in, so a
  // stolen session alone never takes the package (security review).
  @RequireStepUp()
  @SelfPermission('core.self.download_export')
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary:
      'A five-minute, single-use download link for the export recipient (within 7 days of the release)',
    status: 201,
    response: OffboardingExportLinkSchema,
    errors: [403, 404, 409, 503],
  })
  link(
    @Param() params: OffboardingExportParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<OffboardingExportLink> {
    if (idempotency === undefined) throw new GuardResultMissingError('an idempotency request');
    return createOffboardingExportLink(
      this.api.writer,
      recipientOf(principal),
      idempotency,
      params.exportId,
    );
  }

  @Get('file')
  @SelfPermission('core.self.download_export')
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Download the export with a link made for the caller (single use, audited)',
    status: 200,
    response: OffboardingExportFileSchema,
    errors: [403, 404, 503],
  })
  file(
    @Param() params: OffboardingExportParamsDto,
    @Query() query: OffboardingExportFileQueryDto,
    @CurrentPrincipal() principal: Principal | undefined,
  ): Promise<OffboardingExportFile> {
    return downloadOffboardingExport(
      this.api.writer,
      recipientOf(principal),
      params.exportId,
      query.token,
    );
  }
}
