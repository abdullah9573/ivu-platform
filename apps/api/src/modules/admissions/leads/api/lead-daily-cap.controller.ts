import { Body, Controller, Get, Header, Inject, Param, Put } from '@nestjs/common';
import {
  LeadDailyCapSchema,
  LeadTenantParamsSchema,
  SetLeadDailyCapRequestSchema,
  type LeadDailyCap,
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
  idempotentResponse,
  type DatabaseClients,
  type IdempotencyRequest,
  type IdempotentResponse,
  type Principal,
  type RequestAuthorization,
} from '../../../../platform/index.js';
import { readLeadDailyCap, setLeadDailyCap } from '../application/lead-daily-cap.js';
import { idempotencyOf, leadCaller } from './leads.controller.js';

// HQ's per-tenant daily lead limit (Milestone 1 task 23b; owner decision
// 2026-12-23; SRS OPS-02, TEN-01). Both routes declare
// `franchise.lifecycle.activate` on the path's tenant (the HQ franchise
// director, role-catalog data since Milestone 1 task 1, inherits down; no
// catalog change); the database checks it again when the limit changes.
// Raising a limit widens what a franchise may do, so the change needs a
// fresh second-factor sign-in, like HQ's other franchise steps.

/** Path of a tenant's daily lead limit. */
export class LeadDailyCapParamsDto extends createZodDto(LeadTenantParamsSchema) {}
/** Body of PUT /v1/tenants/{tenantId}/lead-daily-cap. */
export class SetLeadDailyCapDto extends createZodDto(SetLeadDailyCapRequestSchema) {}

const TENANT = { type: 'tenant', from: 'param', name: 'tenantId' } as const;
/** A limit and a version. */
const CAP_BODY_LIMIT_BYTES = 256;

/** HQ's routes on a franchise's daily lead limit. */
@Controller('tenants/:tenantId/lead-daily-cap')
export class LeadDailyCapController {
  constructor(@Inject(API_DATABASE) private readonly api: DatabaseClients) {}

  @Get()
  @RequirePermission('franchise.lifecycle.activate', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: "The franchise's daily lead limit in force (500 until HQ sets one)",
    status: 200,
    response: LeadDailyCapSchema,
    errors: [403, 404, 503],
  })
  read(
    @Param() params: LeadDailyCapParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<LeadDailyCap> {
    return readLeadDailyCap(this.api.reader, leadCaller(principal, authorization), params.tenantId);
  }

  @Put()
  @Idempotent()
  @BodyLimit(CAP_BODY_LIMIT_BYTES)
  @RequireStepUp()
  @RequirePermission('franchise.lifecycle.activate', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary:
      "Set the franchise's daily lead limit (1 to 10000) at the version read; audited with the old and new limit",
    status: 200,
    response: LeadDailyCapSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async set(
    @Param() params: LeadDailyCapParamsDto,
    @Body() body: SetLeadDailyCapDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<LeadDailyCap>> {
    const { outcome, cap } = await setLeadDailyCap(this.api.writer, {
      caller: leadCaller(principal, authorization),
      tenantId: params.tenantId,
      idempotency: idempotencyOf(idempotency),
      body,
    });
    return idempotentResponse(outcome, cap);
  }
}
