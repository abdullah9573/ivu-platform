import { Body, Controller, Get, Header, Inject, Param, Post, Query } from '@nestjs/common';
import {
  CreateSelfPrivacyRequestRequestSchema,
  ExportDownloadQuerySchema,
  ExportLinkSchema,
  ListSelfPrivacyRequestsQuerySchema,
  PrivacyExportPackageSchema,
  PrivacyRequestParamsSchema,
  SelfPrivacyRequestPageSchema,
  SelfPrivacyRequestSchema,
  type ExportLink,
  type PrivacyExportPackage,
  type SelfPrivacyRequest,
  type SelfPrivacyRequestPage,
} from '@ivu/contracts';
import { createZodDto } from 'nestjs-zod';
import {
  API_DATABASE,
  ApiRoute,
  BodyLimit,
  CurrentIdempotencyRequest,
  CurrentPrincipal,
  Idempotent,
  SelfPermission,
  decodeIdCursor,
  idempotentResponse,
  type DatabaseClients,
  type IdempotencyRequest,
  type IdempotentResponse,
  type PersonalDataKeyStore,
  type Principal,
} from '../../../../platform/index.js';
import { idempotencyOf, selfCaller } from '../../shared/privacy-access.js';
import { createExportLink, downloadExport } from '../application/exports.js';
import { createSelfRequest, listSelfRequests, readSelfRequest } from '../application/requests.js';
import { PRIVACY_KEY_STORE } from './privacy-tokens.js';

// The person's own data-subject requests (Milestone 1 task 46; SRS SEC-08,
// TEN-06). Each route has the self rule `privacy.self.request` (any
// signed-in, active person): the subject is always the caller, never a
// value from the request, and anyone else's request answers 404. The export
// is downloaded with a five-minute, single-use link made for the same
// account; every download is audited. Answers are never cached.

/** Body of POST /v1/me/privacy-requests. */
export class CreateSelfPrivacyRequestDto extends createZodDto(
  CreateSelfPrivacyRequestRequestSchema,
) {}
/** Path of one of the caller's requests. */
export class SelfPrivacyRequestParamsDto extends createZodDto(PrivacyRequestParamsSchema) {}
/** Query of GET /v1/me/privacy-requests. */
export class ListSelfPrivacyRequestsQueryDto extends createZodDto(
  ListSelfPrivacyRequestsQuerySchema,
) {}
/** Query of GET /v1/me/privacy-requests/{requestId}/export. */
export class ExportDownloadQueryDto extends createZodDto(ExportDownloadQuerySchema) {}

/** A kind and up to nine field codes (API-4). */
const CREATE_BODY_LIMIT_BYTES = 1024;
/** The link request carries no body. */
const EMPTY_BODY_LIMIT_BYTES = 256;

@Controller('me/privacy-requests')
export class SelfPrivacyRequestsController {
  constructor(
    @Inject(API_DATABASE) private readonly api: DatabaseClients,
    @Inject(PRIVACY_KEY_STORE) private readonly keyStore: PersonalDataKeyStore,
  ) {}

  @Post()
  @Idempotent()
  @BodyLimit(CREATE_BODY_LIMIT_BYTES)
  @SelfPermission('privacy.self.request')
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary:
      'Ask for an export, a correction or an erasure of your own data (one open request per kind)',
    status: 201,
    response: SelfPrivacyRequestSchema,
    errors: [403, 409, 422, 503],
  })
  async create(
    @Body() body: CreateSelfPrivacyRequestDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<SelfPrivacyRequest>> {
    const created = await createSelfRequest(this.api.writer, {
      caller: selfCaller(principal),
      idempotency: idempotencyOf(idempotency),
      body,
    });
    return idempotentResponse(created.outcome, created.request);
  }

  @Get()
  @SelfPermission('privacy.self.request')
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Your own privacy requests, newest first',
    status: 200,
    response: SelfPrivacyRequestPageSchema,
    errors: [403, 503],
  })
  async list(
    @Query() query: ListSelfPrivacyRequestsQueryDto,
    @CurrentPrincipal() principal: Principal | undefined,
  ): Promise<SelfPrivacyRequestPage> {
    return listSelfRequests(this.api.reader, selfCaller(principal), {
      limit: query.limit,
      ...(query.cursor === undefined ? {} : { beforeId: decodeIdCursor(query.cursor) }),
    });
  }

  @Get(':requestId')
  @SelfPermission('privacy.self.request')
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: "One of your own privacy requests; anyone else's answers 404",
    status: 200,
    response: SelfPrivacyRequestSchema,
    errors: [403, 404, 503],
  })
  async read(
    @Param() params: SelfPrivacyRequestParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
  ): Promise<SelfPrivacyRequest> {
    return readSelfRequest(this.api.reader, selfCaller(principal), params.requestId);
  }

  @Post(':requestId/export-link')
  @Idempotent()
  @BodyLimit(EMPTY_BODY_LIMIT_BYTES)
  @SelfPermission('privacy.self.request')
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary:
      'A five-minute, single-use download link for your own released export (only for your account)',
    status: 201,
    response: ExportLinkSchema,
    errors: [403, 404, 409, 503],
  })
  async exportLink(
    @Param() params: SelfPrivacyRequestParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<ExportLink> {
    const { link } = await createExportLink(this.api.writer, {
      caller: selfCaller(principal),
      idempotency: idempotencyOf(idempotency),
      requestId: params.requestId,
    });
    return link;
  }

  @Get(':requestId/export')
  @SelfPermission('privacy.self.request')
  @Header('Cache-Control', 'no-store')
  @Header('Content-Disposition', 'attachment; filename="ivu-privacy-export.json"')
  @ApiRoute({
    summary:
      'Download your export with a link made for your account (used once, audited); any other link answers 404',
    status: 200,
    response: PrivacyExportPackageSchema,
    errors: [403, 404, 503],
  })
  async download(
    @Param() params: SelfPrivacyRequestParamsDto,
    @Query() query: ExportDownloadQueryDto,
    @CurrentPrincipal() principal: Principal | undefined,
  ): Promise<PrivacyExportPackage> {
    return downloadExport(this.api.writer, this.keyStore, {
      caller: selfCaller(principal),
      requestId: params.requestId,
      token: query.token,
    });
  }
}
