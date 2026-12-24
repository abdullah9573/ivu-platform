import { Body, Controller, Get, Header, Inject, Param, Post, Query } from '@nestjs/common';
import {
  ApplicationParamsSchema,
  ApplicationTenantParamsSchema,
  ListApplicationsQuerySchema,
  ReassignApplicationRequestSchema,
  StaffApplicationPageSchema,
  StaffApplicationSchema,
  StaffApplicationSummarySchema,
  TenantApplicationParamsSchema,
  type StaffApplication,
  type StaffApplicationPage,
  type StaffApplicationSummary,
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
  decodeIdCursor,
  idempotentResponse,
  pageOf,
  type DatabaseClients,
  type IdempotencyRequest,
  type IdempotentResponse,
  type PersonalDataKeyStore,
  type Principal,
  type RequestAuthorization,
} from '../../../../platform/index.js';
import { idempotencyOf, leadCaller } from '../../leads/api/leads.controller.js';
import { ADMISSIONS_KEY_STORE } from '../../leads/api/admissions-tokens.js';
import { reassignApplication } from '../application/reassign-application.js';
import {
  listTenantApplications,
  readTenantApplication,
} from '../application/tenant-applications.js';

// Staff routes of applications (Milestone 1 task 24; SRS CMS-ADM-02,
// OPS-01, OPS-02; owner decision 2026-12-19 question 2: status and offers
// are readable only by the applicant and the handling tenant). The handling
// tenant's staff (`admissions.application.review`, the counsellor) read the
// submitted applications their tenant handles, under the path's tenant
// (TEN-01; 404 outside the caller's scope or for an application another
// tenant handles). HQ (`admissions.lead_dispute.decide`, the HQ admissions
// officer who already decides which franchise keeps a person, OPS-02)
// moves an open application to another handling tenant; the database
// checks the permission again (decision log 2026-12-23).

/** Path of a tenant's applications. */
export class ApplicationTenantParamsDto extends createZodDto(ApplicationTenantParamsSchema) {}
/** Path of one application of a tenant. */
export class TenantApplicationParamsDto extends createZodDto(TenantApplicationParamsSchema) {}
/** Path of one application (HQ). */
export class HqApplicationParamsDto extends createZodDto(ApplicationParamsSchema) {}
/** Query of a tenant's application list. */
export class ListTenantApplicationsQueryDto extends createZodDto(ListApplicationsQuerySchema) {}
/** Body of POST /v1/applications/{applicationId}/reassign. */
export class ReassignApplicationDto extends createZodDto(ReassignApplicationRequestSchema) {}

const TENANT = { type: 'tenant', from: 'param', name: 'tenantId' } as const;
const SMALL_BODY_BYTES = 512;

/** The handling tenant's applications. */
@Controller('tenants/:tenantId/applications')
export class TenantApplicationsController {
  constructor(
    @Inject(API_DATABASE) private readonly api: DatabaseClients,
    @Inject(ADMISSIONS_KEY_STORE) private readonly keyStore: PersonalDataKeyStore,
  ) {}

  @Get()
  @RequirePermission('admissions.application.review', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'The submitted applications this tenant handles, newest first (keyset pages)',
    status: 200,
    response: StaffApplicationPageSchema,
    errors: [403, 404, 503],
  })
  async list(
    @Param() params: ApplicationTenantParamsDto,
    @Query() query: ListTenantApplicationsQueryDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<StaffApplicationPage> {
    const rows = await listTenantApplications(
      this.api.reader,
      leadCaller(principal, authorization),
      params.tenantId,
      {
        limit: query.limit,
        ...(query.cursor === undefined ? {} : { beforeId: decodeIdCursor(query.cursor) }),
        ...(query.status === undefined ? {} : { status: query.status }),
      },
    );
    return pageOf(rows, query.limit);
  }

  @Get(':applicationId')
  @RequirePermission('admissions.application.review', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'One submitted application this tenant handles, with the decrypted answers',
    status: 200,
    response: StaffApplicationSchema,
    errors: [403, 404, 503],
  })
  async read(
    @Param() params: TenantApplicationParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<StaffApplication> {
    // The writer: every staff read of the answers is audited (SEC-07).
    return readTenantApplication(
      this.api.writer,
      this.keyStore,
      leadCaller(principal, authorization),
      params.tenantId,
      params.applicationId,
    );
  }
}

/** HQ's reassignment of an application to another handling tenant. */
@Controller('applications')
export class ApplicationReassignmentController {
  constructor(@Inject(API_DATABASE) private readonly api: DatabaseClients) {}

  @Post(':applicationId/reassign')
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  @RequirePermission('admissions.lead_dispute.decide', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'HQ moves an open application to another handling tenant (recorded in its timeline)',
    status: 200,
    response: StaffApplicationSummarySchema,
    errors: [403, 404, 409, 422, 503],
  })
  async reassign(
    @Param() params: HqApplicationParamsDto,
    @Body() body: ReassignApplicationDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<StaffApplicationSummary>> {
    const moved = await reassignApplication(
      this.api.writer,
      { caller: leadCaller(principal, authorization), idempotency: idempotencyOf(idempotency) },
      params.applicationId,
      body,
    );
    return idempotentResponse(moved.outcome, moved.application);
  }
}
