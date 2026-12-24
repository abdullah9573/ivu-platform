import { Body, Controller, Header, Inject, Param, Post } from '@nestjs/common';
import {
  AddCourseEnrollmentRequestSchema,
  JoinWaitlistRequestSchema,
  OwnCourseEnrollmentParamsSchema,
  OwnWaitlistEntryParamsSchema,
  StudentRegistrationSchema,
  type StudentRegistration,
} from '@ivu/contracts';
import { createZodDto } from 'nestjs-zod';
import {
  API_DATABASE,
  ApiRoute,
  BodyLimit,
  CurrentIdempotencyRequest,
  CurrentPrincipal,
  Idempotent,
  SelfPermission,
  idempotentResponse,
  type DatabaseClients,
  type IdempotencyRequest,
  type IdempotentResponse,
  type Principal,
} from '../../../../platform/index.js';
import { GuardResultMissingError } from '../../academic-structure/application/structure-access.js';
import {
  addOwnCourseEnrollment,
  endOwnCourseEnrollment,
  joinOwnWaitlist,
  leaveOwnWaitlist,
  type OwnCourseWrite,
} from '../application/own-course-registration.js';

// A student's own course changes (Milestone 1 task 29b; CMS-SIS-03; owner
// decision 2026-12-24): add, drop, withdraw and waitlist places. A self
// rule (`sis.enrolment.change_own`, the student role's catalog code): the
// route needs no grant, and the definers accept only the caller's own
// program enrollment, course enrollment or place (another student's
// answers 404), check the catalog again and never use an override. Every
// step needs an Idempotency-Key and answers the student's own registration
// after it. The registrar's routes are in course-registration.controller.ts.

/** Path of one of the student's own course enrollments. */
export class OwnCourseEnrollmentParamsDto extends createZodDto(OwnCourseEnrollmentParamsSchema) {}
/** Path of one of the student's own waitlist places. */
export class OwnWaitlistEntryParamsDto extends createZodDto(OwnWaitlistEntryParamsSchema) {}
/** Body of the student's own add (the registrar's add body). */
export class AddOwnCourseEnrollmentDto extends createZodDto(AddCourseEnrollmentRequestSchema) {}
/** Body of the student's own waitlist place (the registrar's body). */
export class JoinOwnWaitlistDto extends createZodDto(JoinWaitlistRequestSchema) {}

/** A few ids (API-4); ending a course or a place takes no body. */
const SMALL_BODY = 2 * 1024;
// 429 (the daily cap, `sis.self_change_limit`) is on every route already.
const WRITE_ERRORS = [403, 404, 409, 422] as const;

function ownWriteOf(
  principal: Principal | undefined,
  idempotency: IdempotencyRequest | undefined,
): OwnCourseWrite {
  if (principal?.kind !== 'person') throw new GuardResultMissingError('no person principal');
  if (idempotency === undefined) throw new GuardResultMissingError('no idempotency request');
  return { personId: principal.personId, idempotency };
}

/** The signed-in student's own course changes. */
@Controller('students/me')
export class OwnCourseRegistrationController {
  constructor(@Inject(API_DATABASE) private readonly api: DatabaseClients) {}

  @Post('course-enrollments')
  @Idempotent()
  @BodyLimit(SMALL_BODY)
  @SelfPermission('sis.enrolment.change_own')
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary:
      'Add or repeat one of your own courses within the add window, requisites, attempts and seats (never with an override)',
    status: 201,
    response: StudentRegistrationSchema,
    errors: WRITE_ERRORS,
  })
  async add(
    @Body() body: AddOwnCourseEnrollmentDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<StudentRegistration>> {
    const change = await addOwnCourseEnrollment(
      this.api.writer,
      ownWriteOf(principal, idempotency),
      body,
    );
    return idempotentResponse(change.outcome, change.value);
  }

  @Post('course-enrollments/:courseEnrollmentId/drop')
  @Idempotent()
  @BodyLimit(SMALL_BODY)
  @SelfPermission('sis.enrolment.change_own')
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Drop one of your own courses before the drop deadline (no attempt is counted)',
    status: 200,
    response: StudentRegistrationSchema,
    errors: WRITE_ERRORS,
  })
  async drop(
    @Param() params: OwnCourseEnrollmentParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<StudentRegistration>> {
    return this.end(params, principal, idempotency, 'drop');
  }

  @Post('course-enrollments/:courseEnrollmentId/withdrawal')
  @Idempotent()
  @BodyLimit(SMALL_BODY)
  @SelfPermission('sis.enrolment.change_own')
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary:
      'Withdraw from one of your own courses between the drop deadline and the last withdrawal date',
    status: 200,
    response: StudentRegistrationSchema,
    errors: WRITE_ERRORS,
  })
  async withdraw(
    @Param() params: OwnCourseEnrollmentParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<StudentRegistration>> {
    return this.end(params, principal, idempotency, 'withdraw');
  }

  @Post('waitlist-entries')
  @Idempotent()
  @BodyLimit(SMALL_BODY)
  @SelfPermission('sis.enrolment.change_own')
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Join the waitlist of a full offering within the add window',
    status: 201,
    response: StudentRegistrationSchema,
    errors: WRITE_ERRORS,
  })
  async joinWaitlist(
    @Body() body: JoinOwnWaitlistDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<StudentRegistration>> {
    const change = await joinOwnWaitlist(this.api.writer, ownWriteOf(principal, idempotency), body);
    return idempotentResponse(change.outcome, change.value);
  }

  @Post('waitlist-entries/:waitlistEntryId/withdrawal')
  @Idempotent()
  @BodyLimit(SMALL_BODY)
  @SelfPermission('sis.enrolment.change_own')
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Leave one of your own waitlist places; a held seat goes to the next in line',
    status: 200,
    response: StudentRegistrationSchema,
    errors: WRITE_ERRORS,
  })
  async leaveWaitlist(
    @Param() params: OwnWaitlistEntryParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<StudentRegistration>> {
    const change = await leaveOwnWaitlist(
      this.api.writer,
      ownWriteOf(principal, idempotency),
      params.waitlistEntryId,
    );
    return idempotentResponse(change.outcome, change.value);
  }

  private async end(
    params: OwnCourseEnrollmentParamsDto,
    principal: Principal | undefined,
    idempotency: IdempotencyRequest | undefined,
    action: 'drop' | 'withdraw',
  ): Promise<IdempotentResponse<StudentRegistration>> {
    const change = await endOwnCourseEnrollment(
      this.api.writer,
      ownWriteOf(principal, idempotency),
      params.courseEnrollmentId,
      action,
    );
    return idempotentResponse(change.outcome, change.value);
  }
}
