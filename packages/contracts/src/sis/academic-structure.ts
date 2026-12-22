import * as z from 'zod';
import { PageQuerySchema, pageSchema } from '../common/pagination.js';

// The academic structure (Milestone 1 task 22; data model 2.7; CMS-SIS-03,
// CMS-ADM-01; OneRoster academicSession and class): calendars, typed and
// nested sessions, their key dates, intakes, course offerings and sections.
// HQ-owned: only HQ's registrar writes it (`sis.record.manage` on the HQ
// object), and every write needs an `Idempotency-Key`. Request schemas are
// strict: ids, actors, times and row versions come from the server; a
// change names the row version it read, and a stale one answers 409.

const UUID = z.uuid();

/** Text a person types: no control characters. */
function plainText(max: number) {
  return z
    .string()
    .min(1)
    .max(max)
    .regex(/^[^\p{Cc}]+$/u);
}

/** An upper-case code: calendars and sessions. */
export const StructureCodeSchema = z.string().regex(/^[A-Z0-9][A-Z0-9_-]{0,39}$/);
/** A section code within its offering. */
export const SectionCodeSchema = z.string().regex(/^[A-Z0-9][A-Z0-9_-]{0,19}$/);
/** An IANA time zone name, for example `Asia/Karachi`; the database checks it exists. */
export const TimezoneSchema = z.string().regex(/^[A-Za-z][A-Za-z0-9_+/-]{0,63}$/);
/** A civil date, `YYYY-MM-DD` (read in the session's time zone, D7). */
export const CivilDateSchema = z.iso.date();
/** An instant with an offset (D7). */
export const InstantSchema = z.iso.datetime({ offset: true });
/** A program level (curriculum.programs.level). */
export const ProgramLevelSchema = z.enum(['ug', 'pg', 'ce', 'micro']);
/** A seat cap; absent or null for none. */
export const CapacitySchema = z.number().int().min(1).max(100000);
/** The row version a change was based on (optimistic locking, D8). */
export const RowVersionSchema = z.number().int().min(1).max(2147483647);

/** A session's type (sis.session_types, OneRoster academicSession type). */
export const SessionTypeSchema = z.enum([
  'school_year',
  'semester',
  'term',
  'module',
  'grading_period',
]);

/** The key dates of a session (CMS-SIS-03 deadlines). */
export const SessionDateKindSchema = z.enum([
  'registration_open',
  'registration_close',
  'add_deadline',
  'drop_deadline',
  'census',
  'withdraw_with_w',
  'last_withdrawal',
  'grades_due',
  'grade_release',
  'conferral',
]);

/** How an offering is taught. */
export const OfferingDeliveryModeSchema = z.enum(['ai_live', 'async', 'hybrid']);

// ---------------------------------------------------------------------------
// Calendars and sessions
// ---------------------------------------------------------------------------

/** Body of POST /v1/academic-calendars. */
export const CreateAcademicCalendarRequestSchema = z.strictObject({
  code: StructureCodeSchema,
  name: plainText(200),
  /** The program level the calendar serves; omit for every level. */
  level: ProgramLevelSchema.optional(),
});

/** An academic calendar. */
export const AcademicCalendarSchema = z.strictObject({
  id: UUID,
  code: StructureCodeSchema,
  name: z.string(),
  level: ProgramLevelSchema.nullable(),
  createdAt: InstantSchema,
});

/** Body of POST /v1/academic-calendars/{calendarId}/sessions. */
export const CreateAcademicSessionRequestSchema = z
  .strictObject({
    /** The enclosing session of the same calendar (a term in a year). */
    parentId: UUID.optional(),
    sessionType: SessionTypeSchema,
    code: StructureCodeSchema,
    name: plainText(200),
    startsOn: CivilDateSchema,
    endsOn: CivilDateSchema,
    timezone: TimezoneSchema,
  })
  .refine((body) => body.endsOn >= body.startsOn, {
    message: 'a session ends on or after its first day',
    path: ['endsOn'],
  });

/** One key date of a session. */
export const SessionDateSchema = z.strictObject({
  kind: SessionDateKindSchema,
  at: InstantSchema,
  rowVersion: RowVersionSchema,
});

/** An academic session, with its key dates in a fixed order. */
export const AcademicSessionSchema = z.strictObject({
  id: UUID,
  calendarId: UUID,
  parentId: UUID.nullable(),
  sessionType: SessionTypeSchema,
  code: StructureCodeSchema,
  name: z.string(),
  startsOn: CivilDateSchema,
  endsOn: CivilDateSchema,
  timezone: TimezoneSchema,
  dates: z.array(SessionDateSchema).max(10),
  createdAt: InstantSchema,
});

/**
 * Body of PUT /v1/academic-sessions/{sessionId}/dates/{kind}: sets one key
 * date. Changing an existing date names the row version it read.
 */
export const SetSessionDateRequestSchema = z.strictObject({
  at: InstantSchema,
  rowVersion: RowVersionSchema.optional(),
});

// ---------------------------------------------------------------------------
// Intakes
// ---------------------------------------------------------------------------

/** Body of POST /v1/intakes. */
export const CreateIntakeRequestSchema = z.strictObject({
  /** An approved program version (curriculum). */
  programVersionId: UUID,
  sessionId: UUID,
  /** When applications close; before the session ends. */
  applicationDeadline: InstantSchema,
  capacity: CapacitySchema.optional(),
});

/** Body of PATCH /v1/intakes/{intakeId}. */
export const UpdateIntakeRequestSchema = z
  .strictObject({
    rowVersion: RowVersionSchema,
    applicationDeadline: InstantSchema.optional(),
    capacity: CapacitySchema.nullable().optional(),
  })
  .refine((body) => body.applicationDeadline !== undefined || body.capacity !== undefined, {
    message: 'nothing to change',
  });

/** An intake: a program version starting in a session. */
export const IntakeSchema = z.strictObject({
  id: UUID,
  programVersionId: UUID,
  sessionId: UUID,
  applicationDeadline: InstantSchema,
  capacity: CapacitySchema.nullable(),
  rowVersion: RowVersionSchema,
  createdAt: InstantSchema,
});

// ---------------------------------------------------------------------------
// Course offerings and sections
// ---------------------------------------------------------------------------

/** Body of POST /v1/academic-sessions/{sessionId}/course-offerings. */
export const CreateCourseOfferingRequestSchema = z.strictObject({
  /** An approved course version (curriculum). */
  courseVersionId: UUID,
  deliveryMode: OfferingDeliveryModeSchema,
  capacity: CapacitySchema.optional(),
});

/** Body of PATCH /v1/course-offerings/{offeringId} and /v1/sections/{sectionId}. */
export const UpdateCapacityRequestSchema = z.strictObject({
  rowVersion: RowVersionSchema,
  /** The new cap; null removes it. */
  capacity: CapacitySchema.nullable(),
});

/** A course offering. */
export const CourseOfferingSchema = z.strictObject({
  id: UUID,
  courseVersionId: UUID,
  sessionId: UUID,
  deliveryMode: OfferingDeliveryModeSchema,
  capacity: CapacitySchema.nullable(),
  rowVersion: RowVersionSchema,
  createdAt: InstantSchema,
});

/** Body of POST /v1/course-offerings/{offeringId}/sections. */
export const CreateSectionRequestSchema = z.strictObject({
  code: SectionCodeSchema,
  /** A BCP 47 language code known to IVU (ref.languages). */
  language: z.string().regex(/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/),
  timezone: TimezoneSchema,
  capacity: CapacitySchema.optional(),
});

/** A section of an offering. */
export const SectionSchema = z.strictObject({
  id: UUID,
  courseOfferingId: UUID,
  code: SectionCodeSchema,
  language: z.string(),
  timezone: TimezoneSchema,
  capacity: CapacitySchema.nullable(),
  rowVersion: RowVersionSchema,
  createdAt: InstantSchema,
});

// ---------------------------------------------------------------------------
// Paths, queries and pages
// ---------------------------------------------------------------------------

/** Path of one calendar. */
export const AcademicCalendarParamsSchema = z.strictObject({ calendarId: UUID });
/** Path of one session. */
export const AcademicSessionParamsSchema = z.strictObject({ sessionId: UUID });
/** Path of one key date. */
export const SessionDateParamsSchema = z.strictObject({
  sessionId: UUID,
  kind: SessionDateKindSchema,
});
/** Path of one intake. */
export const IntakeParamsSchema = z.strictObject({ intakeId: UUID });
/** Path of one offering. */
export const CourseOfferingParamsSchema = z.strictObject({ offeringId: UUID });
/** Path of one section. */
export const SectionParamsSchema = z.strictObject({ sectionId: UUID });

/** Query of the structure lists (keyset pages in id order). */
export const ListStructureQuerySchema = PageQuerySchema;

/** Query of GET /v1/intakes. */
export const ListIntakesQuerySchema = PageQuerySchema.extend({
  sessionId: UUID.optional(),
  programVersionId: UUID.optional(),
});

/** A page of calendars. */
export const AcademicCalendarPageSchema = pageSchema(AcademicCalendarSchema);
/** A page of sessions. */
export const AcademicSessionPageSchema = pageSchema(AcademicSessionSchema);
/** A page of intakes. */
export const IntakePageSchema = pageSchema(IntakeSchema);
/** A page of offerings. */
export const CourseOfferingPageSchema = pageSchema(CourseOfferingSchema);
/** A page of sections. */
export const SectionPageSchema = pageSchema(SectionSchema);

/** A session type. */
export type SessionType = z.infer<typeof SessionTypeSchema>;
/** A key-date kind. */
export type SessionDateKind = z.infer<typeof SessionDateKindSchema>;
/** Body of POST /v1/academic-calendars. */
export type CreateAcademicCalendarRequest = z.infer<typeof CreateAcademicCalendarRequestSchema>;
/** An academic calendar. */
export type AcademicCalendar = z.infer<typeof AcademicCalendarSchema>;
/** Body of POST /v1/academic-calendars/{calendarId}/sessions. */
export type CreateAcademicSessionRequest = z.infer<typeof CreateAcademicSessionRequestSchema>;
/** One key date. */
export type SessionDate = z.infer<typeof SessionDateSchema>;
/** An academic session. */
export type AcademicSession = z.infer<typeof AcademicSessionSchema>;
/** Body of PUT .../dates/{kind}. */
export type SetSessionDateRequest = z.infer<typeof SetSessionDateRequestSchema>;
/** Body of POST /v1/intakes. */
export type CreateIntakeRequest = z.infer<typeof CreateIntakeRequestSchema>;
/** Body of PATCH /v1/intakes/{intakeId}. */
export type UpdateIntakeRequest = z.infer<typeof UpdateIntakeRequestSchema>;
/** An intake. */
export type Intake = z.infer<typeof IntakeSchema>;
/** Body of POST .../course-offerings. */
export type CreateCourseOfferingRequest = z.infer<typeof CreateCourseOfferingRequestSchema>;
/** Body of the capacity changes. */
export type UpdateCapacityRequest = z.infer<typeof UpdateCapacityRequestSchema>;
/** A course offering. */
export type CourseOffering = z.infer<typeof CourseOfferingSchema>;
/** Body of POST .../sections. */
export type CreateSectionRequest = z.infer<typeof CreateSectionRequestSchema>;
/** A section. */
export type Section = z.infer<typeof SectionSchema>;
/** Query of GET /v1/intakes. */
export type ListIntakesQuery = z.infer<typeof ListIntakesQuerySchema>;
/** Query of the other structure lists. */
export type ListStructureQuery = z.infer<typeof ListStructureQuerySchema>;
/** A page of calendars. */
export type AcademicCalendarPage = z.infer<typeof AcademicCalendarPageSchema>;
/** A page of sessions. */
export type AcademicSessionPage = z.infer<typeof AcademicSessionPageSchema>;
/** A page of intakes. */
export type IntakePage = z.infer<typeof IntakePageSchema>;
/** A page of offerings. */
export type CourseOfferingPage = z.infer<typeof CourseOfferingPageSchema>;
/** A page of sections. */
export type SectionPage = z.infer<typeof SectionPageSchema>;
