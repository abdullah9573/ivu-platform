import { Body, Controller, Header, HttpCode, Inject, Param, Post } from '@nestjs/common';
import {
  CaseAccommodationParamsSchema,
  EndAccommodationRequestSchema,
  RecordedAccommodationSchema,
  ReplaceAccommodationRequestSchema,
  StudentAccommodationParamsSchema,
  type RecordedAccommodation,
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
  idempotentResponse,
  type DatabaseClients,
  type IdempotencyRequest,
  type IdempotentResponse,
  type PersonalDataKeyStore,
  type Principal,
  type RequestAuthorization,
} from '../../../../platform/index.js';
import { structureWriteRequest } from '../../academic-structure/application/structure-access.js';
import {
  endAccommodation,
  replaceAccommodation,
  type AccommodationTarget,
} from '../application/accommodation-changes.js';

// Ending and correcting an accommodation (Milestone 1 task 67c; SRS
// CMS-SIS-01, NFR-06; owner decision 2026-12-24). Two ways in, each with its
// own route rule and checked again in the database: the HQ support
// specialist by the accessibility case they hold
// (`services.sensitive_case.handle`), the HQ registrar by the student
// (`sis.record.manage`; the definer also needs a standard grant of
// `sis.accommodation.read`). Every change needs a fresh step-up and an
// Idempotency-Key.

/** Path of an accommodation reached by its case. */
export class CaseAccommodationParamsDto extends createZodDto(CaseAccommodationParamsSchema) {}
/** Path of an accommodation reached by its student. */
export class StudentAccommodationParamsDto extends createZodDto(StudentAccommodationParamsSchema) {}
/** Body of an ending. */
export class EndAccommodationDto extends createZodDto(EndAccommodationRequestSchema) {}
/** Body of a correction. */
export class ReplaceAccommodationDto extends createZodDto(ReplaceAccommodationRequestSchema) {}

/** A code, a short text and an instant (API-4). */
const SMALL_BODY = 4 * 1024;

interface Who {
  readonly principal: Principal | undefined;
  readonly authorization: RequestAuthorization | undefined;
  readonly idempotency: IdempotencyRequest | undefined;
}

/** Ending and correcting accommodations. */
@Controller()
export class AccommodationChangesController {
  constructor(
    @Inject(API_DATABASE) private readonly api: DatabaseClients,
    @Inject(PERSONAL_DATA_KEY_STORE) private readonly keyStore: PersonalDataKeyStore,
  ) {}

  private async end(
    who: Who,
    target: AccommodationTarget,
    body: EndAccommodationDto,
  ): Promise<IdempotentResponse<RecordedAccommodation>> {
    const request = structureWriteRequest(who.principal, who.authorization, who.idempotency);
    const outcome = await endAccommodation(this.api.writer, request, target, body);
    return idempotentResponse(outcome, { id: target.accommodationId });
  }

  private async replace(
    who: Who,
    target: AccommodationTarget,
    body: ReplaceAccommodationDto,
  ): Promise<IdempotentResponse<RecordedAccommodation>> {
    const request = structureWriteRequest(who.principal, who.authorization, who.idempotency);
    const replaced = await replaceAccommodation(
      this.api.writer,
      this.keyStore,
      request,
      target,
      body,
    );
    return idempotentResponse(replaced.outcome, { id: replaced.id });
  }

  @Post('accessibility-cases/:ticketId/accommodations/:accommodationId/end')
  @HttpCode(200)
  @Idempotent()
  @BodyLimit(SMALL_BODY)
  @RequireStepUp()
  @RequirePermission('services.sensitive_case.handle', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'End an accommodation of an accessibility case you hold (HQ specialist)',
    status: 200,
    response: RecordedAccommodationSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async endByCase(
    @Param() params: CaseAccommodationParamsDto,
    @Body() body: EndAccommodationDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<RecordedAccommodation>> {
    const target = { accommodationId: params.accommodationId, ticketId: params.ticketId };
    return this.end({ principal, authorization, idempotency }, target, body);
  }

  @Post('accessibility-cases/:ticketId/accommodations/:accommodationId/replace')
  @Idempotent()
  @BodyLimit(SMALL_BODY)
  @RequireStepUp()
  @RequirePermission('services.sensitive_case.handle', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Correct an accommodation of an accessibility case you hold (HQ specialist)',
    status: 201,
    response: RecordedAccommodationSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async replaceByCase(
    @Param() params: CaseAccommodationParamsDto,
    @Body() body: ReplaceAccommodationDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<RecordedAccommodation>> {
    const target = { accommodationId: params.accommodationId, ticketId: params.ticketId };
    return this.replace({ principal, authorization, idempotency }, target, body);
  }

  @Post('students/:studentId/accommodations/:accommodationId/end')
  @HttpCode(200)
  @Idempotent()
  @BodyLimit(SMALL_BODY)
  @RequireStepUp()
  @RequirePermission('sis.record.manage', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: "End a student's accommodation (HQ registrar)",
    status: 200,
    response: RecordedAccommodationSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async endByStudent(
    @Param() params: StudentAccommodationParamsDto,
    @Body() body: EndAccommodationDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<RecordedAccommodation>> {
    const target = { accommodationId: params.accommodationId, studentId: params.studentId };
    return this.end({ principal, authorization, idempotency }, target, body);
  }

  @Post('students/:studentId/accommodations/:accommodationId/replace')
  @Idempotent()
  @BodyLimit(SMALL_BODY)
  @RequireStepUp()
  @RequirePermission('sis.record.manage', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: "Correct a student's accommodation (HQ registrar)",
    status: 201,
    response: RecordedAccommodationSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async replaceByStudent(
    @Param() params: StudentAccommodationParamsDto,
    @Body() body: ReplaceAccommodationDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<RecordedAccommodation>> {
    const target = { accommodationId: params.accommodationId, studentId: params.studentId };
    return this.replace({ principal, authorization, idempotency }, target, body);
  }
}
