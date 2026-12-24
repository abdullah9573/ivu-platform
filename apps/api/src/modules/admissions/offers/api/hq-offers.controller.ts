import { Body, Controller, Get, Header, Inject, Param, Post, Query } from '@nestjs/common';
import {
  ConditionWaiverPageSchema,
  DecisionAppealPageSchema,
  StaffOffersViewSchema,
  type ConditionWaiverPage,
  type DecisionAppealPage,
  type StaffOffersView,
} from '@ivu/contracts';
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
import { idempotencyOf, leadCaller } from '../../leads/api/leads.controller.js';
import { decideAppeal, listDecisionAppeals } from '../application/appeals.js';
import { decideConditionWaiver, listConditionWaivers } from '../application/condition-waivers.js';
import { readHqOffers } from '../application/offer-views.js';

import {
  DecisionAppealParamsDto,
  OffersHqParamsDto,
  DecideAppealDto,
  ListDecisionAppealsQueryDto,
  ConditionWaiverParamsDto,
  DecideConditionWaiverDto,
  ListConditionWaiversQueryDto,
  SMALL_BODY_BYTES,
  WRITE_ERRORS,
} from './offers-api-common.js';

// HQ's offer routes (Milestone 1 tasks 27 and 27b; CMS-ADM-04, Decisions 50,
// 55): the admissions officer decides appeals and condition waivers on the
// HQ object, with step-up. The counsellor's and the applicant's routes are
// in offers.controller.ts.

/** The HQ admissions officer's appeal routes. */
@Controller()
export class HqAppealsController {
  constructor(@Inject(API_DATABASE) private readonly api: DatabaseClients) {}

  @Get('decision-appeals')
  @RequirePermission('admissions.appeal.decide', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'The open appeals of rejections, oldest first (keyset pages)',
    status: 200,
    response: DecisionAppealPageSchema,
    errors: [403, 404, 503],
  })
  async queue(
    @Query() query: ListDecisionAppealsQueryDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<DecisionAppealPage> {
    return listDecisionAppeals(this.api.reader, leadCaller(principal, authorization), {
      limit: query.limit,
      ...(query.cursor === undefined ? {} : { afterId: decodeIdCursor(query.cursor) }),
    });
  }

  @Get('applications/:applicationId/offers')
  @RequirePermission('admissions.appeal.decide', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'The decisions, offers and appeals of one application, for the HQ admissions officer',
    status: 200,
    response: StaffOffersViewSchema,
    errors: [403, 404, 503],
  })
  async read(
    @Param() params: OffersHqParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<StaffOffersView> {
    return readHqOffers(
      this.api.reader,
      leadCaller(principal, authorization),
      params.applicationId,
    );
  }

  @Post('decision-appeals/:appealId/decision')
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  @RequireStepUp()
  @RequirePermission('admissions.appeal.decide', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary:
      'Uphold or dismiss an appeal (never by someone who took an earlier decision on the application)',
    status: 200,
    response: StaffOffersViewSchema,
    errors: [...WRITE_ERRORS],
  })
  async decide(
    @Param() params: DecisionAppealParamsDto,
    @Body() body: DecideAppealDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<StaffOffersView>> {
    const done = await decideAppeal(
      this.api.writer,
      { caller: leadCaller(principal, authorization), idempotency: idempotencyOf(idempotency) },
      params.appealId,
      body,
    );
    return idempotentResponse(done.outcome, done.view);
  }
}

/** The HQ admissions officer's condition waiver routes (task 27b). */
@Controller('condition-waivers')
export class HqConditionWaiversController {
  constructor(@Inject(API_DATABASE) private readonly api: DatabaseClients) {}

  @Get()
  @RequirePermission('admissions.eligibility_exception.decide', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'The open offer condition waivers, oldest first (keyset pages)',
    status: 200,
    response: ConditionWaiverPageSchema,
    errors: [403, 404, 503],
  })
  async queue(
    @Query() query: ListConditionWaiversQueryDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<ConditionWaiverPage> {
    return listConditionWaivers(this.api.reader, leadCaller(principal, authorization), {
      limit: query.limit,
      ...(query.cursor === undefined ? {} : { afterId: decodeIdCursor(query.cursor) }),
    });
  }

  @Post(':waiverId/decision')
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  @RequireStepUp()
  @RequirePermission('admissions.eligibility_exception.decide', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary:
      'Approve (two different HQ officers) or refuse an offer condition waiver, never the requester',
    status: 200,
    response: StaffOffersViewSchema,
    errors: [...WRITE_ERRORS],
  })
  async decide(
    @Param() params: ConditionWaiverParamsDto,
    @Body() body: DecideConditionWaiverDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<StaffOffersView>> {
    const done = await decideConditionWaiver(
      this.api.writer,
      { caller: leadCaller(principal, authorization), idempotency: idempotencyOf(idempotency) },
      params.waiverId,
      body,
    );
    return idempotentResponse(done.outcome, done.view);
  }
}
