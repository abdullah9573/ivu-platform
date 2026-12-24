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
  AddCourseEnrollmentRequestSchema,
  ApproveEnrollmentOverrideRequestSchema,
  CourseChangeRequestSchema,
  CourseEnrollmentParamsSchema,
  DeferCourseEnrollmentRequestSchema,
  HoldParamsSchema,
  JoinWaitlistRequestSchema,
  PlaceHoldRequestSchema,
  ReleaseHoldRequestSchema,
  StudentParamsSchema,
  StudentRegistrationSchema,
  WaitlistEntryParamsSchema,
  type StudentRegistration,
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
  SelfPermission,
  idempotentResponse,
  type DatabaseClients,
  type IdempotencyRequest,
  type IdempotentResponse,
  type Principal,
  type RequestAuthorization,
} from '../../../../platform/index.js';
import {
  GuardResultMissingError,
  structureCaller,
  structureWriteRequest,
} from '../../academic-structure/application/structure-access.js';
import {
  addCourseEnrollment,
  approveEnrollmentOverride,
  deferCourseEnrollment,
  endCourseEnrollment,
  joinWaitlist,
  placeHold,
  readOwnRegistration,
  readStudentRegistration,
  releaseHold,
  withdrawWaitlistEntry,
  type RegistrationChange,
} from '../application/course-registration.js';

// Course registration routes (Milestone 1 task 29; CMS-SIS-03, FINF-07;
// FMS-09, OPS-06: HQ owns the academic record). The registrar's routes
// check `sis.record.manage` on the fixed HQ object, never on an id from the
// request; the definers check the same code again in the database. The
// path names the student, and a course enrollment, waitlist entry or hold
// of another student answers 404. Overrides and holds are privileged
// decisions and need a fresh step-up. Every state change needs an
// Idempotency-Key and answers the student's registration after it. The
// student reads their own registration (self rule `sis.record.read_own`,
// the student role's catalog code), never hidden by a hold (FINF-07).

/** Path of one student. */
export class StudentParamsDto extends createZodDto(StudentParamsSchema) {}
/** Path of one course enrollment. */
export class CourseEnrollmentParamsDto extends createZodDto(CourseEnrollmentParamsSchema) {}
/** Path of one waitlist entry. */
export class WaitlistEntryParamsDto extends createZodDto(WaitlistEntryParamsSchema) {}
/** Path of one hold. */
export class HoldParamsDto extends createZodDto(HoldParamsSchema) {}
/** Body of the add. */
export class AddCourseEnrollmentDto extends createZodDto(AddCourseEnrollmentRequestSchema) {}
/** Body of a drop or withdrawal. */
export class CourseChangeDto extends createZodDto(CourseChangeRequestSchema) {}
/** Body of a deferral. */
export class DeferCourseEnrollmentDto extends createZodDto(DeferCourseEnrollmentRequestSchema) {}
/** Body of an override approval. */
export class ApproveEnrollmentOverrideDto extends createZodDto(
  ApproveEnrollmentOverrideRequestSchema,
) {}
/** Body of a waitlist place. */
export class JoinWaitlistDto extends createZodDto(JoinWaitlistRequestSchema) {}
/** Body of a hold. */
export class PlaceHoldDto extends createZodDto(PlaceHoldRequestSchema) {}
/** Body of a hold release. */
export class ReleaseHoldDto extends createZodDto(ReleaseHoldRequestSchema) {}

/** A few ids and codes (API-4). */
const SMALL_BODY = 2 * 1024;
const WRITE_ERRORS = [403, 404, 409, 422, 503] as const;

function answer(change: RegistrationChange): IdempotentResponse<StudentRegistration> {
  return idempotentResponse(change.outcome, change.value);
}

/** The registrar's course registration of a student, and the student's own read. */
@Controller('students')
export class CourseRegistrationController {
  constructor(@Inject(API_DATABASE) private readonly api: DatabaseClients) {}

  @Get('me/registration')
  @SelfPermission('sis.record.read_own')
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: "The signed-in student's own course registration, waitlist places, credit and holds",
    status: 200,
    response: StudentRegistrationSchema,
    errors: [403, 404],
  })
  async own(@CurrentPrincipal() principal: Principal | undefined): Promise<StudentRegistration> {
    if (principal?.kind !== 'person') throw new GuardResultMissingError('no person principal');
    const registration = await readOwnRegistration(this.api.reader, principal.personId);
    if (registration === undefined) throw new NotFoundException();
    return registration;
  }

  @Get(':studentId/registration')
  @RequirePermission('sis.record.manage', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: "A student's course registration (HQ registrar)",
    status: 200,
    response: StudentRegistrationSchema,
    errors: [403, 404, 503],
  })
  async registration(
    @Param() params: StudentParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<StudentRegistration> {
    const registration = await readStudentRegistration(
      this.api.reader,
      { caller: structureCaller(principal, authorization) },
      params.studentId,
    );
    if (registration === undefined) throw new NotFoundException();
    return registration;
  }

  @Post(':studentId/course-enrollments')
  @Idempotent()
  @BodyLimit(SMALL_BODY)
  @RequirePermission('sis.record.manage', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Add or repeat a course within the add window, requisites, attempts and seats',
    status: 201,
    response: StudentRegistrationSchema,
    errors: WRITE_ERRORS,
  })
  async add(
    @Param() params: StudentParamsDto,
    @Body() body: AddCourseEnrollmentDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<StudentRegistration>> {
    const request = structureWriteRequest(principal, authorization, idempotency);
    return answer(await addCourseEnrollment(this.api.writer, request, params.studentId, body));
  }

  @Post(':studentId/course-enrollments/:courseEnrollmentId/drop')
  @Idempotent()
  @BodyLimit(SMALL_BODY)
  @RequirePermission('sis.record.manage', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Drop a course before the drop deadline (no attempt is counted)',
    status: 200,
    response: StudentRegistrationSchema,
    errors: WRITE_ERRORS,
  })
  async drop(
    @Param() params: CourseEnrollmentParamsDto,
    @Body() body: CourseChangeDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<StudentRegistration>> {
    const request = structureWriteRequest(principal, authorization, idempotency);
    return answer(
      await endCourseEnrollment(
        this.api.writer,
        request,
        params.studentId,
        params.courseEnrollmentId,
        'drop',
        body.reasonCode,
      ),
    );
  }

  @Post(':studentId/course-enrollments/:courseEnrollmentId/withdrawal')
  @Idempotent()
  @BodyLimit(SMALL_BODY)
  @RequirePermission('sis.record.manage', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Withdraw from a course between the drop deadline and the last withdrawal date',
    status: 200,
    response: StudentRegistrationSchema,
    errors: WRITE_ERRORS,
  })
  async withdraw(
    @Param() params: CourseEnrollmentParamsDto,
    @Body() body: CourseChangeDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<StudentRegistration>> {
    const request = structureWriteRequest(principal, authorization, idempotency);
    return answer(
      await endCourseEnrollment(
        this.api.writer,
        request,
        params.studentId,
        params.courseEnrollmentId,
        'withdraw',
        body.reasonCode,
      ),
    );
  }

  @Post(':studentId/course-enrollments/:courseEnrollmentId/deferral')
  @Idempotent()
  @BodyLimit(SMALL_BODY)
  @RequirePermission('sis.record.manage', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Defer a course, before the census, into a later offering of the same course',
    status: 201,
    response: StudentRegistrationSchema,
    errors: WRITE_ERRORS,
  })
  async defer(
    @Param() params: CourseEnrollmentParamsDto,
    @Body() body: DeferCourseEnrollmentDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<StudentRegistration>> {
    const request = structureWriteRequest(principal, authorization, idempotency);
    return answer(
      await deferCourseEnrollment(
        this.api.writer,
        request,
        params.studentId,
        params.courseEnrollmentId,
        body,
      ),
    );
  }

  @Post(':studentId/enrollment-overrides')
  @Idempotent()
  @BodyLimit(SMALL_BODY)
  @RequireStepUp()
  @RequirePermission('sis.record.manage', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary:
      'Approve a requisites or late-add override for one offering (kept with approver and reason)',
    status: 201,
    response: StudentRegistrationSchema,
    errors: WRITE_ERRORS,
  })
  async approveOverride(
    @Param() params: StudentParamsDto,
    @Body() body: ApproveEnrollmentOverrideDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<StudentRegistration>> {
    const request = structureWriteRequest(principal, authorization, idempotency);
    return answer(
      await approveEnrollmentOverride(this.api.writer, request, params.studentId, body),
    );
  }

  @Post(':studentId/waitlist-entries')
  @Idempotent()
  @BodyLimit(SMALL_BODY)
  @RequirePermission('sis.record.manage', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Put the student on the waitlist of a full offering',
    status: 201,
    response: StudentRegistrationSchema,
    errors: WRITE_ERRORS,
  })
  async joinWaitlist(
    @Param() params: StudentParamsDto,
    @Body() body: JoinWaitlistDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<StudentRegistration>> {
    const request = structureWriteRequest(principal, authorization, idempotency);
    return answer(await joinWaitlist(this.api.writer, request, params.studentId, body));
  }

  @Post(':studentId/waitlist-entries/:waitlistEntryId/withdrawal')
  @Idempotent()
  @BodyLimit(SMALL_BODY)
  @RequirePermission('sis.record.manage', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Take the student off a waitlist; a held seat goes to the next in line',
    status: 200,
    response: StudentRegistrationSchema,
    errors: WRITE_ERRORS,
  })
  async withdrawWaitlistEntry(
    @Param() params: WaitlistEntryParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<StudentRegistration>> {
    const request = structureWriteRequest(principal, authorization, idempotency);
    return answer(
      await withdrawWaitlistEntry(
        this.api.writer,
        request,
        params.studentId,
        params.waitlistEntryId,
      ),
    );
  }

  @Post(':studentId/holds')
  @Idempotent()
  @BodyLimit(SMALL_BODY)
  @RequireStepUp()
  @RequirePermission('sis.record.manage', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Place a hold by hand; no hold blocks earned records, results or learning',
    status: 201,
    response: StudentRegistrationSchema,
    errors: WRITE_ERRORS,
  })
  async placeHold(
    @Param() params: StudentParamsDto,
    @Body() body: PlaceHoldDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<StudentRegistration>> {
    const request = structureWriteRequest(principal, authorization, idempotency);
    return answer(await placeHold(this.api.writer, request, params.studentId, body));
  }

  @Post(':studentId/holds/:holdId/release')
  @Idempotent()
  @BodyLimit(SMALL_BODY)
  @RequireStepUp()
  @RequirePermission('sis.record.manage', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Release a hold, once, with a reason code',
    status: 200,
    response: StudentRegistrationSchema,
    errors: WRITE_ERRORS,
  })
  async releaseHold(
    @Param() params: HoldParamsDto,
    @Body() body: ReleaseHoldDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<StudentRegistration>> {
    const request = structureWriteRequest(principal, authorization, idempotency);
    return answer(
      await releaseHold(this.api.writer, request, params.studentId, params.holdId, body.reasonCode),
    );
  }
}
