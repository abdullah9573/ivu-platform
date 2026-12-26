/**
 * The registrar's reads of one student's record on real routes (screen plan RGY-08; Milestone 1
 * task 67): the academic history and the registration (`sis.record.manage`) and the
 * accommodations (`sis.accommodation.read`), all checked on the HQ tenant by the API, which
 * answers 404 outside the caller's scope (CMS-SIS-01). Types come from `@ivu/contracts` only.
 */
import type { AcademicHistory, AccommodationList, StudentRegistration } from '@ivu/contracts';
import type { Viewer } from './api';
import type { PilotHttpHelpers } from './api-pilot';

/**
 * Creates the registrar's student-record reads. The viewer is unused here (the API takes the
 * caller from the token); the preview server checks its codes like the API.
 */
export function createStaffRecordApi({
  http,
  recordId,
}: Pick<PilotHttpHelpers, 'http' | 'recordId'>) {
  const student = (id: string, path: string) => `/students/${recordId(id)}${path}`;
  return {
    /** Programs, course attempts and approved external credit, oldest first. */
    studentHistory: (_viewer: Viewer, id: string) =>
      http<AcademicHistory>(student(id, '/academic-history')),
    /** Course enrollments, waitlists, overrides, credits and holds. */
    studentRegistration: (_viewer: Viewer, id: string) =>
      http<StudentRegistration>(student(id, '/registration')),
    /** Accommodations: instructions for the people who apply them, never the reasons (D15). */
    studentAccommodations: (_viewer: Viewer, id: string) =>
      http<AccommodationList>(student(id, '/accommodations')),
  };
}
