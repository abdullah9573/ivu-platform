import { Controller, Get, Header, Inject, Param, Post, Query } from '@nestjs/common';
import {
  OffboardingExportDetailsSchema,
  OffboardingExportFileSchema,
  OffboardingExportLinkSchema,
  type OffboardingExportDetails,
  type OffboardingExportFile,
  type OffboardingExportLink,
} from '@ivu/contracts';
import {
  API_DATABASE,
  ApiRoute,
  BodyLimit,
  CurrentAuthorization,
  CurrentIdempotencyRequest,
  CurrentPrincipal,
  HQ_TENANT_OBJECT,
  Idempotent,
  RequirePermission,
  RequireStepUp,
  SelfPermission,
  type DatabaseClients,
  type IdempotencyRequest,
  type Principal,
  type RequestAuthorization,
} from '../../../../platform/index.js';
import {
  createOffboardingExportLink,
  downloadOffboardingExport,
} from '../application/export-recipient.js';
import { readOffboardingExportDetails } from '../application/offboarding-export.js';
import {
  GuardResultMissingError,
  OffboardingExportFileQueryDto,
  OffboardingExportParamsDto,
  SMALL_BODY_BYTES,
  callerOf,
  recipientOf,
} from './offboarding-request.js';

// The offboarding export's second approver and recipient routes (Milestone
// 1 task 52; see offboarding.controller.ts). The recipient downloads under
// `/v1/offboarding-exports/{exportId}` with the self rule
// `core.self.download_export`: the database answers only the export's own
// recipient while the export is open to them. Nothing is cached.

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
