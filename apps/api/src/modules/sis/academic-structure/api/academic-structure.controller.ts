import {
  Body,
  Controller,
  Get,
  Header,
  Inject,
  Param,
  Patch,
  Post,
  Put,
  Query,
} from '@nestjs/common';
import {
  AcademicCalendarPageSchema,
  AcademicCalendarParamsSchema,
  AcademicCalendarSchema,
  AcademicSessionPageSchema,
  AcademicSessionParamsSchema,
  AcademicSessionSchema,
  CourseOfferingPageSchema,
  CourseOfferingParamsSchema,
  CourseOfferingSchema,
  CreateAcademicCalendarRequestSchema,
  CreateAcademicSessionRequestSchema,
  CreateCourseOfferingRequestSchema,
  CreateIntakeRequestSchema,
  CreateSectionRequestSchema,
  IntakePageSchema,
  IntakeParamsSchema,
  IntakeSchema,
  ListIntakesQuerySchema,
  ListStructureQuerySchema,
  SectionPageSchema,
  SectionParamsSchema,
  SectionSchema,
  SessionDateParamsSchema,
  SetSessionDateRequestSchema,
  UpdateCapacityRequestSchema,
  UpdateIntakeRequestSchema,
  type AcademicCalendar,
  type AcademicCalendarPage,
  type AcademicSession,
  type AcademicSessionPage,
  type CourseOffering,
  type CourseOfferingPage,
  type Intake,
  type IntakePage,
  type Section,
  type SectionPage,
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
  pageOf,
  type DatabaseClients,
  type IdempotencyRequest,
  type IdempotentResponse,
  type Principal,
  type RequestAuthorization,
} from '../../../../platform/index.js';
import {
  createCalendar,
  createIntake,
  createOffering,
  createSection,
  createSession,
  listCalendars,
  listIntakes,
  listOfferings,
  listSections,
  listSessions,
  readSession,
  setSessionDate,
  updateIntake,
  updateOfferingCapacity,
  updateSectionCapacity,
} from '../application/academic-structure.js';
import { structureCaller, structureWriteRequest } from '../application/structure-access.js';

// The registrar's academic structure routes (Milestone 1 task 22; data
// model 2.7; CMS-SIS-03; FMS-09, OPS-06: HQ owns the academic structure).
// Every route checks `sis.record.manage` on the fixed HQ object, never on
// an id from the request; the database guard admits only HQ staff as a
// second wall. Course offerings and sections are not object-scope checks
// here: no route checks the `course_offering` or `section` object types
// yet, so their object-to-tenant tuples are never synced (milestone rule
// "Object scopes need their tuples first"; decision log 2026-12-22). State
// changes need an Idempotency-Key; structure data is not cached.

/** Body of POST /v1/academic-calendars. */
export class CreateAcademicCalendarDto extends createZodDto(CreateAcademicCalendarRequestSchema) {}
/** Body of POST /v1/academic-calendars/{calendarId}/sessions. */
export class CreateAcademicSessionDto extends createZodDto(CreateAcademicSessionRequestSchema) {}
/** Body of PUT /v1/academic-sessions/{sessionId}/dates/{kind}. */
export class SetSessionDateDto extends createZodDto(SetSessionDateRequestSchema) {}
/** Body of POST /v1/intakes. */
export class CreateIntakeDto extends createZodDto(CreateIntakeRequestSchema) {}
/** Body of PATCH /v1/intakes/{intakeId}. */
export class UpdateIntakeDto extends createZodDto(UpdateIntakeRequestSchema) {}
/** Body of POST .../course-offerings. */
export class CreateCourseOfferingDto extends createZodDto(CreateCourseOfferingRequestSchema) {}
/** Body of POST .../sections. */
export class CreateSectionDto extends createZodDto(CreateSectionRequestSchema) {}
/** Body of the capacity changes. */
export class UpdateCapacityDto extends createZodDto(UpdateCapacityRequestSchema) {}
/** Path of one calendar. */
export class AcademicCalendarParamsDto extends createZodDto(AcademicCalendarParamsSchema) {}
/** Path of one session. */
export class AcademicSessionParamsDto extends createZodDto(AcademicSessionParamsSchema) {}
/** Path of one key date. */
export class SessionDateParamsDto extends createZodDto(SessionDateParamsSchema) {}
/** Path of one intake. */
export class IntakeParamsDto extends createZodDto(IntakeParamsSchema) {}
/** Path of one offering. */
export class CourseOfferingParamsDto extends createZodDto(CourseOfferingParamsSchema) {}
/** Path of one section. */
export class SectionParamsDto extends createZodDto(SectionParamsSchema) {}
/** Query of the structure lists. */
export class ListStructureQueryDto extends createZodDto(ListStructureQuerySchema) {}
/** Query of GET /v1/intakes. */
export class ListIntakesQueryDto extends createZodDto(ListIntakesQuerySchema) {}

/** A few short fields (API-4). */
const SMALL_BODY = 2 * 1024;

function afterIdOf(cursor: string | undefined): { afterId?: string } {
  return cursor === undefined ? {} : { afterId: decodeIdCursor(cursor) };
}

/** The registrar's academic structure. */
@Controller()
export class AcademicStructureController {
  constructor(@Inject(API_DATABASE) private readonly api: DatabaseClients) {}

  @Post('academic-calendars')
  @Idempotent()
  @BodyLimit(SMALL_BODY)
  @RequirePermission('sis.record.manage', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Create an academic calendar (HQ registrar)',
    status: 201,
    response: AcademicCalendarSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async createCalendar(
    @Body() body: CreateAcademicCalendarDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<AcademicCalendar>> {
    const request = structureWriteRequest(principal, authorization, idempotency);
    const created = await createCalendar(this.api.writer, request, body);
    return idempotentResponse(created.outcome, created.value);
  }

  @Get('academic-calendars')
  @RequirePermission('sis.record.manage', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'List academic calendars (keyset pages)',
    status: 200,
    response: AcademicCalendarPageSchema,
    errors: [403, 404, 503],
  })
  async listCalendars(
    @Query() query: ListStructureQueryDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<AcademicCalendarPage> {
    const rows = await listCalendars(this.api.reader, structureCaller(principal, authorization), {
      limit: query.limit,
      ...afterIdOf(query.cursor),
    });
    return pageOf(rows, query.limit);
  }

  @Post('academic-calendars/:calendarId/sessions')
  @Idempotent()
  @BodyLimit(SMALL_BODY)
  @RequirePermission('sis.record.manage', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Create a typed academic session in a calendar, optionally inside a parent session',
    status: 201,
    response: AcademicSessionSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async createSession(
    @Param() params: AcademicCalendarParamsDto,
    @Body() body: CreateAcademicSessionDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<AcademicSession>> {
    const request = structureWriteRequest(principal, authorization, idempotency);
    const created = await createSession(this.api.writer, request, params.calendarId, body);
    return idempotentResponse(created.outcome, created.value);
  }

  @Get('academic-calendars/:calendarId/sessions')
  @RequirePermission('sis.record.manage', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'List the sessions of a calendar with their key dates (keyset pages)',
    status: 200,
    response: AcademicSessionPageSchema,
    errors: [403, 404, 503],
  })
  async listSessions(
    @Param() params: AcademicCalendarParamsDto,
    @Query() query: ListStructureQueryDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<AcademicSessionPage> {
    const rows = await listSessions(
      this.api.reader,
      structureCaller(principal, authorization),
      params.calendarId,
      { limit: query.limit, ...afterIdOf(query.cursor) },
    );
    return pageOf(rows, query.limit);
  }

  @Get('academic-sessions/:sessionId')
  @RequirePermission('sis.record.manage', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Read one academic session with its key dates',
    status: 200,
    response: AcademicSessionSchema,
    errors: [403, 404, 503],
  })
  readSession(
    @Param() params: AcademicSessionParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<AcademicSession> {
    return readSession(
      this.api.reader,
      structureCaller(principal, authorization),
      params.sessionId,
    );
  }

  @Put('academic-sessions/:sessionId/dates/:kind')
  @Idempotent()
  @BodyLimit(SMALL_BODY)
  @RequirePermission('sis.record.manage', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Set one key date of a session; the dates must stay in order (CMS-SIS-03)',
    status: 200,
    response: AcademicSessionSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async setSessionDate(
    @Param() params: SessionDateParamsDto,
    @Body() body: SetSessionDateDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<AcademicSession>> {
    const request = structureWriteRequest(principal, authorization, idempotency);
    const changed = await setSessionDate(
      this.api.writer,
      request,
      params.sessionId,
      params.kind,
      body,
    );
    return idempotentResponse(changed.outcome, changed.value);
  }

  @Post('intakes')
  @Idempotent()
  @BodyLimit(SMALL_BODY)
  @RequirePermission('sis.record.manage', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Create an intake of an approved program version in a session',
    status: 201,
    response: IntakeSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async createIntake(
    @Body() body: CreateIntakeDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<Intake>> {
    const request = structureWriteRequest(principal, authorization, idempotency);
    const created = await createIntake(this.api.writer, request, body);
    return idempotentResponse(created.outcome, created.value);
  }

  @Get('intakes')
  @RequirePermission('sis.record.manage', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'List intakes, optionally of one session or program version (keyset pages)',
    status: 200,
    response: IntakePageSchema,
    errors: [403, 404, 503],
  })
  async listIntakes(
    @Query() query: ListIntakesQueryDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<IntakePage> {
    const rows = await listIntakes(this.api.reader, structureCaller(principal, authorization), {
      limit: query.limit,
      ...afterIdOf(query.cursor),
      ...(query.sessionId === undefined ? {} : { sessionId: query.sessionId }),
      ...(query.programVersionId === undefined ? {} : { programVersionId: query.programVersionId }),
    });
    return pageOf(rows, query.limit);
  }

  @Patch('intakes/:intakeId')
  @Idempotent()
  @BodyLimit(SMALL_BODY)
  @RequirePermission('sis.record.manage', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: "Change an intake's application deadline or capacity at the row version read",
    status: 200,
    response: IntakeSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async updateIntake(
    @Param() params: IntakeParamsDto,
    @Body() body: UpdateIntakeDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<Intake>> {
    const request = structureWriteRequest(principal, authorization, idempotency);
    const changed = await updateIntake(this.api.writer, request, params.intakeId, body);
    return idempotentResponse(changed.outcome, changed.value);
  }

  @Post('academic-sessions/:sessionId/course-offerings')
  @Idempotent()
  @BodyLimit(SMALL_BODY)
  @RequirePermission('sis.record.manage', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Offer an approved course version in a session',
    status: 201,
    response: CourseOfferingSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async createOffering(
    @Param() params: AcademicSessionParamsDto,
    @Body() body: CreateCourseOfferingDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<CourseOffering>> {
    const request = structureWriteRequest(principal, authorization, idempotency);
    const created = await createOffering(this.api.writer, request, params.sessionId, body);
    return idempotentResponse(created.outcome, created.value);
  }

  @Get('academic-sessions/:sessionId/course-offerings')
  @RequirePermission('sis.record.manage', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'List the course offerings of a session (keyset pages)',
    status: 200,
    response: CourseOfferingPageSchema,
    errors: [403, 404, 503],
  })
  async listOfferings(
    @Param() params: AcademicSessionParamsDto,
    @Query() query: ListStructureQueryDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<CourseOfferingPage> {
    const rows = await listOfferings(
      this.api.reader,
      structureCaller(principal, authorization),
      params.sessionId,
      { limit: query.limit, ...afterIdOf(query.cursor) },
    );
    return pageOf(rows, query.limit);
  }

  @Patch('course-offerings/:offeringId')
  @Idempotent()
  @BodyLimit(SMALL_BODY)
  @RequirePermission('sis.record.manage', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: "Change a course offering's capacity at the row version read",
    status: 200,
    response: CourseOfferingSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async updateOffering(
    @Param() params: CourseOfferingParamsDto,
    @Body() body: UpdateCapacityDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<CourseOffering>> {
    const request = structureWriteRequest(principal, authorization, idempotency);
    const changed = await updateOfferingCapacity(this.api.writer, request, params.offeringId, body);
    return idempotentResponse(changed.outcome, changed.value);
  }

  @Post('course-offerings/:offeringId/sections')
  @Idempotent()
  @BodyLimit(SMALL_BODY)
  @RequirePermission('sis.record.manage', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Add a section to a course offering',
    status: 201,
    response: SectionSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async createSection(
    @Param() params: CourseOfferingParamsDto,
    @Body() body: CreateSectionDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<Section>> {
    const request = structureWriteRequest(principal, authorization, idempotency);
    const created = await createSection(this.api.writer, request, params.offeringId, body);
    return idempotentResponse(created.outcome, created.value);
  }

  @Get('course-offerings/:offeringId/sections')
  @RequirePermission('sis.record.manage', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'List the sections of a course offering (keyset pages)',
    status: 200,
    response: SectionPageSchema,
    errors: [403, 404, 503],
  })
  async listSections(
    @Param() params: CourseOfferingParamsDto,
    @Query() query: ListStructureQueryDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<SectionPage> {
    const rows = await listSections(
      this.api.reader,
      structureCaller(principal, authorization),
      params.offeringId,
      { limit: query.limit, ...afterIdOf(query.cursor) },
    );
    return pageOf(rows, query.limit);
  }

  @Patch('sections/:sectionId')
  @Idempotent()
  @BodyLimit(SMALL_BODY)
  @RequirePermission('sis.record.manage', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: "Change a section's capacity at the row version read",
    status: 200,
    response: SectionSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async updateSection(
    @Param() params: SectionParamsDto,
    @Body() body: UpdateCapacityDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<Section>> {
    const request = structureWriteRequest(principal, authorization, idempotency);
    const changed = await updateSectionCapacity(this.api.writer, request, params.sectionId, body);
    return idempotentResponse(changed.outcome, changed.value);
  }
}
