import { Body, Controller, Get, Header, Inject, Param, Post, Query } from '@nestjs/common';
import {
  DecideLeadDisputeRequestSchema,
  LeadDisputePageSchema,
  LeadDisputeParamsSchema,
  LeadDisputeSchema,
  ListLeadDisputesQuerySchema,
  type LeadDispute,
  type LeadDisputePage,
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
  type DatabaseClients,
  type IdempotencyRequest,
  type IdempotentResponse,
  type Principal,
  type RequestAuthorization,
} from '../../../../platform/index.js';
import { decideLeadDispute, listLeadDisputes } from '../application/lead-disputes.js';
import { idempotencyOf, leadCaller } from './leads.controller.js';

// The HQ queue of lead disputes (Milestone 1 task 23; SRS OPS-02 "route
// disputed leads to HQ"). The routes act on the HQ tenant only: the policy
// guard checks `admissions.lead_dispute.decide` on the fixed HQ object
// (HQ_TENANT_OBJECT, never an id from the request) and the database checks
// the scope again. Answers hold IDs and codes only.

/** Path of the routes on one dispute. */
export class LeadDisputeParamsDto extends createZodDto(LeadDisputeParamsSchema) {}
/** Query of GET /v1/lead-disputes. */
export class ListLeadDisputesQueryDto extends createZodDto(ListLeadDisputesQuerySchema) {}
/** Body of POST /v1/lead-disputes/{disputeId}/decision. */
export class DecideLeadDisputeDto extends createZodDto(DecideLeadDisputeRequestSchema) {}

const SMALL_BODY_BYTES = 256;

/** The HQ lead-dispute routes. */
@Controller('lead-disputes')
export class LeadDisputesController {
  constructor(@Inject(API_DATABASE) private readonly api: DatabaseClients) {}

  @Get()
  @RequirePermission('admissions.lead_dispute.decide', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'The HQ queue of lead disputes, newest first (keyset pages; IDs only)',
    status: 200,
    response: LeadDisputePageSchema,
    errors: [403, 404, 503],
  })
  async list(
    @Query() query: ListLeadDisputesQueryDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<LeadDisputePage> {
    return listLeadDisputes(this.api.reader, leadCaller(principal, authorization), {
      limit: query.limit,
      ...(query.cursor === undefined ? {} : { beforeId: decodeIdCursor(query.cursor) }),
      ...(query.status === undefined ? {} : { status: query.status }),
    });
  }

  @Post(':disputeId/decision')
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  @RequirePermission('admissions.lead_dispute.decide', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: "Decide a lead dispute: close the raising franchise's lead as lost, or keep it",
    status: 200,
    response: LeadDisputeSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async decide(
    @Param() params: LeadDisputeParamsDto,
    @Body() body: DecideLeadDisputeDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<LeadDispute>> {
    const decided = await decideLeadDispute(this.api.writer, {
      caller: leadCaller(principal, authorization),
      disputeId: params.disputeId,
      decision: body.decision,
      idempotency: idempotencyOf(idempotency),
    });
    return idempotentResponse(decided.outcome, decided.dispute);
  }
}
