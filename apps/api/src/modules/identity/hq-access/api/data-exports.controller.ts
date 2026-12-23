import { Controller, Get, Header, Inject, Param, Post, Query } from '@nestjs/common';
import {
  DataExportPageSchema,
  DataExportParamsSchema,
  DataExportSchema,
  ListDataExportsQuerySchema,
  type DataExport,
  type DataExportPage,
} from '@ivu/contracts';
import { createZodDto } from 'nestjs-zod';
import {
  API_DATABASE,
  ApiRoute,
  BodyLimit,
  CurrentAuthorization,
  CurrentIdempotencyRequest,
  CurrentPrincipal,
  HQ_TENANT_ID,
  HQ_TENANT_OBJECT,
  Idempotent,
  RequirePermission,
  RequireStepUp,
  decodeIdCursor,
  idempotentResponse,
  pageOf,
  type DatabaseClients,
  type IdempotencyRequest,
  type IdempotentResponse,
  type Principal,
  type RequestAuthorization,
} from '../../../../platform/index.js';
import { staffCaller, writeRequest } from '../../staff-admin/application/staff-access.js';
import { decideDataExport, listDataExports, readDataExport } from '../application/data-exports.js';

// The second approval of restricted exports (Milestone 1 task 57; SRS
// TEN-05, CMS-FIN-06; threat model TOP-6, Q-6). The routes act on the HQ
// tenant only: the policy guard checks `core.data_export.approve`
// (privacy_officer, security_auditor) on the fixed HQ object, and the
// database checks it again through a standard grant and refuses the
// requester. Deciding needs a fresh sign-in with a security key or passkey
// before any database work (both roles are HQ privileged) and an
// Idempotency-Key. Exports are requested by the modules that build them
// (tasks 52 and 66), not here.

/** Path of the routes on one export. */
export class DataExportParamsDto extends createZodDto(DataExportParamsSchema) {}
/** Query of GET /v1/data-exports. */
export class ListDataExportsQueryDto extends createZodDto(ListDataExportsQuerySchema) {}

const SMALL_BODY_BYTES = 1024;

@Controller('data-exports')
export class DataExportsController {
  constructor(@Inject(API_DATABASE) private readonly api: DatabaseClients) {}

  @Post(':exportId/approve')
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  @RequireStepUp({ phishingResistant: true })
  @RequirePermission('core.data_export.approve', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary:
      'Approve a restricted export as the second person (fresh security-key sign-in; never the requester)',
    status: 200,
    response: DataExportSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async approve(
    @Param() params: DataExportParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<DataExport>> {
    const request = writeRequest(principal, authorization, HQ_TENANT_ID, idempotency);
    const decided = await decideDataExport(this.api.writer, request, params.exportId, 'approve');
    return idempotentResponse(decided.outcome, decided.dataExport);
  }

  @Post(':exportId/reject')
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  @RequireStepUp({ phishingResistant: true })
  @RequirePermission('core.data_export.approve', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Reject a restricted export (the people who may approve it)',
    status: 200,
    response: DataExportSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async reject(
    @Param() params: DataExportParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<DataExport>> {
    const request = writeRequest(principal, authorization, HQ_TENANT_ID, idempotency);
    const decided = await decideDataExport(this.api.writer, request, params.exportId, 'reject');
    return idempotentResponse(decided.outcome, decided.dataExport);
  }

  @Get()
  @RequirePermission('core.data_export.approve', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'List restricted exports for their approvers (keyset pages)',
    status: 200,
    response: DataExportPageSchema,
    errors: [403, 404, 503],
  })
  async list(
    @Query() query: ListDataExportsQueryDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<DataExportPage> {
    const afterId = query.cursor === undefined ? undefined : decodeIdCursor(query.cursor);
    const rows = await listDataExports(this.api.reader, staffCaller(principal, authorization), {
      limit: query.limit,
      ...(afterId === undefined ? {} : { afterId }),
      ...(query.status === undefined ? {} : { status: query.status }),
    });
    return pageOf(rows, query.limit);
  }

  @Get(':exportId')
  @RequirePermission('core.data_export.approve', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Read one restricted export',
    status: 200,
    response: DataExportSchema,
    errors: [403, 404, 503],
  })
  async read(
    @Param() params: DataExportParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<DataExport> {
    return readDataExport(this.api.reader, staffCaller(principal, authorization), params.exportId);
  }
}
