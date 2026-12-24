import { COURSE_ERROR_STATUS, courseErrorOf, duplicateCodeOf } from './course-rules.js';

// The course registration refusals (Milestone 1 task 29): fixed codes from
// the definers' messages, never the message itself.

describe('course registration refusals (CMS-SIS-03)', () => {
  it('reads the fixed code at the start of a database message', () => {
    const error = new Error('wrapped', {
      cause: new Error('sis.drop_deadline_passed: the drop deadline has passed; withdraw instead'),
    });
    expect(courseErrorOf(error)).toBe('sis.drop_deadline_passed');
    expect(COURSE_ERROR_STATUS['sis.drop_deadline_passed']).toBe(409);
  });

  it('ignores unknown codes and plain messages', () => {
    expect(courseErrorOf(new Error('sis.something_else: no'))).toBeUndefined();
    expect(courseErrorOf(new Error('duplicate key value violates unique constraint'))).toBe(
      undefined,
    );
    expect(courseErrorOf('sis.offering_full: not an error object')).toBeUndefined();
  });

  it('refuses unmet requisites as 422 and a duplicate as 409', () => {
    expect(COURSE_ERROR_STATUS['sis.requisites_not_met']).toBe(422);
    expect(COURSE_ERROR_STATUS['sis.course_enrollment_duplicate']).toBe(409);
    expect(COURSE_ERROR_STATUS['sis.permission_denied']).toBe(403);
  });

  it('names the duplicate behind a unique index', () => {
    expect(duplicateCodeOf('course_enrollments_one_active_per_offering')).toBe(
      'sis.course_enrollment_duplicate',
    );
    expect(duplicateCodeOf('waitlist_entries_one_live')).toBe('sis.waitlist_entry_duplicate');
    expect(duplicateCodeOf('holds_one_open_per_type')).toBe('sis.hold_exists');
    expect(duplicateCodeOf(undefined)).toBe('sis.course_enrollment_duplicate');
  });

  it('passes the services codes of an accessibility case through (task 67)', () => {
    expect(courseErrorOf(new Error('services.ticket_not_found: no such ticket'))).toBe(
      'services.ticket_not_found',
    );
    expect(COURSE_ERROR_STATUS['services.ticket_not_found']).toBe(404);
    expect(duplicateCodeOf('accommodations_once_per_case')).toBe('sis.accommodation_exists');
    expect(duplicateCodeOf('accommodations_original_once_per_case')).toBe(
      'sis.accommodation_exists',
    );
    expect(duplicateCodeOf('accommodation_endings_pkey')).toBe('sis.accommodation_ended');
  });
});
