import { FIXTURE_PROGRAM_VERSION } from './platform/db/testing/catalog-fixtures.js';
import {
  admittedStudent,
  draftApplication,
  registerApplicant,
  tokenOf,
  type PilotApplicant,
} from './testing/cms-pilot/pilot-admissions.js';
import { startPilotApp, type PilotApp } from './testing/cms-pilot/pilot-app.js';
import { call } from './testing/cms-pilot/pilot-people.js';
import {
  approveLetter,
  checkLetterFile,
  offerCourse,
  openRegistration,
  ownRecord,
  registerCourse,
  requestLetter,
  type OwnRecord,
  type Registration,
} from './testing/cms-pilot/pilot-records.js';
import { pilotWorld, suspendFranchise, type PilotWorld } from './testing/cms-pilot/pilot-world.js';

// The CMS pilot journey, phase 2: the student's records over the API
// (Milestone 1 task 68; SRS §20 CMS pilot path; CMS-SIS-01..03, CMS-SIS-06,
// FMS-08, REG-06). A student admitted through the API (phase 1's helpers)
// reads their own record, is registered in a course under the session's
// deadlines and gets an enrolment letter; then the denial drill: the
// franchise is suspended, new applications stop and the student keeps their
// record. The tests run in order and share the journey.

const DB = 'scratch_cms_pilot_records';

let pilot: PilotApp;
let world: PilotWorld;
let student: PilotApplicant;
let record: OwnRecord;
let letterId: string;

/** The step: lets the student read their own record and nobody else read it (CMS-SIS-01) */
async function readsOwnRecord(): Promise<void> {
  record = await ownRecord(pilot, student);
  expect(record.studentId).toBe(student.personId);
  const other = (await admittedStudent(pilot, world, 'records-b')).applicant;
  const otherToken = await tokenOf(pilot, other);
  expect((await ownRecord(pilot, other)).studentId).toBe(other.personId);
  const probe = await call(
    pilot,
    'GET',
    `/v1/students/${student.personId}/academic-history`,
    otherToken,
  );
  // Another student asking for this record by id gets 404: the API never
  // confirms that someone else's record exists (TEN-01, API-2).
  expect(probe).toMatchObject({ status: 404, body: { code: 'not_found' } });
}

/** The step: keeps the programme version of the intake on the enrollment (CMS-SIS-02) */
function keepsProgrammeVersion(): void {
  expect(record.enrollments.map((enrollment) => enrollment.program.programVersionId)).toEqual([
    FIXTURE_PROGRAM_VERSION,
  ]);
}

/** The step: registers the student in a course under the session deadlines, once (CMS-SIS-03) */
async function registersCourseOnce(): Promise<void> {
  await openRegistration(pilot, world.hq.registrar, world.sessionId);
  const offeringId = await offerCourse(pilot, world.hq.registrar, world.sessionId);
  const registration = await registerCourse(pilot, world.hq.registrar, record, offeringId);
  expect(registration.courseEnrollments.map((enrollment) => enrollment.courseOfferingId)).toEqual([
    offeringId,
  ]);
  await expect(registerCourse(pilot, world.hq.registrar, record, offeringId)).rejects.toThrow(
    /expected 201, got 409/,
  );
  const own = await call<Registration>(
    pilot,
    'GET',
    '/v1/students/me/registration',
    await tokenOf(pilot, student),
  );
  expect(own.status).toBe(200);
  expect(own.body.courseEnrollments).toHaveLength(1);
}

/** The step: issues an enrolment letter the registrar approved, downloadable once checked (CMS-SIS-06) */
async function issuesEnrolmentLetter(): Promise<void> {
  letterId = await requestLetter(pilot, student, record);
  const download = `/v1/students/me/enrolment-letters/${letterId}/download`;
  const token = await tokenOf(pilot, student);
  // A requested letter has no file yet: nothing to download.
  expect((await call(pilot, 'GET', download, token)).status).toBe(404);

  expect((await approveLetter(pilot, world.hq.registrar, letterId)).status).toBe('issued');
  const notChecked = await call(pilot, 'GET', download, token);
  expect(notChecked).toMatchObject({ status: 409, body: { code: 'sis.letter_file_not_ready' } });

  await checkLetterFile(pilot, letterId);
  const link = await call<{ url: string; expiresAt: string }>(pilot, 'GET', download, token);
  expect(link.status).toBe(200);
  expect(link.body.url).toMatch(/^https:\/\/files\.example\.com\//);
}

/** The step: stops new applications when the franchise is suspended; the student keeps their record (FMS-08, REG-06) */
async function protectsStudentsOfSuspendedFranchise(): Promise<void> {
  await suspendFranchise(pilot, world.hq, world.franchise);
  const late = await registerApplicant(pilot, 'records-late');
  const draft = await draftApplication(pilot, await tokenOf(pilot, late), world.catalogEntryId);
  expect(draft).toMatchObject({ status: 409, body: { code: 'admissions.franchise_not_open' } });

  expect((await ownRecord(pilot, student)).studentId).toBe(student.personId);
  const registration = await call<Registration>(
    pilot,
    'GET',
    '/v1/students/me/registration',
    await tokenOf(pilot, student),
  );
  expect(registration.status).toBe(200);
  expect(registration.body.courseEnrollments).toHaveLength(1);
}

describe('CMS pilot journey: student records (M1-68)', () => {
  beforeAll(async () => {
    pilot = await startPilotApp(DB);
    world = await pilotWorld(pilot);
    student = (await admittedStudent(pilot, world, 'records-a')).applicant;
  }, 300_000);

  afterAll(async () => {
    await pilot?.close();
  });

  it('lets the student read their own record and nobody else read it (CMS-SIS-01)', readsOwnRecord);

  it(
    'keeps the programme version of the intake on the enrollment (CMS-SIS-02)',
    keepsProgrammeVersion,
  );

  it(
    'registers the student in a course under the session deadlines, once (CMS-SIS-03)',
    registersCourseOnce,
  );

  it(
    'issues an enrolment letter the registrar approved, downloadable once checked (CMS-SIS-06)',
    issuesEnrolmentLetter,
  );

  it(
    'stops new applications when the franchise is suspended; the student keeps their record (FMS-08, REG-06)',
    protectsStudentsOfSuspendedFranchise,
  );
});
