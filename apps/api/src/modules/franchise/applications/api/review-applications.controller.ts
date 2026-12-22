import { Body, Controller, Get, Header, Inject, Param, Post, Query } from '@nestjs/common';
import {
  ApproveFranchiseApplicationRequestSchema,
  DueDiligenceCheckParamsSchema,
  FranchiseApplicationPageSchema,
  FranchiseApplicationReviewSchema,
  RecordDueDiligenceCheckRequestSchema,
  RejectFranchiseApplicationRequestSchema,
  type FranchiseApplicationPage,
  type FranchiseApplicationReview,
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
  PERSONAL_DATA_KEY_STORE,
  RequirePermission,
  RequireStepUp,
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
import {
  approveApplication,
  listQueue,
  readReview,
  recordDueDiligenceCheck,
  rejectApplication,
  startDueDiligence,
  type ReviewCaller,
  type ReviewWrite,
} from '../application/review-applications.js';
import {
  FranchiseApplicationParamsDto,
  ListFranchiseApplicationsQueryDto,
} from './applicant-applications.controller.js';

// HQ's routes on franchise applications (Milestone 1 task 19; FMS-05,
// FMS-08; owner decision 2026-12-19 on the due_diligence_reviewer role).
// Each declares its permission on the fixed HQ object (never an id from the
// request): reading needs `franchise.application.read`; opening and
// recording due-diligence checks `franchise.due_diligence.record`
// (due_diligence_reviewer); approving and rejecting
// `franchise.application.decide` (franchise_director) and a fresh
// second-factor sign-in. The database refuses a decider who recorded a
// check (approver != reviewer) and an approval before all four checks
// passed. State-changing routes need an Idempotency-Key.

/** Body of POST .../checks/{checkType}. */
export class RecordDueDiligenceCheckDto extends createZodDto(
  RecordDueDiligenceCheckRequestSchema,
) {}
/** Body of POST .../approve. */
export class ApproveFranchiseApplicationDto extends createZodDto(
  ApproveFranchiseApplicationRequestSchema,
) {}
/** Body of POST .../reject. */
export class RejectFranchiseApplicationDto extends createZodDto(
  RejectFranchiseApplicationRequestSchema,
) {}
/** Path of one check. */
export class DueDiligenceCheckParamsDto extends createZodDto(DueDiligenceCheckParamsSchema) {}

const SMALL_BODY_BYTES = 1024;

/** Thrown when a route runs without the guard's results (a wiring bug, 500). */
class GuardResultMissingError extends Error {
  override readonly name = 'GuardResultMissingError';
}

function callerOf(
  principal: Principal | undefined,
  authorization: RequestAuthorization | undefined,
): ReviewCaller {
  if (principal?.kind !== 'person') throw new GuardResultMissingError('no person principal');
  const access = authorization?.access;
  if (access === undefined) throw new GuardResultMissingError('no caller context');
  return { personId: principal.personId, tenantIds: access.tenantIds };
}

function writeOf(
  principal: Principal | undefined,
  authorization: RequestAuthorization | undefined,
  idempotency: IdempotencyRequest | undefined,
): ReviewWrite {
  if (idempotency === undefined) throw new GuardResultMissingError('no idempotency request');
  return { caller: callerOf(principal, authorization), idempotency };
}

/** HQ's review of franchise applications. */
@Controller('franchise-applications')
export class ReviewApplicationsController {
  constructor(
    @Inject(API_DATABASE) private readonly api: DatabaseClients,
    @Inject(PERSONAL_DATA_KEY_STORE) private readonly keyStore: PersonalDataKeyStore,
  ) {}

  @Get()
  @RequirePermission('franchise.application.read', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'The HQ queue of franchise applications (never a draft), oldest first',
    status: 200,
    response: FranchiseApplicationPageSchema,
    errors: [403, 404, 503],
  })
  async list(
    @Query() query: ListFranchiseApplicationsQueryDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<FranchiseApplicationPage> {
    const rows = await listQueue(this.api.reader, callerOf(principal, authorization), {
      limit: query.limit,
      ...(query.cursor === undefined ? {} : { afterId: decodeIdCursor(query.cursor) }),
      ...(query.status === undefined ? {} : { status: query.status }),
    });
    return pageOf(rows, query.limit);
  }

  @Get(':applicationId')
  @RequirePermission('franchise.application.read', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'One franchise application with its owners, documents and due-diligence checks',
    status: 200,
    response: FranchiseApplicationReviewSchema,
    errors: [403, 404, 503],
  })
  async read(
    @Param() params: FranchiseApplicationParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<FranchiseApplicationReview> {
    // The writer: the read is audited in the same transaction (SEC-07).
    return readReview(
      this.api.writer,
      this.keyStore,
      callerOf(principal, authorization),
      params.applicationId,
      'GET /v1/franchise-applications/:applicationId',
    );
  }

  @Post(':applicationId/due-diligence')
  @Idempotent()
  @RequirePermission('franchise.due_diligence.record', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Open due diligence: the risk, finance, legal and academic checks start pending',
    status: 200,
    response: FranchiseApplicationReviewSchema,
    errors: [403, 404, 409, 503],
  })
  async startDueDiligence(
    @Param() params: FranchiseApplicationParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<FranchiseApplicationReview>> {
    const started = await startDueDiligence(
      this.api.writer,
      this.keyStore,
      writeOf(principal, authorization, idempotency),
      params.applicationId,
    );
    return idempotentResponse(started.outcome, started.application);
  }

  @Post(':applicationId/checks/:checkType')
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  @RequirePermission('franchise.due_diligence.record', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Record one due-diligence check as passed or failed, once, with optional evidence',
    status: 200,
    response: FranchiseApplicationReviewSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async recordCheck(
    @Param() params: DueDiligenceCheckParamsDto,
    @Body() body: RecordDueDiligenceCheckDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<FranchiseApplicationReview>> {
    const recorded = await recordDueDiligenceCheck(
      this.api.writer,
      this.keyStore,
      writeOf(principal, authorization, idempotency),
      params.applicationId,
      params.checkType,
      body,
    );
    return idempotentResponse(recorded.outcome, recorded.application);
  }

  @Post(':applicationId/approve')
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  @RequireStepUp()
  @RequirePermission('franchise.application.decide', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary:
      'Approve (all four checks passed; never a reviewer of it): the franchise tenant is created in status approved',
    status: 200,
    response: FranchiseApplicationReviewSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async approve(
    @Param() params: FranchiseApplicationParamsDto,
    @Body() body: ApproveFranchiseApplicationDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<FranchiseApplicationReview>> {
    const approved = await approveApplication(
      this.api.writer,
      this.keyStore,
      writeOf(principal, authorization, idempotency),
      params.applicationId,
      body,
    );
    return idempotentResponse(approved.outcome, approved.application);
  }

  @Post(':applicationId/reject')
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  @RequireStepUp()
  @RequirePermission('franchise.application.decide', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Reject an application before a decision (never a reviewer of it)',
    status: 200,
    response: FranchiseApplicationReviewSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async reject(
    @Param() params: FranchiseApplicationParamsDto,
    @Body() body: RejectFranchiseApplicationDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<FranchiseApplicationReview>> {
    const rejected = await rejectApplication(
      this.api.writer,
      this.keyStore,
      writeOf(principal, authorization, idempotency),
      params.applicationId,
      body,
    );
    return idempotentResponse(rejected.outcome, rejected.application);
  }
}
