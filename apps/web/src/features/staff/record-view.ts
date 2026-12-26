import type {
  AcademicHistory,
  Accommodation,
  HistoryCourse,
  Hold,
  StudentRegistration,
} from '@ivu/contracts';

/** One course attempt as the record page lists it. */
export interface RecordCourseRow {
  id: string;
  code: string;
  title: string;
  session: string;
  attempt: string;
  status: string;
}

/** The registrar's view of a student record, made only from the real answers. */
export interface StaffRecordView {
  studentNumber: string;
  /** The latest program enrollment, or null when the student has none yet. */
  program: { name: string; code: string; version: number; cohort: string; status: string } | null;
  courses: RecordCourseRow[];
  enrolledNow: number;
  externalCredits: number;
  openHolds: { id: string; label: string; placedAt: string; withholds: boolean }[];
  /**
   * Accommodations in force with their instructions (never a reason or diagnosis); null when the
   * person may not read them, and 'unavailable' when the read failed (the rest of the record
   * still shows).
   */
  accommodations:
    | {
        id: string;
        label: string;
        extraTimeBp: number | null;
        /** The instructions for the people who apply it; null when none or erased. */
        details: string | null;
        detailsErased: boolean;
      }[]
    | null
    | 'unavailable';
}

const PROGRAM_STATUS: Record<string, string> = {
  active: 'Active',
  completed: 'Completed',
  withdrawn: 'Withdrawn',
  transferred_out: 'Transferred out',
  dismissed: 'Dismissed',
};

const COURSE_STATUS: Record<HistoryCourse['status'], string> = {
  enrolled: 'Enrolled',
  dropped: 'Dropped',
  withdrawn: 'Withdrawn',
  deferred: 'Deferred',
  completed: 'Completed',
};

const REPEAT: Record<HistoryCourse['repeatCode'], string> = {
  first: '',
  repeat: ' (repeat)',
  resit: ' (resit)',
};

const courseRow = (c: HistoryCourse): RecordCourseRow => ({
  id: c.courseEnrollmentId,
  code: c.courseCode,
  title: c.courseTitle,
  session: c.sessionName,
  attempt: `${c.attemptNo}${REPEAT[c.repeatCode]}`,
  status: COURSE_STATUS[c.status],
});

const openHold = (h: Hold) => ({
  id: h.id,
  label: h.label,
  placedAt: h.placedAt,
  withholds: h.withholdsOfficialTranscript || h.withholdsAward,
});

/** In force now: started, not ended and not past its end. */
const inForce = (a: Accommodation, now: number) =>
  Date.parse(a.validFrom) <= now &&
  a.endedAt === null &&
  (a.validTo === null || Date.parse(a.validTo) > now);

/**
 * The record page's view (CMS-SIS-01): the newest program, every course attempt newest first,
 * open holds only, and accommodations in force with their instructions. The registrar is the
 * staff role that reads them (owner decision 2026-12-21); each read is audited by the API (D15).
 */
export function recordViewOf(
  history: AcademicHistory,
  registration: StudentRegistration,
  accommodations: readonly Accommodation[] | null | 'unavailable',
  now = Date.now(),
): StaffRecordView {
  const latest = history.programs.at(-1);
  return {
    studentNumber: history.studentNumber,
    program: latest
      ? {
          name: latest.program.name,
          code: latest.program.code,
          version: latest.program.versionNo,
          cohort: latest.cohort.sessionName,
          status: PROGRAM_STATUS[latest.status] ?? latest.status,
        }
      : null,
    courses: [...history.courses].reverse().map(courseRow),
    enrolledNow: history.courses.filter((c) => c.status === 'enrolled').length,
    externalCredits: history.externalCredits.length,
    openHolds: registration.holds.filter((h) => h.releasedAt === null).map(openHold),
    accommodations:
      accommodations === null || accommodations === 'unavailable'
        ? accommodations
        : accommodations
            .filter((a) => inForce(a, now))
            .map((a) => ({
              id: a.id,
              label: a.label ?? 'Accommodation',
              extraTimeBp: a.extraTimeBp,
              details: a.details,
              detailsErased: a.detailsErased,
            })),
  };
}
