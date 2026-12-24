import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  Header,
  Inject,
  Param,
  Post,
} from '@nestjs/common';
import {
  ApplicantOffersViewSchema,
  StaffOffersViewSchema,
  type ApplicantOffersView,
  type StaffOffersView,
} from '@ivu/contracts';
import {
  API_DATABASE,
  ApiRoute,
  BodyLimit,
  CurrentAuthorization,
  CurrentIdempotencyRequest,
  CurrentPrincipal,
  Idempotent,
  RequirePermission,
  SelfPermission,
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
import { requestConditionWaiver } from '../application/condition-waivers.js';
import {
  decideApplication,
  decideOfferCondition,
  issueOffer,
  withdrawOffer,
} from '../application/counsellor-decisions.js';
import type { ApplicantOfferWrite, OfferApplicantCaller } from '../application/offer-access.js';
import { readOwnOffers, readTenantOffers } from '../application/offer-views.js';

import {
  OffersTenantParamsDto,
  TenantOfferParamsDto,
  TenantOfferConditionParamsDto,
  OwnApplicationParamsDto,
  OwnOfferParamsDto,
  DecideApplicationDto,
  IssueOfferDto,
  WithdrawOfferDto,
  DecideOfferConditionDto,
  RespondToOfferDto,
  FileAppealDto,
  RequestConditionWaiverDto,
  GuardResultMissingError,
  SMALL_BODY_BYTES,
  TENANT,
  WRITE_ERRORS,
} from './offers-api-common.js';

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
