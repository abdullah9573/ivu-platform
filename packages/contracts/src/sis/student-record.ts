import * as z from 'zod';
import { AdmissionsDocumentKindSchema } from '../admissions/applications.js';
import { CivilDateSchema, InstantSchema } from './academic-structure.js';
import {
  CourseEnrollmentStatusSchema,
  CreditBasisSchema,
  RepeatCodeSchema,
} from './course-enrollments.js';
import { ProgramEnrollmentStatusSchema, StudentNumberSchema } from './students.js';

// The student record: academic history and accommodations (Milestone 1 task
// 67; data model 2.7, 2.16; CMS-SIS-01 "academic history, accommodations ...
// with scoped access", NFR-06; Decisions 46). The history is read-only: the
// student and the HQ registrar read it. Accommodations are special-category
// data (D15): the student and the HQ registrar read them; the HQ support
// specialist records them from an agreed accessibility case. No grades, GPA
// or standing (Phase 3).

const UUID = z.uuid();

/** The admission evidence of the accepted application behind a program enrollment. */
export const AdmissionEvidenceSchema = z.strictObject({
  applicationNumber: z.string(),
  submittedAt: InstantSchema,
  /** As the applicant stated it; null when it cannot be read (an erased key). */
  highestQualification: z.string().nullable(),
  /** The documents' kinds and whether staff verified them (never a file). */
  documents: z.array(
    z.strictObject({
      kind: AdmissionsDocumentKindSchema,
      attachedAt: InstantSchema,
      verified: z.boolean(),
    }),
  ),
});

/** One program enrollment in the history. */
export const HistoryProgramSchema = z.strictObject({
  programEnrollmentId: UUID,
  status: ProgramEnrollmentStatusSchema,
  startedOn: CivilDateSchema,
  completedOn: CivilDateSchema.nullable(),
  program: z.strictObject({
    programVersionId: UUID,
    code: z.string(),
    name: z.string(),
    versionNo: z.number().int().min(1),
  }),
  cohort: z.strictObject({ intakeId: UUID, sessionName: z.string() }),
  admission: AdmissionEvidenceSchema.nullable(),
});

/** One course attempt in the history. */
export const HistoryCourseSchema = z.strictObject({
  courseEnrollmentId: UUID,
  programEnrollmentId: UUID,
  courseCode: z.string(),
  courseTitle: z.string(),
  sessionName: z.string(),
  attemptNo: z.number().int().min(1),
  repeatCode: RepeatCodeSchema,
  status: CourseEnrollmentStatusSchema,
  enrolledAt: InstantSchema,
  endedAt: InstantSchema.nullable(),
});

/** Approved transfer credit or prior learning in the history (HEF-02). */
export const HistoryCreditSchema = z.strictObject({
  id: UUID,
  programEnrollmentId: UUID,
  sourceInstitution: z.string(),
  sourceCourseCode: z.string().nullable(),
  sourceCourseTitle: z.string().nullable(),
  creditsX100: z.number().int().min(0),
  creditType: z.string(),
  equivalentCourseCode: z.string(),
  creditBasis: CreditBasisSchema,
  approvedAt: InstantSchema,
});

/**
 * The response of GET /v1/students/me/academic-history (the student) and
 * GET /v1/students/{studentId}/academic-history (the HQ registrar).
 */
export const AcademicHistorySchema = z.strictObject({
  studentId: UUID,
  studentNumber: StudentNumberSchema,
  /** Oldest first, as every list here. */
  programs: z.array(HistoryProgramSchema),
  courses: z.array(HistoryCourseSchema),
  externalCredits: z.array(HistoryCreditSchema),
});

/** An accommodation type code (ref.accommodation_types). */
export const AccommodationTypeCodeSchema = z.string().regex(/^[a-z][a-z0-9_]{0,39}$/);

/** One accommodation: an instruction for the people who apply it, never the reason. */
export const AccommodationSchema = z.strictObject({
  id: UUID,
  accommodationType: AccommodationTypeCodeSchema,
  /** The type's label; null if the type is unknown to this cell. */
  label: z.string().nullable(),
  /** Extra time in timed assessments, basis points; null for none. */
  extraTimeBp: z.number().int().min(1).nullable(),
  /** Details for the people who apply it; null when none (or unreadable). */
  details: z.string().nullable(),
  validFrom: InstantSchema,
  validTo: InstantSchema.nullable(),
  /** The accommodation this one corrects (task 67c); null for an original. */
  replacesId: UUID.nullable(),
  /** When it stopped applying before its end, if it did (task 67c). */
  endedAt: InstantSchema.nullable(),
  endReason: z.enum(['no_longer_needed', 'recorded_in_error', 'replaced']).nullable(),
  /** True once the row's own key was destroyed (erasure or retention, D14). */
  detailsErased: z.boolean(),
});

/** The response of the accommodation reads. */
export const AccommodationListSchema = z.strictObject({
  accommodations: z.array(AccommodationSchema),
});

/** Path of POST /v1/accessibility-cases/{ticketId}/accommodations. */
export const AccessibilityCaseParamsSchema = z.strictObject({ ticketId: UUID });

/** Body of POST /v1/accessibility-cases/{ticketId}/accommodations. */
export const RecordAccommodationRequestSchema = z.strictObject({
  accommodationType: AccommodationTypeCodeSchema,
  /** Plain text for the people who apply it (stored encrypted); never a diagnosis. */
  details: z
    .string()
    .min(1)
    .max(1000)
    .regex(/^[^\p{Cc}]*$/u, 'no control characters')
    .optional(),
  validTo: InstantSchema.optional(),
});

/** The response of a recorded accommodation. */
export const RecordedAccommodationSchema = z.strictObject({ id: UUID });

/** Path of an accommodation changed by the specialist who holds its case (task 67c). */
export const CaseAccommodationParamsSchema = z.strictObject({
  ticketId: UUID,
  accommodationId: UUID,
});

/** Path of an accommodation changed by the HQ registrar (task 67c). */
export const StudentAccommodationParamsSchema = z.strictObject({
  studentId: UUID,
  accommodationId: UUID,
});

/** Body of an ending: why it no longer applies (a code, never free text). */
export const EndAccommodationRequestSchema = z.strictObject({
  reasonCode: z.enum(['no_longer_needed', 'recorded_in_error']),
});

/** Body of a correction: the accommodation as it should be (replaces the old row). */
export const ReplaceAccommodationRequestSchema = RecordAccommodationRequestSchema;

export type AdmissionEvidence = z.infer<typeof AdmissionEvidenceSchema>;
export type HistoryProgram = z.infer<typeof HistoryProgramSchema>;
export type HistoryCourse = z.infer<typeof HistoryCourseSchema>;
export type HistoryCredit = z.infer<typeof HistoryCreditSchema>;
export type AcademicHistory = z.infer<typeof AcademicHistorySchema>;
export type Accommodation = z.infer<typeof AccommodationSchema>;
export type AccommodationList = z.infer<typeof AccommodationListSchema>;
export type RecordAccommodationRequest = z.infer<typeof RecordAccommodationRequestSchema>;
export type RecordedAccommodation = z.infer<typeof RecordedAccommodationSchema>;
export type EndAccommodationRequest = z.infer<typeof EndAccommodationRequestSchema>;
