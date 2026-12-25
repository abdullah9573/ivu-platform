/**
 * The preview backend of the registrar's student-record reads (task 67): one invented student
 * with clearly fake data. Like the real API it checks each read's code (403) and answers 404 for
 * any other id.
 * Never part of a production build.
 */
import type { AcademicHistory, AccommodationList, StudentRegistration } from '@ivu/contracts';
import type { Api, Viewer } from '@/lib/api';
import { ApiError, FRIENDLY } from '@/lib/errors';

const delay = <T>(v: T, ms = 120) => new Promise<T>((r) => setTimeout(() => r(v), ms));

/** The invented student's id: the record page's example address. */
export const EXAMPLE_STUDENT_ID = '00000000-0000-4000-8000-000000000501';
const PROGRAM = '00000000-0000-4000-8000-000000000511';
const at = '2026-09-01T09:00:00.000Z';

const HISTORY: AcademicHistory = {
  studentId: EXAMPLE_STUDENT_ID,
  studentNumber: 'S000000501',
  programs: [
    {
      programEnrollmentId: PROGRAM,
      status: 'active',
      startedOn: '2026-09-01',
      completedOn: null,
      program: {
        programVersionId: '00000000-0000-4000-8000-000000000521',
        code: 'EX-CERT',
        name: 'Example Certificate',
        versionNo: 1,
      },
      cohort: { intakeId: '00000000-0000-4000-8000-000000000531', sessionName: 'Example Autumn' },
      admission: null,
    },
  ],
  courses: [
    {
      courseEnrollmentId: '00000000-0000-4000-8000-000000000541',
      programEnrollmentId: PROGRAM,
      courseCode: 'EX101',
      courseTitle: 'Example Course One',
      sessionName: 'Example Autumn',
      attemptNo: 1,
      repeatCode: 'first',
      status: 'enrolled',
      enrolledAt: at,
      endedAt: null,
    },
  ],
  externalCredits: [],
};

const REGISTRATION: StudentRegistration = {
  studentId: EXAMPLE_STUDENT_ID,
  studentNumber: 'S000000501',
  courseEnrollments: [],
  waitlistEntries: [],
  overrides: [],
  externalCredits: [],
  holds: [],
};

const ACCOMMODATIONS: AccommodationList = {
  accommodations: [
    {
      id: '00000000-0000-4000-8000-000000000551',
      accommodationType: 'extra_time',
      label: 'Extra time',
      extraTimeBp: 2500,
      details: 'Example instruction for invigilators.',
      validFrom: at,
      validTo: null,
      replacesId: null,
      endedAt: null,
      endReason: null,
      detailsErased: false,
    },
  ],
};

/** The record of the invented student: 403 without the read's code, 404 for any other id. */
const known = <T>(viewer: Viewer, code: string, id: string, value: T) => {
  if (!viewer.permissions.includes(code))
    throw new ApiError(403, FRIENDLY[403] ?? 'You cannot do this.');
  if (id !== EXAMPLE_STUDENT_ID) throw new ApiError(404, 'We could not find this.');
  return delay(structuredClone(value));
};

/** The registrar's record reads of the preview server. */
export const staffRecordMockApi: Pick<
  Api,
  'studentHistory' | 'studentRegistration' | 'studentAccommodations'
> = {
  studentHistory: async (viewer, id) => known(viewer, 'sis.record.manage', id, HISTORY),
  studentRegistration: async (viewer, id) => known(viewer, 'sis.record.manage', id, REGISTRATION),
  studentAccommodations: async (viewer, id) =>
    known(viewer, 'sis.accommodation.read', id, ACCOMMODATIONS),
};
