import {
  AcademicCalendarParamsSchema,
  AcademicSessionParamsSchema,
  CourseOfferingParamsSchema,
  CreateAcademicCalendarRequestSchema,
  CreateAcademicSessionRequestSchema,
  CreateCourseOfferingRequestSchema,
  CreateIntakeRequestSchema,
  CreateSectionRequestSchema,
  IntakeParamsSchema,
  ListIntakesQuerySchema,
  ListStructureQuerySchema,
  SectionParamsSchema,
  SessionDateParamsSchema,
  SetSessionDateRequestSchema,
  UpdateCapacityRequestSchema,
  UpdateIntakeRequestSchema,
} from '@ivu/contracts';
import { createZodDto } from 'nestjs-zod';
import { decodeIdCursor } from '../../../../platform/index.js';

// The request shapes of the academic structure routes (Milestone 1 task 22),
// shared by its two controllers (split for size rule SIZE-1).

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
export const SMALL_BODY = 2 * 1024;

/** The keyset position a list cursor names, if any. */
export function afterIdOf(cursor: string | undefined): { afterId?: string } {
  return cursor === undefined ? {} : { afterId: decodeIdCursor(cursor) };
}
