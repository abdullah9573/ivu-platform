import { Body, Controller, Get, Header, Inject, Param, Post, Query } from '@nestjs/common';
import {
  BillingTenantParamsSchema,
  CreateFeeScheduleRequestSchema,
  CreateFeeVersionRequestSchema,
  FeeSchedulePageSchema,
  FeeScheduleParamsSchema,
  FeeScheduleSchema,
  FeeScheduleVersionSchema,
  FeeVersionParamsSchema,
  ListFeeSchedulesQuerySchema,
  RejectRequestSchema,
  type FeeSchedule,
  type FeeSchedulePage,
  type FeeScheduleVersion,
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
import { financeCaller, financeWriteRequest } from '../../shared/application/finance-access.js';
import {
  createFeeSchedule,
  createFeeVersion,
  listFeeSchedules,
  readFeeVersion,
  stepFeeVersion,
} from '../application/fee-schedules.js';

// Fee schedule routes of one book (Milestone 1 task 18; CMS-FIN-01,
// FINF-01, DM-2; SEC-02, TEN-01; threat model API-1, API-2). Each route
// checks its permission on the book in the path (OpenFGA through the policy
// guard; a book outside the caller's subtree answers 404). Approval needs a
// fresh step-up sign-in and `finance.fee.approve`, which only HQ's finance
// approver holds; the database refuses the creator and the submitter.
// State changes need an Idempotency-Key. Fee data is not cached.

/** Path of the book's routes. */
export class FeeTenantParamsDto extends createZodDto(BillingTenantParamsSchema) {}
/** Path of the routes on one schedule. */
export class FeeScheduleParamsDto extends createZodDto(FeeScheduleParamsSchema) {}
/** Path of the routes on one version. */
export class FeeVersionParamsDto extends createZodDto(FeeVersionParamsSchema) {}
/** Body of POST .../fee-schedules. */
export class CreateFeeScheduleDto extends createZodDto(CreateFeeScheduleRequestSchema) {}
/** Body of POST .../fee-schedules/{scheduleId}/versions. */
export class CreateFeeVersionDto extends createZodDto(CreateFeeVersionRequestSchema) {}
/** Body of POST .../fee-schedule-versions/{versionId}/reject. */
export class RejectFeeVersionDto extends createZodDto(RejectRequestSchema) {}
/** Query of GET .../fee-schedules. */
export class ListFeeSchedulesQueryDto extends createZodDto(ListFeeSchedulesQuerySchema) {}

const BOOK = { type: 'tenant', from: 'param', name: 'tenantId' } as const;
/** A few short fields (API-4). */
const SMALL_BODY = 4 * 1024;
/** A whole draft: up to 50 items and 10 plans of short fields. */
const VERSION_BODY = 64 * 1024;

@Controller('tenants/:tenantId')
export class FeesController {
  constructor(@Inject(API_DATABASE) private readonly api: DatabaseClients) {}

  @Post('fee-schedules')
  @Idempotent()
  @BodyLimit(SMALL_BODY)
  @RequirePermission('finance.fee.manage', BOOK)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Create a fee schedule in the book (HQ default or local tuition, by the book)',
    status: 201,
    response: FeeScheduleSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async createSchedule(
    @Param() params: FeeTenantParamsDto,
    @Body() body: CreateFeeScheduleDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<FeeSchedule>> {
    const request = financeWriteRequest(principal, authorization, params.tenantId, idempotency);
    const created = await createFeeSchedule(this.api.writer, request, body);
    return idempotentResponse(created.outcome, created.schedule);
  }

  @Get('fee-schedules')
  @RequirePermission('finance.fee.read', BOOK)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'List the fee schedules of the book (keyset pages)',
    status: 200,
    response: FeeSchedulePageSchema,
    errors: [403, 404, 503],
  })
  async listSchedules(
    @Param() params: FeeTenantParamsDto,
    @Query() query: ListFeeSchedulesQueryDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<FeeSchedulePage> {
    const afterId = query.cursor === undefined ? undefined : decodeIdCursor(query.cursor);
    const rows = await listFeeSchedules(
      this.api.reader,
      financeCaller(principal, authorization),
      params.tenantId,
      { ...query, ...(afterId === undefined ? {} : { afterId }) },
    );
    return pageOf(rows, query.limit);
  }

  @Post('fee-schedules/:scheduleId/versions')
  @Idempotent()
  @BodyLimit(VERSION_BODY)
  @RequirePermission('finance.fee.manage', BOOK)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Draft the next version of a fee schedule with its items and installment plans',
    status: 201,
    response: FeeScheduleVersionSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async createVersion(
    @Param() params: FeeScheduleParamsDto,
    @Body() body: CreateFeeVersionDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<FeeScheduleVersion>> {
    const request = financeWriteRequest(principal, authorization, params.tenantId, idempotency);
    const created = await createFeeVersion(this.api.writer, request, params.scheduleId, body);
    return idempotentResponse(created.outcome, created.version);
  }

  @Get('fee-schedule-versions/:versionId')
  @RequirePermission('finance.fee.read', BOOK)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Read one fee schedule version with its items and installment plans',
    status: 200,
    response: FeeScheduleVersionSchema,
    errors: [403, 404, 503],
  })
  async readVersion(
    @Param() params: FeeVersionParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<FeeScheduleVersion> {
    return readFeeVersion(
      this.api.reader,
      financeCaller(principal, authorization),
      params.tenantId,
      params.versionId,
    );
  }

  @Post('fee-schedule-versions/:versionId/submit')
  @Idempotent()
  @BodyLimit(SMALL_BODY)
  @RequirePermission('finance.fee.manage', BOOK)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Submit a draft fee version for approval (it never changes after this)',
    status: 200,
    response: FeeScheduleVersionSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async submitVersion(
    @Param() params: FeeVersionParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<FeeScheduleVersion>> {
    const request = financeWriteRequest(principal, authorization, params.tenantId, idempotency);
    const changed = await stepFeeVersion(this.api.writer, request, params.versionId, {
      action: 'submit',
    });
    return idempotentResponse(changed.outcome, changed.version);
  }

  @Post('fee-schedule-versions/:versionId/approve')
  @Idempotent()
  @BodyLimit(SMALL_BODY)
  @RequireStepUp()
  @RequirePermission('finance.fee.approve', BOOK)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary:
      'Approve a submitted fee version (fresh step-up sign-in; never its creator or submitter)',
    status: 200,
    response: FeeScheduleVersionSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async approveVersion(
    @Param() params: FeeVersionParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<FeeScheduleVersion>> {
    const request = financeWriteRequest(principal, authorization, params.tenantId, idempotency);
    const changed = await stepFeeVersion(this.api.writer, request, params.versionId, {
      action: 'approve',
    });
    return idempotentResponse(changed.outcome, changed.version);
  }

  @Post('fee-schedule-versions/:versionId/reject')
  @Idempotent()
  @BodyLimit(SMALL_BODY)
  @RequireStepUp()
  @RequirePermission('finance.fee.approve', BOOK)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary:
      'Reject a submitted fee version with a reason code (fresh step-up; never its creator or submitter)',
    status: 200,
    response: FeeScheduleVersionSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async rejectVersion(
    @Param() params: FeeVersionParamsDto,
    @Body() body: RejectFeeVersionDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<FeeScheduleVersion>> {
    const request = financeWriteRequest(principal, authorization, params.tenantId, idempotency);
    const changed = await stepFeeVersion(this.api.writer, request, params.versionId, {
      action: 'reject',
      reasonCode: body.reasonCode,
    });
    return idempotentResponse(changed.outcome, changed.version);
  }
}
