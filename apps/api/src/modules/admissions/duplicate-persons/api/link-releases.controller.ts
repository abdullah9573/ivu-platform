import { Body, Controller, Header, Inject, Param, Post } from '@nestjs/common';
import {
  DecideDuplicatePersonRequestSchema,
  DuplicateLinkReleaseParamsSchema,
  DuplicatePersonFlagDetailSchema,
  DuplicatePersonParamsSchema,
  type DuplicatePersonFlagDetail,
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
  idempotentResponse,
  type DatabaseClients,
  type IdempotencyRequest,
  type IdempotentResponse,
  type Principal,
  type RequestAuthorization,
} from '../../../../platform/index.js';
import { idempotencyOf, leadCaller } from '../../leads/api/leads.controller.js';
import {
  completeLinkRelease,
  requestLinkRelease,
  withdrawLinkRelease,
} from '../application/link-releases.js';

// Releasing a `linked` duplicate-person flag (Milestone 1 task 28c; owner
// decision 2026-12-24): two different HQ admissions officers, each with a
// fresh step-up. `admissions.duplicate_person.review` on the fixed HQ object
// (never an id from the request), checked again in the database. The old
// `/reopen` route is refused on a linked flag (a database trigger).

/** Path of a flag. */
export class LinkReleaseFlagParamsDto extends createZodDto(DuplicatePersonParamsSchema) {}
/** Path of one release of a flag. */
export class LinkReleaseParamsDto extends createZodDto(DuplicateLinkReleaseParamsSchema) {}
/** Body of a release request: the flag's row version as read. */
export class RequestLinkReleaseDto extends createZodDto(DecideDuplicatePersonRequestSchema) {}

const SMALL_BODY_BYTES = 256;
const STEP = {
  status: 200,
  response: DuplicatePersonFlagDetailSchema,
  errors: [403, 404, 409, 422, 503],
} as const;

/** The two-officer release routes of a linked flag. */
@Controller('duplicate-persons/:flagId/link-releases')
export class LinkReleasesController {
  constructor(@Inject(API_DATABASE) private readonly api: DatabaseClients) {}

  @Post()
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  @RequireStepUp()
  @RequirePermission('admissions.duplicate_person.review', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({ ...STEP, summary: 'Request the release of a link: a second officer completes it' })
  async request(
    @Param() params: LinkReleaseFlagParamsDto,
    @Body() body: RequestLinkReleaseDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<DuplicatePersonFlagDetail>> {
    const done = await requestLinkRelease(this.api.writer, {
      caller: leadCaller(principal, authorization),
      idempotency: idempotencyOf(idempotency),
      flagId: params.flagId,
      rowVersion: body.rowVersion,
    });
    return idempotentResponse(done.outcome, done.flag);
  }

  @Post(':releaseId/completion')
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  @RequireStepUp()
  @RequirePermission('admissions.duplicate_person.review', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({ ...STEP, summary: 'Complete a release (a second officer): the flag is open again' })
  async complete(
    @Param() params: LinkReleaseParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<DuplicatePersonFlagDetail>> {
    const done = await completeLinkRelease(this.api.writer, {
      caller: leadCaller(principal, authorization),
      idempotency: idempotencyOf(idempotency),
      flagId: params.flagId,
      releaseId: params.releaseId,
    });
    return idempotentResponse(done.outcome, done.flag);
  }

  @Post(':releaseId/withdrawal')
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  @RequirePermission('admissions.duplicate_person.review', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({ ...STEP, summary: 'Withdraw your own open release request' })
  async withdraw(
    @Param() params: LinkReleaseParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<DuplicatePersonFlagDetail>> {
    const done = await withdrawLinkRelease(this.api.writer, {
      caller: leadCaller(principal, authorization),
      idempotency: idempotencyOf(idempotency),
      flagId: params.flagId,
      releaseId: params.releaseId,
    });
    return idempotentResponse(done.outcome, done.flag);
  }
}
