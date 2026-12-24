import { Body, Controller, Get, Header, Inject, Param, Post } from '@nestjs/common';
import {
  CreateSafeguardingReportRequestSchema,
  SafeguardingReportParamsSchema,
  SafeguardingReportReceiptSchema,
  SafeguardingTenantParamsSchema,
  type SafeguardingReportReceipt,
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
  type AlertSink,
  type DatabaseClients,
  type IdempotencyRequest,
  type IdempotentResponse,
  type PersonalDataKeyStore,
  type Principal,
  type RequestAuthorization,
} from '../../../../platform/index.js';
import { readOwnReport } from '../application/own-reports.js';
import { reportConcern } from '../application/report-concern.js';
import { idempotencyOf, safeguardingCaller } from './safeguarding-caller.js';
import { SERVICES_ALERT_SINK, SERVICES_KEY_STORE } from './safeguarding-tokens.js';

// The safeguarding report routes of franchise staff (Milestone 1 task 45,
// go-live gate (b); SRS OPS-09, REG-04). Each declares
// `safeguarding.report.create` on the path's tenant (OpenFGA decides; 404
// outside the caller's scope), and the database checks it again on the
// caller's verified membership: the case tenant never comes from the body.
// The reporter sees only the status of their own report. Answers are never
// cached.
//
// TODO(M1-28): the student's own report route (the catalog's `student` role
// holds `safeguarding.report.create`) needs the student record and a self
// rule code, which is a role-catalog question for the owner.

/** Path of the tenant's report route. */
export class SafeguardingTenantParamsDto extends createZodDto(SafeguardingTenantParamsSchema) {}
/** Path of the reporter's own report. */
export class SafeguardingReportParamsDto extends createZodDto(SafeguardingReportParamsSchema) {}
/** Body of POST /v1/tenants/{tenantId}/safeguarding-reports. */
export class CreateSafeguardingReportDto extends createZodDto(
  CreateSafeguardingReportRequestSchema,
) {}

/** A report: up to 4000 characters of text (up to 16 KiB of UTF-8) and two codes. */
const REPORT_BODY_LIMIT_BYTES = 20 * 1024;

const TENANT = { type: 'tenant', from: 'param', name: 'tenantId' } as const;

/** The reporter's routes, under the path's tenant. */
@Controller('tenants/:tenantId/safeguarding-reports')
export class SafeguardingReportsController {
  constructor(
    @Inject(API_DATABASE) private readonly api: DatabaseClients,
    @Inject(SERVICES_KEY_STORE) private readonly keyStore: PersonalDataKeyStore,
    @Inject(SERVICES_ALERT_SINK) private readonly alert: AlertSink,
  ) {}

  @Post()
  @Idempotent()
  @BodyLimit(REPORT_BODY_LIMIT_BYTES)
  @RequirePermission('safeguarding.report.create', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary:
      'Report a safeguarding concern; it goes at once to the designated HQ safeguarding officer',
    status: 201,
    response: SafeguardingReportReceiptSchema,
    errors: [403, 404, 409, 413, 422, 503],
  })
  async report(
    @Param() params: SafeguardingTenantParamsDto,
    @Body() body: CreateSafeguardingReportDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<SafeguardingReportReceipt>> {
    const reported = await reportConcern(
      this.api.writer,
      this.keyStore,
      this.alert,
      {
        caller: safeguardingCaller(principal, authorization),
        idempotency: idempotencyOf(idempotency),
      },
      params.tenantId,
      {
        priority: body.priority,
        description: body.description,
        ...(body.subjectPersonId === undefined ? {} : { subjectPersonId: body.subjectPersonId }),
      },
    );
    return idempotentResponse(reported.outcome, reported.body);
  }

  @Get(':reportId')
  @RequirePermission('safeguarding.report.create', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: "The reporter's own safeguarding report: its status only",
    status: 200,
    response: SafeguardingReportReceiptSchema,
    errors: [403, 404, 503],
  })
  async read(
    @Param() params: SafeguardingReportParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<SafeguardingReportReceipt> {
    // The writer: the read writes its audit event (D15).
    return readOwnReport(
      this.api.writer,
      this.keyStore,
      safeguardingCaller(principal, authorization),
      params.tenantId,
      params.reportId,
    );
  }
}
