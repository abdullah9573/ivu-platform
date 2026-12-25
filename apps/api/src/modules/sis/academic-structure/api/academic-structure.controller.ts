import { Body, Controller, Get, Header, Inject, Param, Post, Put, Query } from '@nestjs/common';
import {
  AcademicCalendarPageSchema,
  AcademicCalendarSchema,
  AcademicSessionPageSchema,
  AcademicSessionSchema,
  type AcademicCalendar,
  type AcademicCalendarPage,
  type AcademicSession,
  type AcademicSessionPage,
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
  createSession,
  listCalendars,
  listSessions,
  readSession,
  setSessionDate,
} from '../application/academic-structure.js';
import { structureCaller, structureWriteRequest } from '../application/structure-access.js';
import {
  CreateAcademicCalendarDto,
  CreateAcademicSessionDto,
  SetSessionDateDto,
  AcademicCalendarParamsDto,
  AcademicSessionParamsDto,
  SessionDateParamsDto,
  ListStructureQueryDto,
  SMALL_BODY,
  afterIdOf,
} from './academic-structure.dtos.js';

// The registrar's academic structure routes (Milestone 1 task 22; data
// model 2.7; CMS-SIS-03; FMS-09, OPS-06: HQ owns the academic structure).
// Every route checks `sis.record.manage` on the fixed HQ object, never on
// an id from the request; the database guard admits only HQ staff as a
// second wall. Course offerings and sections are not object-scope checks
// here: no route checks the `course_offering` or `section` object types
// yet, so their object-to-tenant tuples are never synced (milestone rule
// "Object scopes need their tuples first"; decision log 2026-12-22). State
// changes need an Idempotency-Key; structure data is not cached.

/** The registrar's academic structure: calendars and sessions. */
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
}
