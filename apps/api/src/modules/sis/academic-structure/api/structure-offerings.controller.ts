import { Body, Controller, Get, Header, Inject, Param, Patch, Post, Query } from '@nestjs/common';
import {
  CourseOfferingPageSchema,
  CourseOfferingSchema,
  IntakePageSchema,
  IntakeSchema,
  SectionPageSchema,
  SectionSchema,
  type CourseOffering,
  type CourseOfferingPage,
  type Intake,
  type IntakePage,
  type Section,
  type SectionPage,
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
  createIntake,
  createOffering,
  createSection,
  listIntakes,
  listOfferings,
  listSections,
  updateIntake,
  updateOfferingCapacity,
  updateSectionCapacity,
} from '../application/academic-structure.js';
import { structureCaller, structureWriteRequest } from '../application/structure-access.js';
import {
  CreateIntakeDto,
  UpdateIntakeDto,
  CreateCourseOfferingDto,
  CreateSectionDto,
  UpdateCapacityDto,
  AcademicSessionParamsDto,
  IntakeParamsDto,
  CourseOfferingParamsDto,
  SectionParamsDto,
  ListStructureQueryDto,
  ListIntakesQueryDto,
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
//
// Split from academic-structure.controller.ts (size rule SIZE-1): this
// controller holds the intake, course offering and section routes.

/** The registrar's academic structure: intakes, course offerings and sections. */
@Controller()
export class StructureOfferingsController {
  /** Same operation ids as before the split (openapi.json unchanged). */
  static readonly operationGroup = 'AcademicStructure';

  constructor(@Inject(API_DATABASE) private readonly api: DatabaseClients) {}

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
