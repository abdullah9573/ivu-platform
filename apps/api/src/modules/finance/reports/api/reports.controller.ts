import { Body, Controller, Get, Header, Inject, Param, Post, Query } from '@nestjs/common';
import {
  FinanceReportParamsSchema,
  FinanceReportQuerySchema,
  FinanceReportSchema,
  ReportExportFileQuerySchema,
  ReportExportFileSchema,
  ReportExportLinkSchema,
  ReportExportParamsSchema,
  ReportExportSchema,
  ReportExportTenantParamsSchema,
  RequestReportExportRequestSchema,
  type FinanceReport,
  type ReportExport,
  type ReportExportFile,
  type ReportExportLink,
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
  idempotentResponse,
  type DatabaseClients,
  type IdempotencyRequest,
  type IdempotentResponse,
  type Principal,
  type RequestAuthorization,
} from '../../../../platform/index.js';
import { financeCaller, financeWriteRequest } from '../../shared/application/finance-access.js';
import {
  createReportExportLink,
  downloadReportExport,
} from '../application/report-export-downloads.js';
import { readReportExport } from '../application/report-export-rows.js';
import { packageReportExport, requestReportExport } from '../application/report-exports.js';
import { readReport } from '../application/reports.js';

// Pilot financial reports of one book and their exports (Milestone 1 task
// 66; CMS-FIN-06, TEN-05, OPS-01; SEC-02, TEN-01; threat model API-1, API-4,
// TOP-6). Each route checks its permission on the book in the path (404
// outside the caller's subtree). Finance roles that read reports
// (`finance.report.read`) read them in their own scope, so a franchise sees
// only its own book; the HQ finance officer (`finance.report.export`)
// requests an export, which a second person approves at /v1/data-exports
// (task 57), packages it and downloads it with a five-minute, single-use
// link; every download is audited. State changes need an Idempotency-Key;
// nothing is cached.

/** Path of GET .../finance-reports/{reportCode}. */
export class FinanceReportParamsDto extends createZodDto(FinanceReportParamsSchema) {}
/** Query of GET .../finance-reports/{reportCode}. */
export class FinanceReportQueryDto extends createZodDto(FinanceReportQuerySchema) {}
/** Path of the book's report exports. */
export class ReportExportTenantParamsDto extends createZodDto(ReportExportTenantParamsSchema) {}
/** Path of the routes on one report export. */
export class ReportExportParamsDto extends createZodDto(ReportExportParamsSchema) {}
/** Body of POST .../finance-report-exports. */
export class RequestReportExportDto extends createZodDto(RequestReportExportRequestSchema) {}
/** Query of GET .../finance-report-exports/{exportId}/file. */
export class ReportExportFileQueryDto extends createZodDto(ReportExportFileQuerySchema) {}

const BOOK = { type: 'tenant', from: 'param', name: 'tenantId' } as const;
/** A few short fields (API-4). */
const SMALL_BODY = 1024;

@Controller('tenants/:tenantId')
export class ReportsController {
  constructor(@Inject(API_DATABASE) private readonly api: DatabaseClients) {}

  @Get('finance-reports/:reportCode')
  @RequirePermission('finance.report.read', BOOK)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'One pilot financial report of the book for a period (at most a year)',
    status: 200,
    response: FinanceReportSchema,
    errors: [403, 404, 422, 503],
  })
  async read(
    @Param() params: FinanceReportParamsDto,
    @Query() query: FinanceReportQueryDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<FinanceReport> {
    return readReport(
      this.api.reader,
      financeCaller(principal, authorization),
      params.tenantId,
      params.reportCode,
      query,
    );
  }

  @Post('finance-report-exports')
  @Idempotent()
  @BodyLimit(SMALL_BODY)
  @RequirePermission('finance.report.export', BOOK)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Request an export of a pilot report; a second person approves it at /v1/data-exports',
    status: 201,
    response: ReportExportSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async request(
    @Param() params: ReportExportTenantParamsDto,
    @Body() body: RequestReportExportDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<ReportExport>> {
    const request = financeWriteRequest(principal, authorization, params.tenantId, idempotency);
    const requested = await requestReportExport(this.api.writer, request, body);
    return idempotentResponse(requested.outcome, requested.reportExport);
  }

  @Get('finance-report-exports/:exportId')
  @RequirePermission('finance.report.export', BOOK)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Read one report export of the caller',
    status: 200,
    response: ReportExportSchema,
    errors: [403, 404, 503],
  })
  async readExport(
    @Param() params: ReportExportParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<ReportExport> {
    return readReportExport(
      this.api.reader,
      financeCaller(principal, authorization),
      params.tenantId,
      params.exportId,
    );
  }

  @Post('finance-report-exports/:exportId/package')
  @Idempotent()
  @BodyLimit(SMALL_BODY)
  @RequirePermission('finance.report.export', BOOK)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary:
      'Package an approved report export as formula-safe CSV (refused without the second approval)',
    status: 200,
    response: ReportExportSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async package(
    @Param() params: ReportExportParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<ReportExport>> {
    const request = financeWriteRequest(principal, authorization, params.tenantId, idempotency);
    const packaged = await packageReportExport(this.api.writer, request, params.exportId);
    return idempotentResponse(packaged.outcome, packaged.reportExport);
  }

  @Post('finance-report-exports/:exportId/links')
  @Idempotent()
  @BodyLimit(SMALL_BODY)
  @RequirePermission('finance.report.export', BOOK)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary:
      'A five-minute, single-use download link of a ready export (within 24 hours of the release)',
    status: 201,
    response: ReportExportLinkSchema,
    errors: [403, 404, 409, 503],
  })
  async link(
    @Param() params: ReportExportParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<ReportExportLink> {
    const request = financeWriteRequest(principal, authorization, params.tenantId, idempotency);
    return createReportExportLink(this.api.writer, request, params.exportId);
  }

  @Get('finance-report-exports/:exportId/file')
  @RequirePermission('finance.report.export', BOOK)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Download a report export with a link made for the caller (single use, audited)',
    status: 200,
    response: ReportExportFileSchema,
    errors: [403, 404, 503],
  })
  async file(
    @Param() params: ReportExportParamsDto,
    @Query() query: ReportExportFileQueryDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<ReportExportFile> {
    return downloadReportExport(
      this.api.writer,
      financeCaller(principal, authorization),
      params.tenantId,
      params.exportId,
      query.token,
    );
  }
}
