import { Controller, Get, Header, Inject, NotFoundException } from '@nestjs/common';
import { OwnStudentRecordSchema, type OwnStudentRecord } from '@ivu/contracts';
import {
  API_DATABASE,
  ApiRoute,
  CurrentPrincipal,
  SelfPermission,
  type DatabaseClients,
  type Principal,
} from '../../../../platform/index.js';
import { readOwnStudentRecord } from '../application/student-records.js';

// The signed-in student's own record (Milestone 1 task 28; CMS-SIS-01:
// profile, program and cohort with scoped access, "verify student cannot
// view another record"). A person route with the self rule
// `sis.record.read_own` (the student role's catalog code):
// any signed-in, active person passes it, and the path names no student, so
// the only record it can answer is the caller's own (self scope in the
// database too). A person without a record gets 404. The emergency contact
// is the person's own profile: GET and PUT /v1/me/emergency-contact.

/** Thrown when the guards left no person principal (a wiring bug, 500). */
class GuardResultMissingError extends Error {
  override readonly name = 'GuardResultMissingError';
}

/** The signed-in student's own record. */
@Controller('students/me')
export class StudentsController {
  constructor(@Inject(API_DATABASE) private readonly api: DatabaseClients) {}

  @Get()
  @SelfPermission('sis.record.read_own')
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: "The signed-in student's own record: number, programs kept for life and cohorts",
    status: 200,
    response: OwnStudentRecordSchema,
    errors: [403, 404],
  })
  async own(@CurrentPrincipal() principal: Principal | undefined): Promise<OwnStudentRecord> {
    if (principal?.kind !== 'person') throw new GuardResultMissingError('no person principal');
    const record = await readOwnStudentRecord(this.api.reader, principal.personId);
    if (record === undefined) throw new NotFoundException();
    return record;
  }
}
