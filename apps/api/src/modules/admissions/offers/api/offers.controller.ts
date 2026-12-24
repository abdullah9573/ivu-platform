import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  Header,
  Inject,
  Param,
  Post,
  Query,
} from '@nestjs/common';
import {
  ApplicantOffersViewSchema,
  ApplicationParamsSchema,
  ConditionWaiverPageSchema,
  ConditionWaiverParamsSchema,
  DecideApplicationRequestSchema,
  DecideConditionWaiverRequestSchema,
  DecideAppealRequestSchema,
  DecideOfferConditionRequestSchema,
  DecisionAppealPageSchema,
  DecisionAppealParamsSchema,
  FileAppealRequestSchema,
  IssueOfferRequestSchema,
  ListConditionWaiversQuerySchema,
  ListDecisionAppealsQuerySchema,
  OwnOfferParamsSchema,
  RequestConditionWaiverRequestSchema,
  RespondToOfferRequestSchema,
  StaffOffersViewSchema,
  TenantApplicationParamsSchema,
  TenantOfferConditionParamsSchema,
  TenantOfferParamsSchema,
  WithdrawOfferRequestSchema,
  type ApplicantOffersView,
  type ConditionWaiverPage,
  type DecisionAppealPage,
  type StaffOffersView,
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
  SelfPermission,
  decodeIdCursor,
  idempotentResponse,
  type DatabaseClients,
  type IdempotencyRequest,
  type IdempotentResponse,
  type Principal,
  type RequestAuthorization,
} from '../../../../platform/index.js';
import { ADMISSIONS_APPLICANT_CLIENT_IDS } from '../../leads/api/admissions-tokens.js';
import { idempotencyOf, leadCaller } from '../../leads/api/leads.controller.js';
import { fileAppeal, respondToOffer } from '../application/applicant-decisions.js';
import { decideAppeal, listDecisionAppeals } from '../application/appeals.js';
import {
  decideConditionWaiver,
  listConditionWaivers,
  requestConditionWaiver,
} from '../application/condition-waivers.js';
import {
  decideApplication,
  decideOfferCondition,
  issueOffer,
  withdrawOffer,
} from '../application/counsellor-decisions.js';
import type { ApplicantOfferWrite, OfferApplicantCaller } from '../application/offer-access.js';
import { readHqOffers, readOwnOffers, readTenantOffers } from '../application/offer-views.js';

// Offer, waitlist and appeal routes (Milestone 1 task 27; SRS CMS-ADM-04;
// milestone Q-16, Decisions 17, 50, 51). The counsellor of the handling
// tenant (`admissions.application.review`, checked on the path's tenant)
// reviews, waitlists, rejects, offers and decides conditions; the
// signed-in applicant (self rule `admissions.self.apply`, applicant client
// only) answers their own offer and appeals a rejection; the HQ admissions
// officer (`admissions.appeal.decide` on the HQ object, step-up) decides
// appeals. Condition waivers (task 27b, Decisions 55): the counsellor
// requests one; HQ admissions officers (`admissions.eligibility_exception.decide`
// on the HQ object, step-up; owner decision 2026-12-24) approve it, two
// different people, or refuse it. The database checks every code again.
// Answers hold decisions about a person, so they are never cached.

/** Path of one application of a tenant. */
export class OffersTenantParamsDto extends createZodDto(TenantApplicationParamsSchema) {}
/** Path of one offer of a tenant's application. */
export class TenantOfferParamsDto extends createZodDto(TenantOfferParamsSchema) {}
/** Path of one condition of a tenant's application's offer. */
export class TenantOfferConditionParamsDto extends createZodDto(TenantOfferConditionParamsSchema) {}
/** Path of the applicant's application. */
export class OwnApplicationParamsDto extends createZodDto(ApplicationParamsSchema) {}
/** Path of one offer of the applicant's application. */
export class OwnOfferParamsDto extends createZodDto(OwnOfferParamsSchema) {}
/** Path of one appeal (HQ). */
export class DecisionAppealParamsDto extends createZodDto(DecisionAppealParamsSchema) {}
/** Path of one application (HQ). */
export class OffersHqParamsDto extends createZodDto(ApplicationParamsSchema) {}
/** Body of POST .../decisions. */
export class DecideApplicationDto extends createZodDto(DecideApplicationRequestSchema) {}
/** Body of POST .../offers. */
export class IssueOfferDto extends createZodDto(IssueOfferRequestSchema) {}
/** Body of POST .../offers/{offerId}/withdrawal. */
export class WithdrawOfferDto extends createZodDto(WithdrawOfferRequestSchema) {}
/** Body of POST .../conditions/{conditionId}/decision. */
export class DecideOfferConditionDto extends createZodDto(DecideOfferConditionRequestSchema) {}
/** Body of POST /v1/me/applications/{id}/offers/{offerId}/response. */
export class RespondToOfferDto extends createZodDto(RespondToOfferRequestSchema) {}
/** Body of POST /v1/me/applications/{id}/appeals. */
export class FileAppealDto extends createZodDto(FileAppealRequestSchema) {}
/** Body of POST /v1/decision-appeals/{appealId}/decision. */
export class DecideAppealDto extends createZodDto(DecideAppealRequestSchema) {}
/** Query of the HQ appeal queue. */
export class ListDecisionAppealsQueryDto extends createZodDto(ListDecisionAppealsQuerySchema) {}
/** Body of POST .../conditions/{conditionId}/waiver-requests. */
export class RequestConditionWaiverDto extends createZodDto(RequestConditionWaiverRequestSchema) {}
/** Path of one condition waiver (HQ). */
export class ConditionWaiverParamsDto extends createZodDto(ConditionWaiverParamsSchema) {}
/** Body of POST /v1/condition-waivers/{waiverId}/decision. */
export class DecideConditionWaiverDto extends createZodDto(DecideConditionWaiverRequestSchema) {}
/** Query of the HQ waiver queue. */
export class ListConditionWaiversQueryDto extends createZodDto(ListConditionWaiversQuerySchema) {}

const TENANT = { type: 'tenant', from: 'param', name: 'tenantId' } as const;
const SMALL_BODY_BYTES = 512;
const WRITE_ERRORS = [403, 404, 409, 422, 503] as const;

/** Thrown when a route runs without the guard's results (a wiring bug, 500). */
class GuardResultMissingError extends Error {
  override readonly name = 'GuardResultMissingError';
}

/** The counsellor's offer routes, under the handling tenant. */
@Controller('tenants/:tenantId/applications/:applicationId')
export class TenantOffersController {
  constructor(@Inject(API_DATABASE) private readonly api: DatabaseClients) {}

  @Get('offers')
  @RequirePermission('admissions.application.review', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'The decisions, offers and appeals of an application this tenant handles',
    status: 200,
    response: StaffOffersViewSchema,
    errors: [403, 404, 503],
  })
  async read(
    @Param() params: OffersTenantParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<StaffOffersView> {
    return readTenantOffers(
      this.api.reader,
      leadCaller(principal, authorization),
      params.tenantId,
      params.applicationId,
    );
  }

  @Post('decisions')
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  @RequirePermission('admissions.application.review', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Start the review, put on the waiting list or reject, with a reason code',
    status: 200,
    response: StaffOffersViewSchema,
    errors: [...WRITE_ERRORS],
  })
  async decide(
    @Param() params: OffersTenantParamsDto,
    @Body() body: DecideApplicationDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<StaffOffersView>> {
    const done = await decideApplication(
      this.api.writer,
      {
        caller: leadCaller(principal, authorization),
        tenantId: params.tenantId,
        idempotency: idempotencyOf(idempotency),
      },
      params.applicationId,
      body,
    );
    return idempotentResponse(done.outcome, done.view);
  }

  @Post('offers')
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  @RequirePermission('admissions.application.review', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary:
      'Issue an offer to an eligible applicant whose identity is confirmed (after the enrollment gate)',
    status: 200,
    response: StaffOffersViewSchema,
    errors: [...WRITE_ERRORS],
  })
  async issue(
    @Param() params: OffersTenantParamsDto,
    @Body() body: IssueOfferDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<StaffOffersView>> {
    const done = await issueOffer(
      this.api.writer,
      {
        caller: leadCaller(principal, authorization),
        tenantId: params.tenantId,
        idempotency: idempotencyOf(idempotency),
      },
      params.applicationId,
      body,
    );
    return idempotentResponse(done.outcome, done.view);
  }

  @Post('offers/:offerId/withdrawal')
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  @RequirePermission('admissions.application.review', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Withdraw an issued offer, with a reason code',
    status: 200,
    response: StaffOffersViewSchema,
    errors: [...WRITE_ERRORS],
  })
  async withdraw(
    @Param() params: TenantOfferParamsDto,
    @Body() body: WithdrawOfferDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<StaffOffersView>> {
    const done = await withdrawOffer(
      this.api.writer,
      {
        caller: leadCaller(principal, authorization),
        tenantId: params.tenantId,
        idempotency: idempotencyOf(idempotency),
      },
      params.applicationId,
      params.offerId,
      body,
    );
    return idempotentResponse(done.outcome, done.view);
  }

  @Post('offers/:offerId/conditions/:conditionId/decision')
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  @RequirePermission('admissions.application.review', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Find one offer condition met or failed, from a document or by video call or post',
    status: 200,
    response: StaffOffersViewSchema,
    errors: [...WRITE_ERRORS],
  })
  async decideCondition(
    @Param() params: TenantOfferConditionParamsDto,
    @Body() body: DecideOfferConditionDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<StaffOffersView>> {
    const done = await decideOfferCondition(
      this.api.writer,
      {
        caller: leadCaller(principal, authorization),
        tenantId: params.tenantId,
        idempotency: idempotencyOf(idempotency),
      },
      params.applicationId,
      params.offerId,
      params.conditionId,
      body,
    );
    return idempotentResponse(done.outcome, done.view);
  }

  @Post('offers/:offerId/conditions/:conditionId/waiver-requests')
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  @RequirePermission('admissions.application.review', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Ask HQ to waive one pending offer condition, with a reason code',
    status: 200,
    response: StaffOffersViewSchema,
    errors: [...WRITE_ERRORS],
  })
  async requestWaiver(
    @Param() params: TenantOfferConditionParamsDto,
    @Body() body: RequestConditionWaiverDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<StaffOffersView>> {
    const done = await requestConditionWaiver(
      this.api.writer,
      {
        caller: leadCaller(principal, authorization),
        tenantId: params.tenantId,
        idempotency: idempotencyOf(idempotency),
      },
      params.applicationId,
      params.offerId,
      params.conditionId,
      body,
    );
    return idempotentResponse(done.outcome, done.view);
  }
}

/** The applicant's offer and appeal routes, open to the applicant client only. */
@Controller('me/applications/:applicationId')
export class ApplicantOffersController {
  constructor(
    @Inject(API_DATABASE) private readonly api: DatabaseClients,
    @Inject(ADMISSIONS_APPLICANT_CLIENT_IDS) private readonly applicantClients: readonly string[],
  ) {}

  private applicant(principal: Principal | undefined): OfferApplicantCaller {
    if (principal?.kind !== 'person') throw new GuardResultMissingError('no person principal');
    // Applicants sign in through the applicant client (Decisions 13).
    if (!this.applicantClients.includes(principal.clientId)) {
      throw new ForbiddenException({ code: 'admissions.applicant_client_required' });
    }
    return { personId: principal.personId };
  }

  private write(
    principal: Principal | undefined,
    idempotency: IdempotencyRequest | undefined,
  ): ApplicantOfferWrite {
    return { caller: this.applicant(principal), idempotency: idempotencyOf(idempotency) };
  }

  @Get('offers')
  @SelfPermission('admissions.self.apply')
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'The decisions, offers and appeals of your own application',
    status: 200,
    response: ApplicantOffersViewSchema,
    errors: [403, 404, 503],
  })
  async read(
    @Param() params: OwnApplicationParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
  ): Promise<ApplicantOffersView> {
    return readOwnOffers(this.api.reader, this.applicant(principal), params.applicationId);
  }

  @Post('offers/:offerId/response')
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  @SelfPermission('admissions.self.apply')
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Accept or decline your offer (a decline is final for this application)',
    status: 200,
    response: ApplicantOffersViewSchema,
    errors: [...WRITE_ERRORS],
  })
  async respond(
    @Param() params: OwnOfferParamsDto,
    @Body() body: RespondToOfferDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<ApplicantOffersView>> {
    const done = await respondToOffer(
      this.api.writer,
      this.write(principal, idempotency),
      params.applicationId,
      params.offerId,
      body,
    );
    return idempotentResponse(done.outcome, done.view);
  }

  @Post('appeals')
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  @SelfPermission('admissions.self.apply')
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Appeal the rejection of your application (once, within 30 days)',
    status: 200,
    response: ApplicantOffersViewSchema,
    errors: [...WRITE_ERRORS],
  })
  async appeal(
    @Param() params: OwnApplicationParamsDto,
    @Body() body: FileAppealDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<ApplicantOffersView>> {
    const done = await fileAppeal(
      this.api.writer,
      this.write(principal, idempotency),
      params.applicationId,
      body.groundsCode,
    );
    return idempotentResponse(done.outcome, done.view);
  }
}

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
