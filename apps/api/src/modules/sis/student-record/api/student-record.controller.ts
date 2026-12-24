import {
  Body,
  Controller,
  Get,
  Header,
  Inject,
  NotFoundException,
  Param,
  Post,
} from '@nestjs/common';
import {
  AccessibilityCaseParamsSchema,
  AcademicHistorySchema,
  AccommodationListSchema,
  RecordAccommodationRequestSchema,
  RecordedAccommodationSchema,
  StudentParamsSchema,
  type AcademicHistory,
  type AccommodationList,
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
  SelfPermission,
  idempotentResponse,
  type DatabaseClients,
  type IdempotencyRequest,
  type IdempotentResponse,
  type PersonalDataKeyStore,
  type Principal,
  type RequestAuthorization,
} from '../../../../platform/index.js';
import {
  GuardResultMissingError,
  structureCaller,
  structureWriteRequest,
} from '../../academic-structure/application/structure-access.js';
import {
  readAcademicHistory,
  readAccommodations,
  recordAccommodation,
  selfReader,
  staffReader,
} from '../application/student-record.js';

// The student record routes (Milestone 1 task 67; CMS-SIS-01, NFR-06;
// FMS-09: HQ owns the record; Decisions 46). The student reads their own
// academic history and accommodations (self rule `sis.record.read_own`, the
// student role's catalog code). The HQ registrar reads a student's history
// (`sis.record.manage`) and accommodations (`sis.accommodation.read`, the
// only holder) on the fixed HQ object. The HQ support specialist who holds an
// agreed accessibility case records its accommodation
// (`services.sensitive_case.handle`, step-up). The definers check each code
// again in the database and audit staff reads (every accommodation read,
// D15). Franchise staff have no route in the pilot (no catalog code reads a
// student record yet); nothing is cached.

/** Path of one student. */
export class RecordStudentParamsDto extends createZodDto(StudentParamsSchema) {}
/** Path of one accessibility case. */
export class AccessibilityCaseParamsDto extends createZodDto(AccessibilityCaseParamsSchema) {}
/** Body of a recorded accommodation. */
export class RecordAccommodationDto extends createZodDto(RecordAccommodationRequestSchema) {}

/** A code, a short text and an instant (API-4). */
const SMALL_BODY = 4 * 1024;

function personOf(principal: Principal | undefined): string {
  if (principal?.kind !== 'person') throw new GuardResultMissingError('no person principal');
  return principal.personId;
}

/** The student record: academic history and accommodations. */
@Controller()
export class StudentRecordController {
  constructor(
    @Inject(API_DATABASE) private readonly api: DatabaseClients,
    @Inject(PERSONAL_DATA_KEY_STORE) private readonly keyStore: PersonalDataKeyStore,
  ) {}

  @Get('students/me/academic-history')
  @SelfPermission('sis.record.read_own')
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: "The signed-in student's own academic history (read-only)",
    status: 200,
    response: AcademicHistorySchema,
    errors: [403, 404, 503],
  })
  async ownHistory(@CurrentPrincipal() principal: Principal | undefined): Promise<AcademicHistory> {
    const personId = personOf(principal);
    const history = await readAcademicHistory(
      this.api.reader,
      this.keyStore,
      selfReader(personId),
      personId,
    );
    if (history === undefined) throw new NotFoundException();
    return history;
  }

  @Get('students/:studentId/academic-history')
  @RequirePermission('sis.record.manage', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: "A student's academic history (HQ registrar; the read is audited)",
    status: 200,
    response: AcademicHistorySchema,
    errors: [403, 404, 503],
  })
  async history(
    @Param() params: RecordStudentParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<AcademicHistory> {
    // The writer: a registrar's read writes its audit event.
    const history = await readAcademicHistory(
      this.api.writer,
      this.keyStore,
      staffReader(structureCaller(principal, authorization)),
      params.studentId,
    );
    if (history === undefined) throw new NotFoundException();
    return history;
  }

  @Get('students/me/accommodations')
  @SelfPermission('sis.record.read_own')
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: "The signed-in student's own accommodations (every read is audited)",
    status: 200,
    response: AccommodationListSchema,
    errors: [403, 404, 503],
  })
  async ownAccommodations(
    @CurrentPrincipal() principal: Principal | undefined,
  ): Promise<AccommodationList> {
    const personId = personOf(principal);
    return {
      accommodations: await readAccommodations(
        this.api.writer,
        this.keyStore,
        selfReader(personId),
        personId,
      ),
    };
  }

  @Get('students/:studentId/accommodations')
  @RequirePermission('sis.accommodation.read', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: "A student's accommodations (HQ registrar only; every read is audited)",
    status: 200,
    response: AccommodationListSchema,
    errors: [403, 404, 503],
  })
  async accommodations(
    @Param() params: RecordStudentParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<AccommodationList> {
    return {
      accommodations: await readAccommodations(
        this.api.writer,
        this.keyStore,
        staffReader(structureCaller(principal, authorization)),
        params.studentId,
      ),
    };
  }

  @Post('accessibility-cases/:ticketId/accommodations')
  @Idempotent()
  @BodyLimit(SMALL_BODY)
  @RequireStepUp()
  @RequirePermission('services.sensitive_case.handle', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Record an accommodation from an agreed accessibility case you hold (HQ specialist)',
    status: 201,
    response: RecordedAccommodationSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async record(
    @Param() params: AccessibilityCaseParamsDto,
    @Body() body: RecordAccommodationDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<RecordedAccommodation>> {
    const request = structureWriteRequest(principal, authorization, idempotency);
    const recorded = await recordAccommodation(
      this.api.writer,
      this.keyStore,
      request,
      params.ticketId,
      body,
    );
    return idempotentResponse(recorded.outcome, { id: recorded.id });
  }
}
