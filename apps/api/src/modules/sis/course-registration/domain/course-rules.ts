// The refusals of course registration (Milestone 1 task 29; CMS-SIS-03,
// FINF-07; migrations 20261230400200 to 20261230400500). The rules
// themselves live in the definers (owner fn_sis_courses): deadlines from the
// session's key dates, the curriculum's requisites and attempt limits,
// capacities and the single active enrollment. This file maps their fixed
// codes to HTTP statuses; a database message is never returned (PG-8).

/** Every reason a course registration step is refused, with its HTTP status. */
export const COURSE_ERROR_STATUS = {
  'sis.permission_denied': 403,
  // A registrar never changes their own registration (security review).
  'sis.self_approval': 403,
  'sis.program_enrollment_not_found': 404,
  'sis.course_offering_not_found': 404,
  'sis.course_enrollment_not_found': 404,
  'sis.waitlist_entry_not_found': 404,
  'sis.student_not_found': 404,
  'sis.hold_not_found': 404,
  'sis.request_invalid': 422,
  'sis.course_not_in_program': 422,
  'sis.section_not_in_offering': 422,
  'sis.section_required': 422,
  'sis.requisites_not_met': 422,
  'sis.deferral_target_invalid': 422,
  'sis.hold_type_unknown': 422,
  'sis.deadlines_not_set': 409,
  'sis.registration_not_open': 409,
  'sis.add_deadline_passed': 409,
  'sis.drop_deadline_passed': 409,
  'sis.withdrawal_before_drop_deadline': 409,
  'sis.withdrawal_deadline_passed': 409,
  'sis.deferral_deadline_passed': 409,
  'sis.deferral_target_closed': 409,
  'sis.program_enrollment_not_active': 409,
  'sis.course_enrollment_not_active': 409,
  'sis.course_enrollment_duplicate': 409,
  'sis.attempt_limit_reached': 409,
  'sis.offering_full': 409,
  'sis.section_full': 409,
  'sis.seats_available': 409,
  'sis.waitlist_entry_duplicate': 409,
  'sis.waitlist_offer_not_open': 409,
  'sis.waitlist_entry_not_live': 409,
  'sis.override_exists': 409,
  'sis.hold_exists': 409,
  'sis.hold_not_open': 409,
  'sis.course_enrollment_immutable': 409,
  'sis.course_enrollment_transition_invalid': 409,
  'sis.waitlist_transition_invalid': 409,
  'sis.hold_immutable': 409,
  'sis.membership_immutable': 409,
  // A student's own course changes (task 29b): at most 20 adds and
  // waitlist places a day (security review: no unbounded add/drop cycles).
  'sis.self_change_limit': 429,
  // The continuing-study gate (compliance, task 29): no current program
  // enrollment of the student.
  'compliance.not_continuing_student': 409,
  // The student record (Milestone 1 task 67): accommodations from agreed
  // accessibility cases (services' own fixed codes pass through).
  'sis.requester_not_student': 409,
  'sis.accommodation_type_unknown': 422,
  'sis.accommodation_exists': 409,
  // Ending and correcting one (task 67c).
  'sis.accommodation_not_found': 404,
  'sis.accommodation_ended': 409,
  // No new accommodation once the student's erasure is approved (task 67c).
  'sis.student_erased': 409,
  'services.permission_denied': 403,
  'services.ticket_not_found': 404,
  'services.accommodation_not_agreed': 409,
} as const;

/** A course registration refusal code. */
export type CourseErrorCode = keyof typeof COURSE_ERROR_STATUS;

/** True for a known course registration refusal code. */
export function isCourseErrorCode(value: string): value is CourseErrorCode {
  return Object.hasOwn(COURSE_ERROR_STATUS, value);
}

/**
 * The refusal code behind a database error, if any: the fixed code that
 * starts the message of a sis definer or guard (`sis.<code>: ...`), or of
 * the services definer it calls (`services.<code>: ...`, task 67). Walks
 * the `cause` chain (Drizzle wraps pg errors); never returns the database
 * message itself (threat model PG-8, API-5).
 */
export function courseErrorOf(error: unknown): CourseErrorCode | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current instanceof Error; depth += 1) {
    const code = /^((?:sis|services)\.[a-z_]+):/.exec(current.message)?.[1];
    if (code !== undefined && isCourseErrorCode(code)) return code;
    current = current.cause;
  }
  return undefined;
}

/**
 * The unique index behind a duplicate (SQLSTATE 23505) under concurrency,
 * as the refusal the definer's own check gives when it runs first.
 */
export function duplicateCodeOf(constraint: string | undefined): CourseErrorCode {
  if (constraint === 'waitlist_entries_one_live') return 'sis.waitlist_entry_duplicate';
  if (constraint === 'holds_one_open_per_type') return 'sis.hold_exists';
  if (constraint === 'enrollment_overrides_once') return 'sis.override_exists';
  if (constraint === 'accommodations_once_per_case') return 'sis.accommodation_exists';
  if (constraint === 'accommodations_original_once_per_case') return 'sis.accommodation_exists';
  // Two changes of one accommodation at once: the ending's key lets one win.
  if (constraint === 'accommodation_endings_pkey') return 'sis.accommodation_ended';
  return 'sis.course_enrollment_duplicate';
}
