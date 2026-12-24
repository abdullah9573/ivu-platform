import { HQ_TENANT_ID } from '../../platform/index.js';
import type { PilotApp } from './pilot-app.js';
import { tokenOf, type PilotApplicant } from './pilot-admissions.js';
import { ownerRows } from './pilot-owner.js';
import { expectCall, staffToken, type PilotStaff } from './pilot-people.js';

// The records half of the CMS pilot journey over the API (Milestone 1 task
// 68; CMS-SIS-01..03, CMS-SIS-06): the student's own record, course
// registration by the registrar under the session's key dates, and an
// enrolment letter the registrar approves and the student downloads.

/** The fixture course EX101 v1 (refdata/fixtures/curriculum.json), which has no requisites. */
export const EX101_V1 = '019b2a01-0000-7000-8000-000000000302';
const DAY_MS = 86_400_000;

/** The student's own record, as GET /v1/students/me answers it. */
export interface OwnRecord {
  readonly studentId: string;
  readonly studentNumber: string;
  readonly enrollments: readonly {
    readonly id: string;
    readonly status: string;
    readonly program: { readonly programVersionId: string };
  }[];
}

/** GET /v1/students/me as the student. */
export async function ownRecord(pilot: PilotApp, student: PilotApplicant): Promise<OwnRecord> {
  return expectCall<OwnRecord>(200, pilot, 'GET', '/v1/students/me', await tokenOf(pilot, student));
}

function daysFromNow(days: number): string {
  return new Date(Date.now() + days * DAY_MS).toISOString();
}

/** The registrar opens registration now and sets the add and drop deadlines (CMS-SIS-03). */
export async function openRegistration(
  pilot: PilotApp,
  registrar: PilotStaff,
  sessionId: string,
): Promise<void> {
  const dates: [string, string][] = [
    ['registration_open', daysFromNow(-10)],
    ['add_deadline', daysFromNow(10)],
    ['drop_deadline', daysFromNow(20)],
  ];
  for (const [kind, at] of dates) {
    await expectCall(
      200,
      pilot,
      'PUT',
      `/v1/academic-sessions/${sessionId}/dates/${kind}`,
      await staffToken(pilot, registrar),
      { body: { at } },
    );
  }
}

/** The registrar offers EX101 in the session; returns the offering id. */
export async function offerCourse(
  pilot: PilotApp,
  registrar: PilotStaff,
  sessionId: string,
): Promise<string> {
  const offering = await expectCall<{ id: string }>(
    201,
    pilot,
    'POST',
    `/v1/academic-sessions/${sessionId}/course-offerings`,
    await staffToken(pilot, registrar),
    { body: { courseVersionId: EX101_V1, deliveryMode: 'async' } },
  );
  return offering.id;
}

/** The student's registration, as the registrar (or the student, with `me`) reads it. */
export interface Registration {
  readonly studentId: string;
  readonly courseEnrollments: readonly {
    readonly id: string;
    readonly courseOfferingId: string;
    readonly status: string;
  }[];
}

/** The registrar registers the student in the offering (CMS-SIS-03). */
export async function registerCourse(
  pilot: PilotApp,
  registrar: PilotStaff,
  record: OwnRecord,
  courseOfferingId: string,
): Promise<Registration> {
  return expectCall<Registration>(
    201,
    pilot,
    'POST',
    `/v1/students/${record.studentId}/course-enrollments`,
    await staffToken(pilot, registrar),
    { body: { programEnrollmentId: record.enrollments[0]!.id, courseOfferingId } },
  );
}

/** The student asks for an enrolment letter for a visa (CMS-SIS-06); returns its id. */
export async function requestLetter(
  pilot: PilotApp,
  student: PilotApplicant,
  record: OwnRecord,
): Promise<string> {
  const letter = await expectCall<{ id: string; status: string }>(
    201,
    pilot,
    'POST',
    '/v1/students/me/enrolment-letters',
    await tokenOf(pilot, student),
    { body: { programEnrollmentId: record.enrollments[0]!.id, purpose: 'visa' } },
  );
  return letter.id;
}

/** The registrar approves the letter with a fresh step-up; the server generates its PDF. */
export async function approveLetter(
  pilot: PilotApp,
  registrar: PilotStaff,
  letterId: string,
): Promise<{ status: string }> {
  return expectCall(
    200,
    pilot,
    'POST',
    `/v1/enrolment-letters/${letterId}/approve`,
    await staffToken(pilot, registrar),
    { body: { rowVersion: 1 } },
  );
}

/** Runs the worker's checks on the letter's generated file (HQ keeps the letters). */
export async function checkLetterFile(pilot: PilotApp, letterId: string): Promise<void> {
  const rows = await ownerRows<{ id: string }>(
    pilot,
    ['sis.enrolment_letters', 'core.files'],
    `SELECT f.id::text FROM sis.enrolment_letters l
       JOIN core.files f ON f.tenant_id = $2 AND f.id = l.file_id WHERE l.id = $1`,
    [letterId, HQ_TENANT_ID],
  );
  await pilot.verifyFile(HQ_TENANT_ID, rows[0]!.id);
}
