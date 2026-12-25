import * as z from 'zod';
import { InstantSchema } from './academic-structure.js';
import { StudentNumberSchema } from './students.js';

// Course registration (Milestone 1 task 29; data model 2.7; CMS-SIS-03
// "enroll, add/drop, withdraw, defer, repeat ... under configurable
// deadlines; reject unmet prerequisite and preserve approved override",
// HEF-02, FINF-07). HQ owns the record: the HQ registrar adds, drops,
// withdraws and defers courses, keeps waitlists, approves overrides and
// places holds; the student reads their own registration. Reasons are
// fixed codes, never free text (they sit next to a student id in the audit
// log). No hold blocks any step or the student's own read.

const UUID = z.uuid();

/** The status of a course enrollment (sis.course_enrollments.status). */
export const CourseEnrollmentStatusSchema = z.enum([
  'enrolled',
  'dropped',
  'withdrawn',
  'deferred',
  'completed',
]);
/** First attempt, or a repeat after a withdrawal or completion. */
export const RepeatCodeSchema = z.enum(['first', 'repeat', 'resit']);
/** The grading basis of an attempt. */
export const GradingBasisSchema = z.enum(['graded', 'pass_fail', 'audit', 'non_credit']);
/** Why a course is dropped, withdrawn or deferred. */
export const CourseChangeReasonSchema = z.enum([
  'student_request',
  'academic_advice',
  'medical',
  'personal_circumstances',
  'administrative_error',
]);
/** What an override allows: unmet requisites, or an add after the add deadline. */
export const EnrollmentOverrideKindSchema = z.enum(['requisites', 'late_add']);
/** Why an override was approved. */
export const EnrollmentOverrideReasonSchema = z.enum([
  'prior_learning_evidenced',
  'equivalent_study_completed',
  'academic_board_approval',
  'late_admission',
  'administrative_error',
  'extenuating_circumstances',
]);
/** The status of a waitlist entry. */
export const WaitlistEntryStatusSchema = z.enum([
  'waiting',
  'offered',
  'accepted',
  'expired',
  'withdrawn',
]);
/** Hold types (sis.hold_types). */
export const HoldTypeSchema = z.enum([
  'registrar_transcript_withholding',
  'registrar_award_withholding',
  'finance_overdue',
  'documents_outstanding',
]);
/** Why a hold was placed. */
export const HoldReasonSchema = z.enum([
  'official_transcript_withheld',
  'award_withheld',
  'balance_overdue',
  'documents_missing',
  'conduct_review',
  'other_registrar_reason',
]);
/** Why a hold was released. */
export const HoldReleaseReasonSchema = z.enum(['resolved', 'placed_in_error', 'policy_exception']);
/** How external credit was recognised. */
export const CreditBasisSchema = z.enum(['transfer', 'rpl', 'exemption']);

/** Path of the registrar's routes about one student. */
export const StudentParamsSchema = z.strictObject({ studentId: UUID });
/** Path of one course enrollment of a student. */
export const CourseEnrollmentParamsSchema = z.strictObject({
  studentId: UUID,
  courseEnrollmentId: UUID,
});
/** Path of one of the signed-in student's own course enrollments (task 29b). */
export const OwnCourseEnrollmentParamsSchema = z.strictObject({ courseEnrollmentId: UUID });
/** Path of one of the signed-in student's own waitlist places (task 29b). */
export const OwnWaitlistEntryParamsSchema = z.strictObject({ waitlistEntryId: UUID });
/** Path of one waitlist entry of a student. */
export const WaitlistEntryParamsSchema = z.strictObject({
  studentId: UUID,
  waitlistEntryId: UUID,
});
/** Path of one hold of a student. */
export const HoldParamsSchema = z.strictObject({ studentId: UUID, holdId: UUID });

/** Body of POST /v1/students/{studentId}/course-enrollments: add or repeat a course. */
export const AddCourseEnrollmentRequestSchema = z.strictObject({
  programEnrollmentId: UUID,
  courseOfferingId: UUID,
  /** Required when the offering has sections. */
  sectionId: UUID.optional(),
  /** The open waitlist offer this add takes up. */
  waitlistEntryId: UUID.optional(),
});
/** Body of the drop and withdraw steps. */
export const CourseChangeRequestSchema = z.strictObject({ reasonCode: CourseChangeReasonSchema });
/** Body of POST .../course-enrollments/{id}/deferral. */
export const DeferCourseEnrollmentRequestSchema = z.strictObject({
  targetOfferingId: UUID,
  targetSectionId: UUID.optional(),
  reasonCode: CourseChangeReasonSchema,
});
/** Body of POST /v1/students/{studentId}/enrollment-overrides. */
export const ApproveEnrollmentOverrideRequestSchema = z.strictObject({
  programEnrollmentId: UUID,
  courseOfferingId: UUID,
  kind: EnrollmentOverrideKindSchema,
  reasonCode: EnrollmentOverrideReasonSchema,
});
/** Body of POST /v1/students/{studentId}/waitlist-entries. */
export const JoinWaitlistRequestSchema = z.strictObject({
  programEnrollmentId: UUID,
  courseOfferingId: UUID,
  sectionId: UUID.optional(),
});
/** Body of POST /v1/students/{studentId}/holds. */
export const PlaceHoldRequestSchema = z.strictObject({
  holdType: HoldTypeSchema,
  reasonCode: HoldReasonSchema,
});
/** Body of POST .../holds/{holdId}/release. */
export const ReleaseHoldRequestSchema = z.strictObject({ reasonCode: HoldReleaseReasonSchema });

/** One course enrollment (an attempt at an offering). */
export const CourseEnrollmentSchema = z.strictObject({
  id: UUID,
  programEnrollmentId: UUID,
  courseOfferingId: UUID,
  courseId: UUID,
  courseCode: z.string(),
  courseTitle: z.string(),
  courseVersionId: UUID,
  sessionId: UUID,
  sessionName: z.string(),
  sectionId: UUID.nullable(),
  attemptNo: z.number().int().min(1),
  repeatCode: RepeatCodeSchema,
  gradingBasis: GradingBasisSchema,
  status: CourseEnrollmentStatusSchema,
  enrolledAt: InstantSchema,
  endedAt: InstantSchema.nullable(),
  /** The later enrollment a deferral moved to. */
  deferredToId: UUID.nullable(),
  /** The approved overrides it was added under (CMS-SIS-03). */
  requisitesOverrideId: UUID.nullable(),
  lateAddOverrideId: UUID.nullable(),
});

/** One waitlist place; `position` is 1 for the next in line while waiting. */
export const WaitlistEntrySchema = z.strictObject({
  id: UUID,
  programEnrollmentId: UUID,
  courseOfferingId: UUID,
  sectionId: UUID.nullable(),
  status: WaitlistEntryStatusSchema,
  requestedAt: InstantSchema,
  /** When a held seat stops being held (an open offer). */
  offerExpiresAt: InstantSchema.nullable(),
  position: z.number().int().min(1).nullable(),
});

/** One approved override, kept with its approver and reason (CMS-SIS-03). */
export const EnrollmentOverrideSchema = z.strictObject({
  id: UUID,
  programEnrollmentId: UUID,
  courseOfferingId: UUID,
  kind: EnrollmentOverrideKindSchema,
  reasonCode: EnrollmentOverrideReasonSchema,
  /** The approver: shown to the HQ registrar only, null for the student. */
  approvedBy: UUID.nullable(),
  approvedAt: InstantSchema,
});

/** Approved transfer credit or prior learning on the record (HEF-02). */
export const ExternalCreditSchema = z.strictObject({
  id: UUID,
  programEnrollmentId: UUID,
  sourceInstitution: z.string(),
  sourceCourseCode: z.string().nullable(),
  sourceCourseTitle: z.string().nullable(),
  creditsX100: z.number().int().min(0),
  creditType: z.string(),
  equivalentCourseId: UUID,
  equivalentCourseVersionId: UUID,
  creditBasis: CreditBasisSchema,
  approvedAt: InstantSchema,
});

/** One hold; never a block on earned records, results or learning (FINF-07). */
export const HoldSchema = z.strictObject({
  id: UUID,
  holdType: HoldTypeSchema,
  label: z.string(),
  /** Only a manual registrar hold withholds the official transcript or award. */
  withholdsOfficialTranscript: z.boolean(),
  withholdsAward: z.boolean(),
  reasonCode: HoldReasonSchema,
  placedAt: InstantSchema,
  releasedAt: InstantSchema.nullable(),
  releaseReasonCode: HoldReleaseReasonSchema.nullable(),
});

/**
 * A student's registration: the response of GET
 * /v1/students/{studentId}/registration (HQ registrar) and GET
 * /v1/students/me/registration (the student themself).
 */
export const StudentRegistrationSchema = z.strictObject({
  studentId: UUID,
  studentNumber: StudentNumberSchema,
  /** Oldest first. */
  courseEnrollments: z.array(CourseEnrollmentSchema),
  waitlistEntries: z.array(WaitlistEntrySchema),
  overrides: z.array(EnrollmentOverrideSchema),
  externalCredits: z.array(ExternalCreditSchema),
  holds: z.array(HoldSchema),
});

export type CourseEnrollmentStatus = z.infer<typeof CourseEnrollmentStatusSchema>;
export type CourseChangeReason = z.infer<typeof CourseChangeReasonSchema>;
export type EnrollmentOverrideKind = z.infer<typeof EnrollmentOverrideKindSchema>;
export type EnrollmentOverrideReason = z.infer<typeof EnrollmentOverrideReasonSchema>;
export type HoldType = z.infer<typeof HoldTypeSchema>;
export type HoldReason = z.infer<typeof HoldReasonSchema>;
export type HoldReleaseReason = z.infer<typeof HoldReleaseReasonSchema>;
export type AddCourseEnrollmentRequest = z.infer<typeof AddCourseEnrollmentRequestSchema>;
export type CourseChangeRequest = z.infer<typeof CourseChangeRequestSchema>;
export type DeferCourseEnrollmentRequest = z.infer<typeof DeferCourseEnrollmentRequestSchema>;
export type ApproveEnrollmentOverrideRequest = z.infer<
  typeof ApproveEnrollmentOverrideRequestSchema
>;
export type JoinWaitlistRequest = z.infer<typeof JoinWaitlistRequestSchema>;
export type PlaceHoldRequest = z.infer<typeof PlaceHoldRequestSchema>;
export type ReleaseHoldRequest = z.infer<typeof ReleaseHoldRequestSchema>;
export type CourseEnrollment = z.infer<typeof CourseEnrollmentSchema>;
export type WaitlistEntry = z.infer<typeof WaitlistEntrySchema>;
export type EnrollmentOverride = z.infer<typeof EnrollmentOverrideSchema>;
export type ExternalCredit = z.infer<typeof ExternalCreditSchema>;
export type Hold = z.infer<typeof HoldSchema>;
export type StudentRegistration = z.infer<typeof StudentRegistrationSchema>;
