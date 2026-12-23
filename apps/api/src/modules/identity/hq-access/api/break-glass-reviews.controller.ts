import { Body, Controller, Get, Header, Inject, Param, Post, Query } from '@nestjs/common';
import {
  BreakGlassReviewPageSchema,
  BreakGlassReviewParamsSchema,
  BreakGlassReviewSchema,
  ListBreakGlassReviewsQuerySchema,
  RecordBreakGlassReviewRequestSchema,
  type BreakGlassReview,
  type BreakGlassReviewPage,
} from '@ivu/contracts';
import { createZodDto } from 'nestjs-zod';
import {
  API_DATABASE,
  ApiRoute,
  BodyLimit,
  CurrentAuthorization,
  CurrentIdempotencyRequest,
  CurrentPrincipal,
  HQ_TENANT_ID,
  HQ_TENANT_OBJECT,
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
import { staffCaller, writeRequest } from '../../staff-admin/application/staff-access.js';
import {
  listBreakGlassReviews,
  readBreakGlassReview,
  recordBreakGlassReview,
} from '../application/break-glass-reviews.js';

// Independent review of ended break-glass grants (Milestone 1 task 57; SRS
// TEN-05; threat model TOP-6). The routes act on the HQ tenant only: the
// policy guard checks `core.break_glass.review` (security_auditor) on the
// fixed HQ object, never an id from the request, and the database checks it
// again through a standard grant. Recording needs a fresh sign-in with a
// security key or passkey before any database work (security_auditor is an
// HQ privileged role, decision log 2026-12-17) and an Idempotency-Key.

/** Path of the routes on one review. */
export class BreakGlassReviewParamsDto extends createZodDto(BreakGlassReviewParamsSchema) {}
/** Body of POST /v1/break-glass-reviews/{reviewId}/record. */
export class RecordBreakGlassReviewDto extends createZodDto(RecordBreakGlassReviewRequestSchema) {}
/** Query of GET /v1/break-glass-reviews. */
export class ListBreakGlassReviewsQueryDto extends createZodDto(ListBreakGlassReviewsQuerySchema) {}

const SMALL_BODY_BYTES = 1024;

@Controller('break-glass-reviews')
export class BreakGlassReviewsController {
  constructor(@Inject(API_DATABASE) private readonly api: DatabaseClients) {}

  @Post(':reviewId/record')
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  @RequireStepUp({ phishingResistant: true })
  @RequirePermission('core.break_glass.review', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary:
      'Record the independent review of an ended break-glass grant (fresh security-key sign-in; never the grantee, the requester or an approver)',
    status: 200,
    response: BreakGlassReviewSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async record(
    @Param() params: BreakGlassReviewParamsDto,
    @Body() body: RecordBreakGlassReviewDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<BreakGlassReview>> {
    const request = writeRequest(principal, authorization, HQ_TENANT_ID, idempotency);
    const recorded = await recordBreakGlassReview(this.api.writer, request, params.reviewId, body);
    return idempotentResponse(recorded.outcome, recorded.review);
  }

  @Get()
  @RequirePermission('core.break_glass.review', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'List the reviews of ended break-glass grants (keyset pages)',
    status: 200,
    response: BreakGlassReviewPageSchema,
    errors: [403, 404, 503],
  })
  async list(
    @Query() query: ListBreakGlassReviewsQueryDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<BreakGlassReviewPage> {
    const afterId = query.cursor === undefined ? undefined : decodeIdCursor(query.cursor);
    const rows = await listBreakGlassReviews(
      this.api.reader,
      staffCaller(principal, authorization),
      {
        limit: query.limit,
        ...(afterId === undefined ? {} : { afterId }),
        ...(query.status === undefined ? {} : { status: query.status }),
      },
    );
    return pageOf(rows, query.limit);
  }

  @Get(':reviewId')
  @RequirePermission('core.break_glass.review', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Read the review of one ended break-glass grant',
    status: 200,
    response: BreakGlassReviewSchema,
    errors: [403, 404, 503],
  })
  async read(
    @Param() params: BreakGlassReviewParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<BreakGlassReview> {
    return readBreakGlassReview(
      this.api.reader,
      staffCaller(principal, authorization),
      params.reviewId,
    );
  }
}
