import { Body, Controller, Get, Header, Inject, Param, Post, Query } from '@nestjs/common';
import {
  DecideDuplicatePersonRequestSchema,
  DuplicatePersonFlagDetailSchema,
  DuplicatePersonFlagPageSchema,
  DuplicatePersonParamsSchema,
  ListDuplicatePersonsQuerySchema,
  type DuplicatePersonFlagDetail,
  type DuplicatePersonFlagPage,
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
  decodeIdCursor,
  idempotentResponse,
  type DatabaseClients,
  type IdempotencyRequest,
  type IdempotentResponse,
  type Principal,
  type RequestAuthorization,
} from '../../../../platform/index.js';
import { idempotencyOf, leadCaller } from '../../leads/api/leads.controller.js';
import {
  decideDuplicatePerson,
  listDuplicatePersons,
  readDuplicatePerson,
  type DuplicatePersonAction,
} from '../application/duplicate-persons.js';

// The HQ duplicate-person queue (Milestone 1 task 25). The routes act on
// the HQ tenant only: the policy guard checks
// `admissions.duplicate_person.review` on the fixed HQ object
// (HQ_TENANT_OBJECT, never an id from the request) and the database checks
// the permission and the scope again. Approving a link and reopening a
// decision need a fresh step-up (task 43: approvals need step-up). Answers
// hold IDs and codes only.

/** Path of the routes on one flag. */
export class DuplicatePersonParamsDto extends createZodDto(DuplicatePersonParamsSchema) {}
/** Query of GET /v1/duplicate-persons. */
export class ListDuplicatePersonsQueryDto extends createZodDto(ListDuplicatePersonsQuerySchema) {}
/** Body of every step on a flag. */
export class DecideDuplicatePersonDto extends createZodDto(DecideDuplicatePersonRequestSchema) {}

const SMALL_BODY_BYTES = 256;

const STEP = {
  status: 200,
  response: DuplicatePersonFlagDetailSchema,
  errors: [403, 404, 409, 422, 503],
} as const;

/** The HQ duplicate-person routes. */
@Controller('duplicate-persons')
export class DuplicatePersonsController {
  constructor(@Inject(API_DATABASE) private readonly api: DatabaseClients) {}

  @Get()
  @RequirePermission('admissions.duplicate_person.review', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'The HQ queue of duplicate-person flags, newest first (keyset pages; IDs only)',
    status: 200,
    response: DuplicatePersonFlagPageSchema,
    errors: [403, 404, 503],
  })
  async list(
    @Query() query: ListDuplicatePersonsQueryDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<DuplicatePersonFlagPage> {
    return listDuplicatePersons(this.api.reader, leadCaller(principal, authorization), {
      limit: query.limit,
      ...(query.cursor === undefined ? {} : { beforeId: decodeIdCursor(query.cursor) }),
      ...(query.status === undefined ? {} : { status: query.status }),
    });
  }

  @Get(':flagId')
  @RequirePermission('admissions.duplicate_person.review', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'One duplicate-person flag with its timeline (IDs only)',
    status: 200,
    response: DuplicatePersonFlagDetailSchema,
    errors: [403, 404, 503],
  })
  async read(
    @Param() params: DuplicatePersonParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<DuplicatePersonFlagDetail> {
    return readDuplicatePerson(
      this.api.reader,
      leadCaller(principal, authorization),
      params.flagId,
    );
  }

  @Post(':flagId/keep-separate')
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  @RequirePermission('admissions.duplicate_person.review', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({ ...STEP, summary: 'Keep the two persons separate: they are different people' })
  async keepSeparate(
    @Param() params: DuplicatePersonParamsDto,
    @Body() body: DecideDuplicatePersonDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<DuplicatePersonFlagDetail>> {
    return this.step('keep_separate', params, body, principal, authorization, idempotency);
  }

  @Post(':flagId/link')
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  @RequirePermission('admissions.duplicate_person.review', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({ ...STEP, summary: 'Propose a link: a second officer must approve it' })
  async proposeLink(
    @Param() params: DuplicatePersonParamsDto,
    @Body() body: DecideDuplicatePersonDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<DuplicatePersonFlagDetail>> {
    return this.step('propose_link', params, body, principal, authorization, idempotency);
  }

  @Post(':flagId/link-approval')
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  @RequireStepUp()
  @RequirePermission('admissions.duplicate_person.review', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({ ...STEP, summary: 'Approve a proposed link (a second officer, never the proposer)' })
  async approveLink(
    @Param() params: DuplicatePersonParamsDto,
    @Body() body: DecideDuplicatePersonDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<DuplicatePersonFlagDetail>> {
    return this.step('approve_link', params, body, principal, authorization, idempotency);
  }

  @Post(':flagId/link-rejection')
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  @RequirePermission('admissions.duplicate_person.review', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({ ...STEP, summary: 'Reject (or withdraw) a proposed link: the flag is open again' })
  async rejectLink(
    @Param() params: DuplicatePersonParamsDto,
    @Body() body: DecideDuplicatePersonDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<DuplicatePersonFlagDetail>> {
    return this.step('reject_link', params, body, principal, authorization, idempotency);
  }

  @Post(':flagId/reopen')
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  @RequireStepUp()
  @RequirePermission('admissions.duplicate_person.review', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({ ...STEP, summary: 'Reverse a decision by a new record: the flag is open again' })
  async reopen(
    @Param() params: DuplicatePersonParamsDto,
    @Body() body: DecideDuplicatePersonDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<DuplicatePersonFlagDetail>> {
    return this.step('reopen', params, body, principal, authorization, idempotency);
  }

  private async step(
    action: DuplicatePersonAction,
    params: DuplicatePersonParamsDto,
    body: DecideDuplicatePersonDto,
    principal: Principal | undefined,
    authorization: RequestAuthorization | undefined,
    idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<DuplicatePersonFlagDetail>> {
    const decided = await decideDuplicatePerson(this.api.writer, {
      caller: leadCaller(principal, authorization),
      idempotency: idempotencyOf(idempotency),
      flagId: params.flagId,
      action,
      rowVersion: body.rowVersion,
    });
    return idempotentResponse(decided.outcome, decided.flag);
  }
}
