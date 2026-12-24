import { Body, Controller, Get, Header, Inject, Param, Post, Query } from '@nestjs/common';
import {
  CreateCreditTransferRequestSchema,
  CreditTransferCaseSchema,
  CreditTransferListSchema,
  CreditTransferPageSchema,
  CreditTransferParamsSchema,
  DecideCreditTransferRequestSchema,
  FileDownloadSchema,
  ListCreditTransfersQuerySchema,
  TenantApplicationParamsSchema,
  type CreditTransferCase,
  type CreditTransferList,
  type CreditTransferPage,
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
import { createCreditTransferRequest, decideCreditTransfer } from '../application/equivalence.js';
import {
  listCreditTransferQueue,
  listTenantCreditTransfers,
  readCreditTransferCase,
} from '../application/equivalence-views.js';
import { issueCreditTransferDocumentDownload } from '../application/credit-transfer-documents.js';

// Equivalence and transfer-credit routes (Milestone 1 task 56; SRS
// CMS-ADM-06, HEF-02). The counsellor of the handling tenant
// (`admissions.application.review`, checked on the path's tenant) reads the
// application's requests and asks for transfer credit or prior learning;
// the HQ equivalence approver (`admissions.equivalence.decide`, role
// `equivalence_approver` of task 65, checked on the HQ object) reads the
// queue and decides (with step-up). The database checks every code again.

/** Path of one application of a tenant. */
export class CreditTransferTenantParamsDto extends createZodDto(TenantApplicationParamsSchema) {}
/** Path of one request (HQ). */
export class CreditTransferParamsDto extends createZodDto(CreditTransferParamsSchema) {}
/** Body of POST .../credit-transfer-requests. */
export class CreateCreditTransferDto extends createZodDto(CreateCreditTransferRequestSchema) {}
/** Body of POST /v1/credit-transfer-requests/{requestId}/decision. */
export class DecideCreditTransferDto extends createZodDto(DecideCreditTransferRequestSchema) {}
/** Query of the HQ queue. */
export class ListCreditTransfersQueryDto extends createZodDto(ListCreditTransfersQuerySchema) {}

const TENANT = { type: 'tenant', from: 'param', name: 'tenantId' } as const;
const SMALL_BODY_BYTES = 512;
const CREATE_BODY_BYTES = 2048;
const WRITE_ERRORS = [403, 404, 409, 422, 503] as const;

/** The counsellor's routes, under the handling tenant. */
@Controller('tenants/:tenantId/applications/:applicationId/credit-transfer-requests')
export class TenantCreditTransfersController {
  constructor(@Inject(API_DATABASE) private readonly api: DatabaseClients) {}

  @Get()
  @RequirePermission('admissions.application.review', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'The equivalence and transfer-credit requests of an application this tenant handles',
    status: 200,
    response: CreditTransferListSchema,
    errors: [403, 404, 503],
  })
  async list(
    @Param() params: CreditTransferTenantParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<CreditTransferList> {
    return listTenantCreditTransfers(
      this.api.reader,
      leadCaller(principal, authorization),
      params.tenantId,
      params.applicationId,
    );
  }

  @Post()
  @Idempotent()
  @BodyLimit(CREATE_BODY_BYTES)
  @RequirePermission('admissions.application.review', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary:
      'Ask for transfer credit or prior-learning recognition against one course of the program',
    status: 201,
    response: CreditTransferListSchema,
    errors: [...WRITE_ERRORS],
  })
  async create(
    @Param() params: CreditTransferTenantParamsDto,
    @Body() body: CreateCreditTransferDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<CreditTransferList>> {
    const done = await createCreditTransferRequest(
      this.api.writer,
      {
        caller: leadCaller(principal, authorization),
        tenantId: params.tenantId,
        idempotency: idempotencyOf(idempotency),
      },
      params.applicationId,
      body,
    );
    return idempotentResponse(done.outcome, done.list);
  }
}

/** The HQ equivalence approver's routes. */
@Controller('credit-transfer-requests')
export class HqCreditTransfersController {
  constructor(
    @Inject(API_DATABASE) private readonly api: DatabaseClients,
    @Inject(ADMISSIONS_FILE_STORAGE) private readonly storage: ObjectStorage,
    @Inject(ADMISSIONS_STAFF_DOWNLOADS) private readonly downloads: boolean,
  ) {}

  @Get()
  @RequirePermission('admissions.equivalence.decide', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'The undecided equivalence and transfer-credit requests, oldest first (keyset pages)',
    status: 200,
    response: CreditTransferPageSchema,
    errors: [403, 404, 503],
  })
  async queue(
    @Query() query: ListCreditTransfersQueryDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<CreditTransferPage> {
    return listCreditTransferQueue(this.api.reader, leadCaller(principal, authorization), {
      limit: query.limit,
      ...(query.cursor === undefined ? {} : { afterId: decodeIdCursor(query.cursor) }),
    });
  }

  @Get(':requestId')
  @RequirePermission('admissions.equivalence.decide', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'One request with the approved equivalence mappings that fit it',
    status: 200,
    response: CreditTransferCaseSchema,
    errors: [403, 404, 503],
  })
  async read(
    @Param() params: CreditTransferParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<CreditTransferCase> {
    return readCreditTransferCase(
      this.api.reader,
      leadCaller(principal, authorization),
      params.requestId,
    );
  }

  @Post(':requestId/decision')
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  @RequireStepUp()
  @RequirePermission('admissions.equivalence.decide', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary:
      'Approve or refuse a request (two different approvers approve; never your own request)',
    status: 200,
    response: CreditTransferCaseSchema,
    errors: [...WRITE_ERRORS],
  })
  async decide(
    @Param() params: CreditTransferParamsDto,
    @Body() body: DecideCreditTransferDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<CreditTransferCase>> {
    const done = await decideCreditTransfer(
      this.api.writer,
      { caller: leadCaller(principal, authorization), idempotency: idempotencyOf(idempotency) },
      params.requestId,
      body,
    );
    return idempotentResponse(done.outcome, done.view);
  }

  @Get(':requestId/document/download')
  @RequirePermission('admissions.equivalence.decide', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'A short-lived download of the evidence of an undecided request (audited)',
    status: 200,
    response: FileDownloadSchema,
    errors: [403, 404, 409, 503],
  })
  async download(
    @Param() params: CreditTransferParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<FileDownload> {
    // The writer: the read is audited before the link exists (SEC-07).
    return issueCreditTransferDocumentDownload(this.api.writer, this.storage, {
      caller: leadCaller(principal, authorization),
      requestId: params.requestId,
      route: '/v1/credit-transfer-requests/:requestId/document/download',
      enabled: this.downloads,
    });
  }
}
