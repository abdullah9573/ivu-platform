import * as z from 'zod';
import { CivilDateSchema, InstantSchema } from './academic-structure.js';

// The student record (Milestone 1 task 28; data model 2.7; CMS-ADM-05,
// CMS-SIS-01, CMS-SIS-02). HQ owns it: the record and its program
// enrollments are created by the server from an accepted application, never
// by a request. A student reads their own record only (self scope); the
// emergency contact is part of the person's own profile
// (`/v1/me/emergency-contact`, identity contracts).

const UUID = z.uuid();

/** A student number, made by the server: `S<year>-<seven or more digits>`. */
export const StudentNumberSchema = z.string().regex(/^S[0-9]{4}-[0-9]{7,}$/);

/** The status of a program enrollment (sis.program_enrollments.status). */
export const ProgramEnrollmentStatusSchema = z.enum([
  'active',
  'completed',
  'withdrawn',
  'transferred_out',
  'dismissed',
]);

/** The program version an enrollment keeps for life (CMS-SIS-02). */
export const EnrolledProgramSchema = z.strictObject({
  programVersionId: UUID,
  code: z.string(),
  name: z.string(),
  versionNo: z.number().int().min(1),
});

/** The cohort: the intake the student was admitted to, and its session. */
export const EnrolledCohortSchema = z.strictObject({
  intakeId: UUID,
  sessionName: z.string(),
  startsOn: CivilDateSchema,
  endsOn: CivilDateSchema,
});

/** One of the student's own program enrollments. */
export const OwnProgramEnrollmentSchema = z.strictObject({
  id: UUID,
  status: ProgramEnrollmentStatusSchema,
  startedOn: CivilDateSchema,
  completedOn: CivilDateSchema.nullable(),
  program: EnrolledProgramSchema,
  cohort: EnrolledCohortSchema,
});

/** The response of GET /v1/students/me: the signed-in student's own record. */
export const OwnStudentRecordSchema = z.strictObject({
  studentId: UUID,
  studentNumber: StudentNumberSchema,
  firstEnrolledAt: InstantSchema,
  /** Oldest first. */
  enrollments: z.array(OwnProgramEnrollmentSchema),
});

export type ProgramEnrollmentStatus = z.infer<typeof ProgramEnrollmentStatusSchema>;
export type EnrolledProgram = z.infer<typeof EnrolledProgramSchema>;
export type EnrolledCohort = z.infer<typeof EnrolledCohortSchema>;
export type OwnProgramEnrollment = z.infer<typeof OwnProgramEnrollmentSchema>;
export type OwnStudentRecord = z.infer<typeof OwnStudentRecordSchema>;
