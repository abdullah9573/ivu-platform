// Public entry point of the sis module (Milestone 1 task 22): the academic
// structure routes, and what other modules (admissions) learn about intakes
// and sessions, each read in a transaction of its own (D9). Since task 28
// also the student record: the one enrollment step that admissions calls
// after an acceptance or a condition met, whether a person is a student
// (identity's GET /v1/me), and the worker's repairs. Other code imports it
// only through this file (ADR-009).
export { SisModule } from './sis.module.js';
export { sisJobSet, SIS_QUEUE } from './sis-jobs.js';
export {
  enrollAcceptedApplication,
  tryEnrollAcceptedApplication,
} from './students/application/enrollment.js';
export { isStudent } from './students/application/student-records.js';
// Students leave an ended franchise (Milestone 1 task 51).
export { endFranchiseStudentLinks } from './students/application/franchise-exit.js';
// Course registration (task 29): the franchise worker's enrolment count.
// The approved transfer credit copy (task 56's hand-over), called by
// admissions once an approval completes.
export {
  countCurrentEnrollments,
  recordExternalCredits,
} from './course-registration/application/course-registration.js';
// Whether a book may bill a person, for finance (Milestone 1 task 28b).
export {
  BILLING_LINK_REASONS,
  isBillableStudent,
  listBillingEnrollments,
  listOwnEnrollmentAuthorizations,
} from './students/application/billing-eligibility.js';
export type { BillingEnrollment } from './students/application/billing-eligibility.js';
// The franchise dashboard's student counts (Milestone 1 task 34).
export { readStudentFigures } from './students/application/franchise-figures.js';
export type {
  StudentFigureWindow,
  StudentFigures,
} from './students/application/franchise-figures.js';
// Enrolment letters (Milestone 1 task 58).
export {
  approveLetter,
  issueOwnLetterDownload,
  letterProblem,
  listLetterQueue,
  listOwnLetters,
  readRegistrarLetter,
  rejectLetter,
  requestLetter,
  revokeLetter,
} from './letters/application/letters.js';
export type {
  LetterCaller,
  LetterIssueDeps,
  LetterOutcome,
  LetterWrite,
} from './letters/application/letters.js';
export {
  LETTER_VERIFICATIONS_PER_MINUTE,
  LetterVerificationLimiter,
  verifyLetter,
} from './letters/application/letter-verification.js';
export type { SisLetterOptions, SisModuleOptions } from './sis.module.js';
// The completed-transfer notices, for the notification triggers (task 30).
export { TRANSFER_NOTICE_EVENT } from './transfers/application/transfer-notices.js';
export { readTransferNotice } from './transfers/application/transfer-notice.js';
export type { TransferNoticeFacts } from './transfers/application/transfer-notice.js';
// The intake-closing alerts, for the notification triggers (task 28c).
export {
  ENROLLMENT_WINDOW_ALERT_EVENT,
  readEnrollmentWindowAlert,
} from './students/application/enrollment-window-alerts.js';
export type { EnrollmentWindowAlertFacts } from './students/application/enrollment-window-alerts.js';
// The enrollment-on-hold alerts, for the notification triggers (task 28).
export {
  ENROLLMENT_ALERT_AUDIENCES,
  readEnrollmentAlert,
} from './students/application/enrollment-alerts.js';
export type {
  EnrollmentAlertAudience,
  EnrollmentAlertFacts,
} from './students/application/enrollment-alerts.js';
export {
  ENROLLMENT_WAITING_CODES,
  STUDENT_NUMBER_PATTERN,
  enrollmentGateRequest,
} from './students/domain/student-rules.js';
export type {
  EnrollmentGateFacts,
  EnrollmentOutcome,
  EnrollmentWaitingCode,
} from './students/domain/student-rules.js';
export {
  listOpenIntakes,
  readIntakeFacts,
  readSessionDates,
} from './academic-structure/application/intake-facts.js';
export type { IntakeFacts } from './academic-structure/application/intake-facts.js';
// Term starts, for the teach-out funding re-check (Milestone 1 task 21).
export { listTermStarts } from './academic-structure/application/term-starts.js';
export type { TermStart } from './academic-structure/application/term-starts.js';
export {
  createCalendar,
  createIntake,
  createOffering,
  createSection,
  createSession,
  listCalendars,
  listIntakes,
  listOfferings,
  listSections,
  listSessions,
  readIntake,
  readSession,
  setSessionDate,
  updateIntake,
  updateOfferingCapacity,
  updateSectionCapacity,
} from './academic-structure/application/academic-structure.js';
export type {
  StructureCaller,
  StructureWriteRequest,
} from './academic-structure/application/structure-access.js';
// The offboarding export of an exited franchise (Milestone 1 task 52).
export { offboardingExportEnrollments } from './students/application/offboarding-export.js';
export type { OffboardingEnrollmentRow } from './students/application/offboarding-export.js';
// Accommodation keys and exports for the privacy module (task 67c).
export {
  destroyAccommodationKeys,
  exportAccommodations,
} from './student-record/application/accommodation-privacy.js';
export type { AccommodationErasure } from './student-record/application/accommodation-privacy.js';
// The exit's enrollment check of accepted applications (Milestone 2 task 10).
export { enrolledApplicationIds } from './students/application/exit-enrollments.js';
// The campus-to-learning events of SRS §19 (Milestone 2 task 16): their
// event types and the state the classroom jobs re-read.
export {
  OFFERING_OPENED_EVENT,
  ENROLLMENT_CHANGED_EVENT,
  ENROLLMENT_CREATED_EVENT,
  publishLmsEvents,
} from './lms-events/application/lms-event-publisher.js';
export {
  readCourseEnrollmentRosterState,
  readCourseOfferingLmsState,
} from './lms-events/application/lms-event-state.js';
export type {
  CourseEnrollmentRosterState,
  CourseOfferingLmsState,
} from './lms-events/application/lms-event-state.js';
