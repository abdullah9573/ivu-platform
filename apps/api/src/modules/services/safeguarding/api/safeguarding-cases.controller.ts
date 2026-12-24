import { Body, Controller, Get, Header, Inject, Param, Post, Query } from '@nestjs/common';
import {
  AddSafeguardingNoteRequestSchema,
  CloseSafeguardingCaseRequestSchema,
  CurrentSafeguardingDesignationSchema,
  DesignateSafeguardingOfficersRequestSchema,
  GrantSafeguardingCaseRequestSchema,
  ListSafeguardingCasesQuerySchema,
  SafeguardingAssignmentPageSchema,
  SafeguardingCaseDetailSchema,
  SafeguardingCaseGrantSchema,
  SafeguardingCasePageSchema,
  SafeguardingCaseParamsSchema,
  SafeguardingEligibleOfficersSchema,
  SafeguardingNoteCreatedSchema,
  type CurrentSafeguardingDesignation,
  type SafeguardingAssignmentPage,
  type SafeguardingCaseDetail,
  type SafeguardingCaseGrant,
  type SafeguardingCasePage,
  type SafeguardingEligibleOfficers,
  type SafeguardingNoteCreated,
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
  type PersonalDataKeyStore,
  type Principal,
  type RequestAuthorization,
} from '../../../../platform/index.js';
import { designateOfficers, readDesignation } from '../application/designations.js';
import { grantCase, listEligibleOfficers, listLeadCases } from '../application/lead-cases.js';
import {
  addCaseNote,
  closeCase,
  listOfficerCases,
  readOfficerCase,
} from '../application/officer-cases.js';
import { idempotencyOf, safeguardingCaller } from './safeguarding-caller.js';
import { SERVICES_KEY_STORE } from './safeguarding-tokens.js';

// The HQ safeguarding routes (Milestone 1 task 45, go-live gate (b); SRS
// OPS-09, REG-04, CMS-SVC-02). They act on the HQ object only
// (HQ_TENANT_OBJECT, never an id from the request), and the database checks
// the code again through a standard grant (never break-glass) plus, for an
// officer, a current assignment to the case: another officer, HQ staff
// without the assignment and any franchise caller get 404. Every read
// writes its audit event, so the reads run on the writer. Closing a case,
// assigning one and naming the officers need a fresh step-up. Answers are
// never cached.

/** Path of the routes on one case. */
export class SafeguardingCaseParamsDto extends createZodDto(SafeguardingCaseParamsSchema) {}
/** Query of the two case lists. */
export class ListSafeguardingCasesQueryDto extends createZodDto(ListSafeguardingCasesQuerySchema) {}
/** Body of POST /v1/safeguarding-cases/{caseId}/notes. */
export class AddSafeguardingNoteDto extends createZodDto(AddSafeguardingNoteRequestSchema) {}
/** Body of POST /v1/safeguarding-cases/{caseId}/closure. */
export class CloseSafeguardingCaseDto extends createZodDto(CloseSafeguardingCaseRequestSchema) {}
/** Body of POST /v1/safeguarding-case-assignments/{caseId}/grants. */
export class GrantSafeguardingCaseDto extends createZodDto(GrantSafeguardingCaseRequestSchema) {}
/** Body of POST /v1/safeguarding-designations. */
export class DesignateSafeguardingOfficersDto extends createZodDto(
  DesignateSafeguardingOfficersRequestSchema,
) {}

/** A note: up to 4000 characters of text (up to 16 KiB of UTF-8). */
const NOTE_BODY_LIMIT_BYTES = 20 * 1024;
/** IDs and codes only. */
const SMALL_BODY_BYTES = 512;

/** The safeguarding officer's routes: the cases assigned to them. */
@Controller('safeguarding-cases')
export class SafeguardingCasesController {
  constructor(
    @Inject(API_DATABASE) private readonly api: DatabaseClients,
    @Inject(SERVICES_KEY_STORE) private readonly keyStore: PersonalDataKeyStore,
  ) {}

  @Get()
  @RequirePermission('safeguarding.case.handle', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'The safeguarding cases assigned to the caller, newest first (IDs and codes only)',
    status: 200,
    response: SafeguardingCasePageSchema,
    errors: [403, 404, 503],
  })
  async list(
    @Query() query: ListSafeguardingCasesQueryDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<SafeguardingCasePage> {
    return listOfficerCases(this.api.writer, safeguardingCaller(principal, authorization), {
      limit: query.limit,
      ...(query.cursor === undefined ? {} : { beforeId: decodeIdCursor(query.cursor) }),
    });
  }

  @Get(':caseId')
  @RequirePermission('safeguarding.case.handle', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'One safeguarding case assigned to the caller, with its notes (audited)',
    status: 200,
    response: SafeguardingCaseDetailSchema,
    errors: [403, 404, 503],
  })
  async read(
    @Param() params: SafeguardingCaseParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<SafeguardingCaseDetail> {
    return readOfficerCase(
      this.api.writer,
      this.keyStore,
      safeguardingCaller(principal, authorization),
      params.caseId,
    );
  }

  @Post(':caseId/notes')
  @Idempotent()
  @BodyLimit(NOTE_BODY_LIMIT_BYTES)
  @RequirePermission('safeguarding.case.handle', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Add a note to an open safeguarding case assigned to the caller',
    status: 201,
    response: SafeguardingNoteCreatedSchema,
    errors: [403, 404, 409, 413, 422, 503],
  })
  async addNote(
    @Param() params: SafeguardingCaseParamsDto,
    @Body() body: AddSafeguardingNoteDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<SafeguardingNoteCreated>> {
    const added = await addCaseNote(
      this.api.writer,
      this.keyStore,
      {
        caller: safeguardingCaller(principal, authorization),
        idempotency: idempotencyOf(idempotency),
      },
      params.caseId,
      body.text,
    );
    return idempotentResponse(added.outcome, added.body);
  }

  @Post(':caseId/closure')
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  @RequireStepUp()
  @RequirePermission('safeguarding.case.handle', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Close an open safeguarding case assigned to the caller, with an outcome',
    status: 200,
    response: SafeguardingCaseDetailSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async close(
    @Param() params: SafeguardingCaseParamsDto,
    @Body() body: CloseSafeguardingCaseDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<SafeguardingCaseDetail>> {
    const closed = await closeCase(
      this.api.writer,
      this.keyStore,
      {
        caller: safeguardingCaller(principal, authorization),
        idempotency: idempotencyOf(idempotency),
      },
      params.caseId,
      { outcome: body.outcome, rowVersion: body.rowVersion },
    );
    return idempotentResponse(closed.outcome, closed.body);
  }
}

/** The safeguarding lead's routing routes: IDs, status and assignees, never content. */
@Controller('safeguarding-case-assignments')
export class SafeguardingAssignmentsController {
  constructor(
    @Inject(API_DATABASE) private readonly api: DatabaseClients,
    @Inject(SERVICES_KEY_STORE) private readonly keyStore: PersonalDataKeyStore,
  ) {}

  @Get()
  @RequirePermission('safeguarding.case.assign', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Every safeguarding case with its current assignees, newest first (no content)',
    status: 200,
    response: SafeguardingAssignmentPageSchema,
    errors: [403, 404, 503],
  })
  async list(
    @Query() query: ListSafeguardingCasesQueryDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<SafeguardingAssignmentPage> {
    return listLeadCases(this.api.writer, safeguardingCaller(principal, authorization), {
      limit: query.limit,
      ...(query.cursor === undefined ? {} : { beforeId: decodeIdCursor(query.cursor) }),
    });
  }

  @Get(':caseId/eligible-officers')
  @RequireStepUp()
  @RequirePermission('safeguarding.case.assign', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'The officers who may take a case (conflicted people left out; audited, 30 an hour)',
    status: 200,
    response: SafeguardingEligibleOfficersSchema,
    errors: [403, 404, 503],
  })
  async eligible(
    @Param() params: SafeguardingCaseParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<SafeguardingEligibleOfficers> {
    return listEligibleOfficers(
      this.api.writer,
      this.keyStore,
      safeguardingCaller(principal, authorization),
      params.caseId,
    );
  }

  @Post(':caseId/grants')
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  @RequireStepUp()
  @RequirePermission('safeguarding.case.assign', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Reassign a safeguarding case or add an officer (never oneself or the subject)',
    status: 201,
    response: SafeguardingCaseGrantSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async grant(
    @Param() params: SafeguardingCaseParamsDto,
    @Body() body: GrantSafeguardingCaseDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<SafeguardingCaseGrant>> {
    const granted = await grantCase(
      this.api.writer,
      this.keyStore,
      {
        caller: safeguardingCaller(principal, authorization),
        idempotency: idempotencyOf(idempotency),
      },
      params.caseId,
      { personId: body.personId, mode: body.mode },
    );
    return idempotentResponse(granted.outcome, granted.body);
  }
}

/** The designated officer and the named alternate (Q-37), set by a safeguarding lead. */
@Controller('safeguarding-designations')
export class SafeguardingDesignationsController {
  constructor(@Inject(API_DATABASE) private readonly api: DatabaseClients) {}

  @Get('current')
  @RequirePermission('safeguarding.case.assign', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'The designated HQ safeguarding officer and the named alternate',
    status: 200,
    response: CurrentSafeguardingDesignationSchema,
    errors: [403, 404, 503],
  })
  async current(
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<CurrentSafeguardingDesignation> {
    return readDesignation(this.api.writer, safeguardingCaller(principal, authorization));
  }

  @Post()
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  @RequireStepUp()
  @RequirePermission('safeguarding.case.assign', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Name the designated safeguarding officer and the alternate (two current officers)',
    status: 201,
    response: CurrentSafeguardingDesignationSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async designate(
    @Body() body: DesignateSafeguardingOfficersDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<CurrentSafeguardingDesignation>> {
    const designated = await designateOfficers(
      this.api.writer,
      {
        caller: safeguardingCaller(principal, authorization),
        idempotency: idempotencyOf(idempotency),
      },
      { officerPersonId: body.officerPersonId, alternatePersonId: body.alternatePersonId },
    );
    return idempotentResponse(designated.outcome, designated.body);
  }
}
