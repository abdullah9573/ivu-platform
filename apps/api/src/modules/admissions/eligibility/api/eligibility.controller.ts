import { Body, Controller, Get, Header, Inject, Param, Post, Query } from '@nestjs/common';
import {
  ApplicationDocumentPathSchema,
  ApplicationParamsSchema,
  ConfirmIdentityRequestSchema,
  DecideEligibilityExceptionRequestSchema,
  EligibilityExceptionPageSchema,
  EligibilityViewSchema,
  EvaluateEligibilityRequestSchema,
  FileDownloadSchema,
  ListEligibilityExceptionsQuerySchema,
  RecordEligibilityCheckRequestSchema,
  RequestEligibilityExceptionRequestSchema,
  TenantApplicationDocumentParamsSchema,
  TenantApplicationParamsSchema,
  type EligibilityExceptionPage,
  type EligibilityView,
  type FileDownload,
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
  RequirePermission,
  RequireStepUp,
  decodeIdCursor,
  idempotentResponse,
  type DatabaseClients,
  type IdempotencyRequest,
  type IdempotentResponse,
  type Principal,
  type RequestAuthorization,
} from '../../../../platform/index.js';
import type { ObjectStorage } from '../../../files/index.js';
import { idempotencyOf, leadCaller } from '../../leads/api/leads.controller.js';
import {
  ADMISSIONS_FILE_STORAGE,
  ADMISSIONS_STAFF_DOWNLOADS,
} from '../../leads/api/admissions-tokens.js';
import {
  confirmApplicantIdentity,
  decideEligibilityException,
  evaluateEligibility,
  recordEligibilityCheck,
  requestEligibilityException,
} from '../application/eligibility.js';
import {
  listEligibilityExceptions,
  readHqEligibility,
  readTenantEligibility,
} from '../application/eligibility-views.js';
import { issueStaffDocumentDownload } from '../application/staff-documents.js';

// Eligibility routes (Milestone 1 task 26; SRS CMS-ADM-02, CMS-ADM-03,
// OPS-03; milestone Q-16, Decisions 51). The counsellor of the handling
// tenant (`admissions.application.review`, checked on the path's tenant)
// records findings, runs the rule and requests exceptions; the HQ admissions
// officer decides exceptions (`admissions.eligibility_exception.decide`, with
// step-up) and confirms identities (`admissions.identity.confirm`, with
// step-up, as is the identity document download), checked
// on the HQ object. The database checks every code again.

/** Path of one application of a tenant. */
export class EligibilityTenantParamsDto extends createZodDto(TenantApplicationParamsSchema) {}
/** Path of one application (HQ). */
export class EligibilityHqParamsDto extends createZodDto(ApplicationParamsSchema) {}
/** Path of one document of a tenant's application. */
export class TenantDocumentParamsDto extends createZodDto(TenantApplicationDocumentParamsSchema) {}
/** Path of one document of an application (HQ). */
export class HqDocumentParamsDto extends createZodDto(ApplicationDocumentPathSchema) {}
/** Body of POST .../eligibility/checks. */
export class RecordEligibilityCheckDto extends createZodDto(RecordEligibilityCheckRequestSchema) {}
/** Body of POST .../eligibility/evaluate. */
export class EvaluateEligibilityDto extends createZodDto(EvaluateEligibilityRequestSchema) {}
/** Body of POST .../eligibility/exception-request. */
export class RequestEligibilityExceptionDto extends createZodDto(
  RequestEligibilityExceptionRequestSchema,
) {}
/** Body of POST /v1/applications/{applicationId}/eligibility/exception-decision. */
export class DecideEligibilityExceptionDto extends createZodDto(
  DecideEligibilityExceptionRequestSchema,
) {}
/** Body of POST /v1/applications/{applicationId}/identity-confirmations. */
export class ConfirmIdentityDto extends createZodDto(ConfirmIdentityRequestSchema) {}
/** Query of the HQ exception queue. */
export class ListEligibilityExceptionsQueryDto extends createZodDto(
  ListEligibilityExceptionsQuerySchema,
) {}

const TENANT = { type: 'tenant', from: 'param', name: 'tenantId' } as const;
const SMALL_BODY_BYTES = 512;
const WRITE_ERRORS = [403, 404, 409, 422, 503] as const;

/** The counsellor's eligibility routes, under the handling tenant. */
@Controller('tenants/:tenantId/applications/:applicationId')
export class TenantEligibilityController {
  constructor(
    @Inject(API_DATABASE) private readonly api: DatabaseClients,
    @Inject(ADMISSIONS_FILE_STORAGE) private readonly storage: ObjectStorage,
    @Inject(ADMISSIONS_STAFF_DOWNLOADS) private readonly downloads: boolean,
  ) {}

  @Get('eligibility')
  @RequirePermission('admissions.application.review', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'The eligibility of an application this tenant handles: rule, findings, decisions',
    status: 200,
    response: EligibilityViewSchema,
    errors: [403, 404, 503],
  })
  async read(
    @Param() params: EligibilityTenantParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<EligibilityView> {
    return readTenantEligibility(
      this.api.reader,
      leadCaller(principal, authorization),
      params.tenantId,
      params.applicationId,
    );
  }

  @Post('eligibility/checks')
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  @RequirePermission('admissions.application.review', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary:
      'Record one finding for one check of the rule, from a document or by video call or post',
    status: 200,
    response: EligibilityViewSchema,
    errors: [...WRITE_ERRORS],
  })
  async recordCheck(
    @Param() params: EligibilityTenantParamsDto,
    @Body() body: RecordEligibilityCheckDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<EligibilityView>> {
    const done = await recordEligibilityCheck(
      this.api.writer,
      {
        caller: leadCaller(principal, authorization),
        tenantId: params.tenantId,
        idempotency: idempotencyOf(idempotency),
      },
      params.applicationId,
      body,
    );
    return idempotentResponse(done.outcome, done.eligibility);
  }

  @Post('eligibility/evaluate')
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  @RequirePermission('admissions.application.review', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary:
      'Let the approved rule decide eligibility from the findings (after the enrollment gate)',
    status: 200,
    response: EligibilityViewSchema,
    errors: [...WRITE_ERRORS],
  })
  async evaluate(
    @Param() params: EligibilityTenantParamsDto,
    @Body() _body: EvaluateEligibilityDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<EligibilityView>> {
    const done = await evaluateEligibility(
      this.api.writer,
      {
        caller: leadCaller(principal, authorization),
        tenantId: params.tenantId,
        idempotency: idempotencyOf(idempotency),
      },
      params.applicationId,
    );
    return idempotentResponse(done.outcome, done.eligibility);
  }

  @Post('eligibility/exception-request')
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  @RequirePermission('admissions.application.review', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Ask the HQ admissions officer for an exception after the rule said not eligible',
    status: 200,
    response: EligibilityViewSchema,
    errors: [...WRITE_ERRORS],
  })
  async requestException(
    @Param() params: EligibilityTenantParamsDto,
    @Body() body: RequestEligibilityExceptionDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<EligibilityView>> {
    const done = await requestEligibilityException(
      this.api.writer,
      {
        caller: leadCaller(principal, authorization),
        tenantId: params.tenantId,
        idempotency: idempotencyOf(idempotency),
      },
      params.applicationId,
      body,
    );
    return idempotentResponse(done.outcome, done.eligibility);
  }

  @Get('documents/:documentId/download')
  @RequirePermission('admissions.application.review', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'A short-lived download of one academic document of the application (audited)',
    status: 200,
    response: FileDownloadSchema,
    errors: [403, 404, 409, 503],
  })
  async download(
    @Param() params: TenantDocumentParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<FileDownload> {
    // The writer: the read is audited before the link exists (SEC-07).
    return issueStaffDocumentDownload(this.api.writer, this.storage, {
      caller: leadCaller(principal, authorization),
      tenantId: params.tenantId,
      applicationId: params.applicationId,
      documentId: params.documentId,
      expect: 'evidence',
      enabled: this.downloads,
      route: '/v1/tenants/:tenantId/applications/:applicationId/documents/:documentId/download',
    });
  }
}

/** The HQ admissions officer's eligibility routes. */
@Controller()
export class HqEligibilityController {
  constructor(
    @Inject(API_DATABASE) private readonly api: DatabaseClients,
    @Inject(ADMISSIONS_FILE_STORAGE) private readonly storage: ObjectStorage,
    @Inject(ADMISSIONS_STAFF_DOWNLOADS) private readonly downloads: boolean,
  ) {}

  @Get('eligibility-exceptions')
  @RequirePermission('admissions.eligibility_exception.decide', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'The open eligibility exception requests, oldest first (keyset pages)',
    status: 200,
    response: EligibilityExceptionPageSchema,
    errors: [403, 404, 503],
  })
  async queue(
    @Query() query: ListEligibilityExceptionsQueryDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<EligibilityExceptionPage> {
    return listEligibilityExceptions(this.api.reader, leadCaller(principal, authorization), {
      limit: query.limit,
      ...(query.cursor === undefined ? {} : { afterId: decodeIdCursor(query.cursor) }),
    });
  }

  @Get('applications/:applicationId/eligibility')
  @RequirePermission('admissions.eligibility_exception.decide', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'The eligibility of one application, for the HQ admissions officer',
    status: 200,
    response: EligibilityViewSchema,
    errors: [403, 404, 503],
  })
  async read(
    @Param() params: EligibilityHqParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<EligibilityView> {
    return readHqEligibility(
      this.api.reader,
      leadCaller(principal, authorization),
      params.applicationId,
    );
  }

  @Post('applications/:applicationId/eligibility/exception-decision')
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  @RequireStepUp()
  @RequirePermission('admissions.eligibility_exception.decide', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Approve or refuse an eligibility exception request (never your own request)',
    status: 200,
    response: EligibilityViewSchema,
    errors: [...WRITE_ERRORS],
  })
  async decide(
    @Param() params: EligibilityHqParamsDto,
    @Body() body: DecideEligibilityExceptionDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<EligibilityView>> {
    const done = await decideEligibilityException(
      this.api.writer,
      { caller: leadCaller(principal, authorization), idempotency: idempotencyOf(idempotency) },
      params.applicationId,
      body,
    );
    return idempotentResponse(done.outcome, done.eligibility);
  }

  @Post('applications/:applicationId/identity-confirmations')
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  @RequireStepUp()
  @RequirePermission('admissions.identity.confirm', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary:
      "Record the applicant's identity check with its method (document, video call, in person)",
    status: 200,
    response: EligibilityViewSchema,
    errors: [...WRITE_ERRORS],
  })
  async confirmIdentity(
    @Param() params: EligibilityHqParamsDto,
    @Body() body: ConfirmIdentityDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<EligibilityView>> {
    const done = await confirmApplicantIdentity(
      this.api.writer,
      { caller: leadCaller(principal, authorization), idempotency: idempotencyOf(idempotency) },
      params.applicationId,
      body,
    );
    return idempotentResponse(done.outcome, done.eligibility);
  }

  @Get('applications/:applicationId/documents/:documentId/download')
  @RequirePermission('admissions.eligibility_exception.decide', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'A short-lived download of one academic document of an application for HQ (audited)',
    status: 200,
    response: FileDownloadSchema,
    errors: [403, 404, 409, 503],
  })
  async download(
    @Param() params: HqDocumentParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<FileDownload> {
    return issueStaffDocumentDownload(this.api.writer, this.storage, {
      caller: leadCaller(principal, authorization),
      tenantId: null,
      applicationId: params.applicationId,
      documentId: params.documentId,
      expect: 'evidence',
      enabled: this.downloads,
      route: '/v1/applications/:applicationId/documents/:documentId/download',
    });
  }

  @Get('applications/:applicationId/identity-documents/:documentId/download')
  @RequireStepUp()
  @RequirePermission('admissions.identity.confirm', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary:
      "A short-lived download of the applicant's identity document for the identity check (step-up; audited)",
    status: 200,
    response: FileDownloadSchema,
    errors: [403, 404, 409, 503],
  })
  async downloadIdentity(
    @Param() params: HqDocumentParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<FileDownload> {
    return issueStaffDocumentDownload(this.api.writer, this.storage, {
      caller: leadCaller(principal, authorization),
      tenantId: null,
      applicationId: params.applicationId,
      documentId: params.documentId,
      expect: 'identity',
      enabled: this.downloads,
      route: '/v1/applications/:applicationId/identity-documents/:documentId/download',
    });
  }
}
