import { randomUUID } from 'node:crypto';
import type { TenantStatus } from '@ivu/contracts';
import { HttpException } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import {
  HQ_TENANT_ID,
  MIGRATOR_ROLE,
  idempotencyRequestHash,
  loadCallerAccess,
  withTransactionContext,
  type DatabaseClients,
  type IdempotencyRequest,
} from '../../../platform/index.js';
import { signedAgreementFor } from '../../../platform/db/testing/agreement-fixtures.js';
import { checkStudentScopeIsolation } from '../../../platform/db/testing/cross-tenant-kit.js';
import {
  asOwnerRole,
  bootstrapGrant,
  createNetworkTenant,
  fakeEmail,
  registerFakePerson,
  seedOperator,
  staffContext,
  type FakePerson,
  type SeededOperator,
} from '../../../platform/db/testing/identity-fixtures.js';
import { lifecycleReadyFor } from '../../../platform/db/testing/onboarding-fixtures.js';
import { connect, createTestClients } from '../../../platform/db/testing/test-database.js';
import { LocalKeyStore } from '../../../platform/key-store/testing/local-key-store.js';
import { transitionRule } from '../../tenancy/index.js';
import {
  addCourseEnrollment,
  approveEnrollmentOverride,
  countCurrentEnrollments,
  deferCourseEnrollment,
  endCourseEnrollment,
  expireWaitlistOffers,
  joinWaitlist,
  placeHold,
  readOwnRegistration,
  readStudentRegistration,
  recordExternalCredits,
  releaseHold,
  syncExternalCredits,
  withdrawWaitlistEntry,
  type RegistrarWrite,
} from './application/course-registration.js';
import {
  addOwnCourseEnrollment,
  endOwnCourseEnrollment,
  joinOwnWaitlist,
  leaveOwnWaitlist,
} from './application/own-course-registration.js';

// Course registration against the migrated database (Milestone 1 task 29
// "Done when"; CMS-SIS-03, OPS-06, FINF-07, FMS-08, REG-06; migrations
// 20261230400000 to 20261230400500): an unmet prerequisite is refused and
// an approved override is kept; a drop after the deadline is refused; a
// duplicate active enrollment is refused; add, drop, withdraw, defer,
// repeat and the waitlist follow the session's key dates; holds never block
// anything; a franchise reads only the course enrollments it delivered; a
// suspended franchise's student still reads their registration.
//
// The academic structure and the student records are set up as their
// owners (the migrator for the kind G structure, fn_sis_enrollment and
// fn_sis_links for the record), as the earlier tasks' definers would leave
// them. Every person and value is fake.

const DB = 'scratch_course_registration';
const PROGRAM_VERSION = '019b2a01-0000-7000-8000-000000000412';
/** EX101 v1 (no requisites) and EX102 v1 (needs EX101 with D or better). */
const EX101_V1 = '019b2a01-0000-7000-8000-000000000302';
const EX102_V1 = '019b2a01-0000-7000-8000-000000000312';
const EX101 = '019b2a01-0000-7000-8000-000000000301';
const DAY = 24 * 60 * 60 * 1000;

function daysFromNow(days: number): string {
  return new Date(Date.now() + days * DAY).toISOString();
}

function dateFromNow(days: number): string {
  return daysFromNow(days).slice(0, 10);
}

function idem(route: string, body: unknown = {}): IdempotencyRequest {
  return {
    key: `test-${randomUUID()}`,
    route,
    requestHash: idempotencyRequestHash({ method: route.split(' ')[0]!, route, body }),
  };
}

async function problemOf(call: Promise<unknown>): Promise<{ status: number; code: unknown }> {
  try {
    await call;
  } catch (error) {
    if (error instanceof HttpException) {
      const body = error.getResponse() as { code?: unknown };
      return { status: error.getStatus(), code: body.code };
    }
    throw error;
  }
  throw new Error('expected the call to fail');
}

const ADD = 'POST /v1/students/:studentId/course-enrollments';
const DROP = 'POST /v1/students/:studentId/course-enrollments/:courseEnrollmentId/drop';
const WITHDRAW = 'POST /v1/students/:studentId/course-enrollments/:courseEnrollmentId/withdrawal';
const DEFER = 'POST /v1/students/:studentId/course-enrollments/:courseEnrollmentId/deferral';
const OVERRIDE = 'POST /v1/students/:studentId/enrollment-overrides';
const WAITLIST = 'POST /v1/students/:studentId/waitlist-entries';
const WAITLIST_WITHDRAW =
  'POST /v1/students/:studentId/waitlist-entries/:waitlistEntryId/withdrawal';
const HOLD = 'POST /v1/students/:studentId/holds';
const RELEASE = 'POST /v1/students/:studentId/holds/:holdId/release';

interface Student {
  readonly studentId: string;
  readonly programEnrollmentId: string;
  readonly applicationId: string;
}

describe('course registration (M1-29, CMS-SIS-03)', () => {
  const keyStore = new LocalKeyStore({ nodeEnv: 'test' });
  let api: DatabaseClients;
  let worker: DatabaseClients;
  let seeded: SeededOperator;
  let registrar: FakePerson;
  let privacyOfficer: FakePerson;
  let directorB: FakePerson;
  let directorC: FakePerson;
  let franchiseA: string;
  let franchiseB: string;
  let intakeId: string;
  /** Sessions: S0 (its deadlines move into the past), S1 now, S2 later, S3 now (a full offering). */
  const sessions: Record<'s0' | 's1' | 's2' | 's3' | 's4', string> = {
    s0: '',
    s1: '',
    s2: '',
    s3: '',
    s4: '',
  };
  const offerings: Record<string, string> = {};
  let tenantCounter = 0;

  async function asMigrator<T>(
    work: (client: Awaited<ReturnType<typeof connect>>) => Promise<T>,
  ): Promise<T> {
    const client = await connect(MIGRATOR_ROLE, DB);
    try {
      await client.query('BEGIN');
      const result = await work(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      await client.end();
    }
  }

  /** As a NOLOGIN definer owner (test-only, like the bootstrap runbook). */
  function asDefinerOwner<T>(
    role: 'fn_sis_enrollment' | 'fn_sis_links',
    work: (client: Awaited<ReturnType<typeof connect>>) => Promise<T>,
  ): Promise<T> {
    return asMigrator(async (client) => {
      await client.query(`SET LOCAL ROLE ${role}`);
      return work(client);
    });
  }

  async function hqHolder(roleCode: string): Promise<FakePerson> {
    const person = await registerFakePerson(api, keyStore, fakeEmail('hq-holder'));
    const membershipId = randomUUID();
    await asOwnerRole(DB, 'fn_core_memberships', (client) =>
      client.query(
        `INSERT INTO core.memberships (tenant_id, id, person_id, kind, origin, valid_from)
         VALUES ($1, $2, $3, 'staff', 'seed', now())`,
        [HQ_TENANT_ID, membershipId, person.personId],
      ),
    );
    await bootstrapGrant(DB, {
      tenantId: HQ_TENANT_ID,
      membershipId,
      roleCode,
      requestedBy: seeded.runbookA.personId,
      approvedBy: seeded.runbookB.personId,
      ...(roleCode === 'franchise_director' ? { secondApprovedBy: privacyOfficer.personId } : {}),
    });
    return person;
  }

  async function writeOf(person: FakePerson, route: string, body: unknown = {}) {
    const access = await loadCallerAccess(api.writer, person.personId);
    return {
      caller: { personId: person.personId, tenantIds: access.tenantIds },
      idempotency: idem(route, body),
    } satisfies RegistrarWrite;
  }

  async function newFranchise(): Promise<string> {
    tenantCounter += 1;
    const tenantId = await createNetworkTenant(
      DB,
      'franchise',
      HQ_TENANT_ID,
      `Example Franchise ${tenantCounter}`,
    );
    await signedAgreementFor(DB, tenantId, {
      programVersionIds: [PROGRAM_VERSION],
      countries: ['XA'],
      exclusivity: 'non_exclusive',
    });
    await lifecycleReadyFor(DB, tenantId);
    let from: TenantStatus = 'approved';
    for (const step of ['contracted', 'onboarding', 'active'] as const) {
      await setStatus(tenantId, from, step);
      from = step;
    }
    return tenantId;
  }

  async function setStatus(tenantId: string, from: TenantStatus, to: TenantStatus) {
    const accessC = await loadCallerAccess(api.writer, directorC.personId);
    const { rows } = await withTransactionContext(
      api.writer,
      staffContext(directorC.personId, accessC.tenantIds),
      (tx) =>
        tx.execute<{ id: string }>(
          sql`SELECT core.set_tenant_status(${tenantId}::uuid, ${to}, 'setup_step',
                                            'Example reason text')::text AS id`,
        ),
    );
    if (transitionRule(from, to)?.approval === 'two_person') {
      const accessB = await loadCallerAccess(api.writer, directorB.personId);
      await withTransactionContext(
        api.writer,
        staffContext(directorB.personId, accessB.tenantIds),
        (tx) => tx.execute(sql`SELECT core.approve_tenant_status_change(${rows[0]!.id}::uuid)`),
      );
    }
  }

  /** A student with an active program enrollment made through `tenantId`, and its link. */
  async function newStudent(tenantId: string, studentId: string = randomUUID()): Promise<Student> {
    const applicationId = randomUUID();
    const number = `S${String(Math.floor(Math.random() * 1e9)).padStart(9, '0')}`;
    const programEnrollmentId = await asDefinerOwner('fn_sis_enrollment', async (client) => {
      // One record per person: a second program enrollment reuses it.
      await client.query(
        'INSERT INTO sis.students (student_id, student_number) VALUES ($1, $2) ON CONFLICT (student_id) DO NOTHING',
        [studentId, number],
      );
      const { rows } = await client.query<{ id: string }>(
        `INSERT INTO sis.program_enrollments (student_id, program_version_id, intake_id,
                                              enrolled_via_tenant_id, application_id,
                                              program_authorization_id, started_on)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id::text`,
        [
          studentId,
          PROGRAM_VERSION,
          intakeId,
          tenantId,
          applicationId,
          randomUUID(),
          dateFromNow(-5),
        ],
      );
      return rows[0]!.id;
    });
    await asDefinerOwner('fn_sis_links', (client) =>
      client.query(
        `INSERT INTO sis.student_tenant_links (student_id, tenant_id, valid_from, reason,
                                               source_type, source_id)
         VALUES ($1, $2, now() - interval '1 day', 'delivering', 'program_enrollment', $3)`,
        [studentId, tenantId, programEnrollmentId],
      ),
    );
    return { studentId, programEnrollmentId, applicationId };
  }

  async function add(
    student: Student,
    offering: string,
    extra: { waitlistEntryId?: string; programEnrollmentId?: string } = {},
  ) {
    const body = {
      programEnrollmentId: extra.programEnrollmentId ?? student.programEnrollmentId,
      courseOfferingId: offering,
      ...(extra.waitlistEntryId === undefined ? {} : { waitlistEntryId: extra.waitlistEntryId }),
    };
    return addCourseEnrollment(
      api.writer,
      await writeOf(registrar, ADD, body),
      student.studentId,
      body,
    );
  }

  async function setDate(session: string, kind: string, at: string) {
    await asMigrator((client) =>
      client.query(
        `INSERT INTO sis.session_dates (session_id, kind, at, created_by, updated_by)
         VALUES ($1, $2, $3, $4, $4)
         ON CONFLICT (session_id, kind) DO UPDATE SET at = EXCLUDED.at`,
        [session, kind, at, registrar.personId],
      ),
    );
  }

  beforeAll(async () => {
    api = createTestClients('app_api', DB);
    worker = createTestClients('app_worker', DB);
    seeded = await seedOperator(DB, api, keyStore);
    privacyOfficer = await hqHolder('privacy_officer');
    directorB = await hqHolder('franchise_director');
    directorC = await hqHolder('franchise_director');
    registrar = await hqHolder('registrar');
    franchiseA = await newFranchise();
    franchiseB = await newFranchise();

    // The academic structure, as its owner (kind G; the guard admits the owner).
    await asMigrator(async (client) => {
      const by = registrar.personId;
      const { rows: calendar } = await client.query<{ id: string }>(
        `INSERT INTO sis.academic_calendars (code, name, created_by, updated_by)
         VALUES ('EX-CAL-29', 'Example calendar (task 29)', $1, $1) RETURNING id::text`,
        [by],
      );
      const spans: Record<keyof typeof sessions, [number, number]> = {
        s0: [-20, 60],
        s1: [-5, 90],
        s2: [100, 200],
        s3: [-5, 91],
        s4: [120, 220],
      };
      for (const [key, [from, to]] of Object.entries(spans) as [
        keyof typeof sessions,
        [number, number],
      ][]) {
        const { rows } = await client.query<{ id: string }>(
          `INSERT INTO sis.academic_sessions (calendar_id, session_type, code, name, starts_on,
                                              ends_on, timezone, created_by, updated_by)
           VALUES ($1, 'term', $2, $3, $4, $5, 'UTC', $6, $6) RETURNING id::text`,
          [
            calendar[0]!.id,
            `T29-${key.toUpperCase()}`,
            `Example term ${key}`,
            dateFromNow(from),
            dateFromNow(to),
            by,
          ],
        );
        sessions[key] = rows[0]!.id;
      }
      const { rows: intake } = await client.query<{ id: string }>(
        `INSERT INTO sis.intakes (program_version_id, session_id, application_deadline,
                                  created_by, updated_by)
         VALUES ($1, $2, $3, $4, $4) RETURNING id::text`,
        [PROGRAM_VERSION, sessions.s1, daysFromNow(-6), by],
      );
      intakeId = intake[0]!.id;
      const offer = async (
        name: string,
        version: string,
        session: string,
        capacity: number | null,
      ) => {
        const { rows } = await client.query<{ id: string }>(
          `INSERT INTO sis.course_offerings (course_version_id, session_id, delivery_mode,
                                             capacity, created_by, updated_by)
           VALUES ($1, $2, 'async', $3, $4, $4) RETURNING id::text`,
          [version, session, capacity, by],
        );
        offerings[name] = rows[0]!.id;
      };
      await offer('ex101s0', EX101_V1, sessions.s0, null);
      await offer('ex101s1', EX101_V1, sessions.s1, null);
      await offer('ex102s1', EX102_V1, sessions.s1, null);
      await offer('ex101s2', EX101_V1, sessions.s2, null);
      await offer('ex102s2', EX102_V1, sessions.s2, null);
      await offer('ex101s3', EX101_V1, sessions.s3, 1);
      await offer('ex101s4', EX101_V1, sessions.s4, 1);
    });
    for (const key of ['s0', 's1', 's3'] as const) {
      await setDate(sessions[key], 'registration_open', daysFromNow(-10));
      await setDate(sessions[key], 'add_deadline', daysFromNow(10));
      await setDate(sessions[key], 'drop_deadline', daysFromNow(20));
      await setDate(sessions[key], 'census', daysFromNow(25));
      await setDate(sessions[key], 'last_withdrawal', daysFromNow(40));
    }
    await setDate(sessions.s2, 'registration_open', daysFromNow(-10));
    await setDate(sessions.s2, 'add_deadline', daysFromNow(110));
    await setDate(sessions.s2, 'drop_deadline', daysFromNow(115));
    await setDate(sessions.s2, 'last_withdrawal', daysFromNow(150));
    await setDate(sessions.s4, 'registration_open', daysFromNow(-10));
    await setDate(sessions.s4, 'add_deadline', daysFromNow(130));
    await setDate(sessions.s4, 'drop_deadline', daysFromNow(135));
    await setDate(sessions.s4, 'last_withdrawal', daysFromNow(170));
  }, 180_000);

  afterAll(async () => {
    await api.close();
    await worker.close();
  });

  describe('add, duplicates and prerequisites (Done when)', () => {
    let student: Student;

    beforeAll(async () => {
      student = await newStudent(franchiseA);
    });

    it('adds a first attempt, once per key, and refuses a duplicate active enrollment', async () => {
      const added = await add(student, offerings.ex101s1!);
      const row = added.value.courseEnrollments[0]!;
      expect(row).toMatchObject({
        courseId: EX101,
        courseCode: 'EX101',
        status: 'enrolled',
        attemptNo: 1,
        repeatCode: 'first',
        requisitesOverrideId: null,
      });
      expect(await problemOf(add(student, offerings.ex101s1!))).toEqual({
        status: 409,
        code: 'sis.course_enrollment_duplicate',
      });
      // The same course in another offering of the same program enrollment too.
      expect(await problemOf(add(student, offerings.ex101s3!))).toEqual({
        status: 409,
        code: 'sis.course_enrollment_duplicate',
      });
      // A retried request (same key) answers again without a second row.
      const body = {
        programEnrollmentId: student.programEnrollmentId,
        courseOfferingId: offerings.ex101s2!,
      };
      const write = await writeOf(registrar, ADD, body);
      const other = await newStudent(franchiseA);
      const otherBody = { ...body, programEnrollmentId: other.programEnrollmentId };
      const otherWrite = { ...write, idempotency: idem(ADD, otherBody) };
      const first = await addCourseEnrollment(api.writer, otherWrite, other.studentId, otherBody);
      const replay = await addCourseEnrollment(api.writer, otherWrite, other.studentId, otherBody);

      expect(replay.outcome.replayed).toBe(true);
      expect(replay.value.courseEnrollments).toEqual(first.value.courseEnrollments);
      expect(replay.value.courseEnrollments).toHaveLength(1);
      // The gate never runs for a replay: the program enrollment ending
      // meanwhile does not turn the stored answer into a refusal.
      await asMigrator(async (client) => {
        await client.query('ALTER TABLE sis.program_enrollments NO FORCE ROW LEVEL SECURITY');
        await client.query(
          `UPDATE sis.program_enrollments SET status = 'withdrawn' WHERE id = $1`,
          [other.programEnrollmentId],
        );
        await client.query('ALTER TABLE sis.program_enrollments FORCE ROW LEVEL SECURITY');
      });
      const late = await addCourseEnrollment(api.writer, otherWrite, other.studentId, otherBody);
      expect(late.outcome.replayed).toBe(true);
      // A new key is refused by the gate.
      expect(
        await problemOf(
          addCourseEnrollment(
            api.writer,
            { ...otherWrite, idempotency: idem(ADD, otherBody) },
            other.studentId,
            otherBody,
          ),
        ),
      ).toEqual({ status: 409, code: 'compliance.not_continuing_student' });
    });

    it('refuses an unmet prerequisite and keeps the approved override (CMS-SIS-03)', async () => {
      expect(await problemOf(add(student, offerings.ex102s1!))).toEqual({
        status: 422,
        code: 'sis.requisites_not_met',
      });
      const body = {
        programEnrollmentId: student.programEnrollmentId,
        courseOfferingId: offerings.ex102s1!,
        kind: 'requisites' as const,
        reasonCode: 'prior_learning_evidenced' as const,
      };
      const approved = await approveEnrollmentOverride(
        api.writer,
        await writeOf(registrar, OVERRIDE, body),
        student.studentId,
        body,
      );
      const override = approved.value.overrides[0]!;
      expect(override).toMatchObject({
        kind: 'requisites',
        reasonCode: 'prior_learning_evidenced',
        approvedBy: registrar.personId,
      });
      // The student sees the override, never the approving staff member's id.
      const ownView = await readOwnRegistration(api.reader, student.studentId);
      expect(ownView!.overrides[0]!.approvedBy).toBeNull();
      const added = await add(student, offerings.ex102s1!);
      const row = added.value.courseEnrollments.find((r) => r.courseCode === 'EX102')!;
      expect(row.requisitesOverrideId).toBe(override.id);
      // The override is kept for good: append-only for every role, the
      // table owner too (RLS lifted here so the trigger is what refuses).
      const failure = await asMigrator(async (client) => {
        await client.query('ALTER TABLE sis.enrollment_overrides NO FORCE ROW LEVEL SECURITY');
        await client.query('UPDATE sis.enrollment_overrides SET reason_code = $1 WHERE id = $2', [
          'administrative_error',
          override.id,
        ]);
        return 'updated';
      }).catch((error: Error) => error.message);
      expect(failure).not.toBe('updated');
      // A second approval of the same override is refused.
      expect(
        await problemOf(
          approveEnrollmentOverride(
            api.writer,
            await writeOf(registrar, OVERRIDE, body),
            student.studentId,
            body,
          ),
        ),
      ).toEqual({ status: 409, code: 'sis.override_exists' });
    });

    it('refuses anyone but the HQ registrar, and a path that names another student', async () => {
      const other = await newStudent(franchiseA);
      const body = {
        programEnrollmentId: other.programEnrollmentId,
        courseOfferingId: offerings.ex101s1!,
      };
      // The HQ staff administrator holds no sis.record.manage.
      const operator = { ...seeded.operator };
      expect(
        await problemOf(
          addCourseEnrollment(
            api.writer,
            await writeOf(operator, ADD, body),
            other.studentId,
            body,
          ),
        ),
      ).toMatchObject({ status: 409, code: 'compliance.not_continuing_student' });
      // The program enrollment of another student under this path: the gate refuses.
      expect(
        await problemOf(
          addCourseEnrollment(
            api.writer,
            await writeOf(registrar, ADD, body),
            student.studentId,
            body,
          ),
        ),
      ).toEqual({ status: 409, code: 'compliance.not_continuing_student' });
      // The definer itself refuses a caller without the code (D3).
      const access = await loadCallerAccess(api.writer, seeded.operator.personId);
      const denied = await withTransactionContext(
        api.writer,
        staffContext(seeded.operator.personId, access.tenantIds),
        (tx) =>
          tx.execute(
            sql`SELECT sis.add_course_enrollment(${other.programEnrollmentId}::uuid,
                                                 ${offerings.ex101s1!}::uuid, NULL, NULL, NULL)`,
          ),
      ).catch((error: Error) => (error.cause as Error | undefined)?.message ?? error.message);
      expect(String(denied)).toContain('sis.permission_denied');
      // A drop through another student's path is 404.
      const registration = await readStudentRegistration(
        api.reader,
        await writeOf(registrar, ADD),
        student.studentId,
      );
      const enrollmentId = registration!.courseEnrollments[0]!.id;
      expect(
        await problemOf(
          endCourseEnrollment(
            api.writer,
            await writeOf(registrar, DROP, { reasonCode: 'student_request' }),
            other.studentId,
            enrollmentId,
            'drop',
            'student_request',
          ),
        ),
      ).toMatchObject({ status: 404 });
    });
  });

  describe('drop, withdraw and repeat under the session deadlines', () => {
    it('refuses a drop after the drop deadline, withdraws, and counts a repeat (Done when)', async () => {
      const student = await newStudent(franchiseA);
      const added = await add(student, offerings.ex101s0!);
      const id = added.value.courseEnrollments[0]!.id;
      // The deadline passes.
      await setDate(sessions.s0, 'add_deadline', daysFromNow(-3));
      await setDate(sessions.s0, 'drop_deadline', daysFromNow(-1));
      const change = { reasonCode: 'student_request' as const };
      expect(
        await problemOf(
          endCourseEnrollment(
            api.writer,
            await writeOf(registrar, DROP, change),
            student.studentId,
            id,
            'drop',
            'student_request',
          ),
        ),
      ).toEqual({ status: 409, code: 'sis.drop_deadline_passed' });
      // A late add in that session is refused too.
      const late = await newStudent(franchiseA);
      expect(await problemOf(add(late, offerings.ex101s0!))).toEqual({
        status: 409,
        code: 'sis.add_deadline_passed',
      });
      const withdrawn = await endCourseEnrollment(
        api.writer,
        await writeOf(registrar, WITHDRAW, change),
        student.studentId,
        id,
        'withdraw',
        'student_request',
      );
      expect(withdrawn.value.courseEnrollments[0]).toMatchObject({ status: 'withdrawn' });
      expect(withdrawn.value.courseEnrollments[0]!.endedAt).not.toBeNull();
      // The withdrawn attempt counts: the next one is a repeat (attempt 2).
      const repeated = await add(student, offerings.ex101s1!);
      expect(repeated.value.courseEnrollments[1]).toMatchObject({
        attemptNo: 2,
        repeatCode: 'repeat',
        status: 'enrolled',
      });
      // A withdrawal is not reopened.
      expect(
        await problemOf(
          endCourseEnrollment(
            api.writer,
            await writeOf(registrar, WITHDRAW, change),
            student.studentId,
            id,
            'withdraw',
            'student_request',
          ),
        ),
      ).toEqual({ status: 409, code: 'sis.course_enrollment_not_active' });
    });

    it('drops before the deadline without counting an attempt, and refuses an early withdrawal', async () => {
      const student = await newStudent(franchiseA);
      const added = await add(student, offerings.ex101s1!);
      const id = added.value.courseEnrollments[0]!.id;
      const change = { reasonCode: 'medical' as const };
      expect(
        await problemOf(
          endCourseEnrollment(
            api.writer,
            await writeOf(registrar, WITHDRAW, change),
            student.studentId,
            id,
            'withdraw',
            'medical',
          ),
        ),
      ).toEqual({ status: 409, code: 'sis.withdrawal_before_drop_deadline' });
      const dropped = await endCourseEnrollment(
        api.writer,
        await writeOf(registrar, DROP, change),
        student.studentId,
        id,
        'drop',
        'medical',
      );
      expect(dropped.value.courseEnrollments[0]).toMatchObject({ status: 'dropped' });
      // A dropped attempt is none: the course is added again as attempt 1.
      const again = await add(student, offerings.ex101s1!);
      expect(again.value.courseEnrollments[1]).toMatchObject({ attemptNo: 1, repeatCode: 'first' });
    });

    it('defers into a later offering of the same course, keeping the attempt', async () => {
      const student = await newStudent(franchiseA);
      const added = await add(student, offerings.ex101s1!);
      const id = added.value.courseEnrollments[0]!.id;
      const invalid = {
        targetOfferingId: offerings.ex102s1!,
        reasonCode: 'personal_circumstances' as const,
      };
      expect(
        await problemOf(
          deferCourseEnrollment(
            api.writer,
            await writeOf(registrar, DEFER, invalid),
            student.studentId,
            id,
            invalid,
          ),
        ),
      ).toEqual({ status: 422, code: 'sis.deferral_target_invalid' });
      const body = {
        targetOfferingId: offerings.ex101s2!,
        reasonCode: 'personal_circumstances' as const,
      };
      const deferred = await deferCourseEnrollment(
        api.writer,
        await writeOf(registrar, DEFER, body),
        student.studentId,
        id,
        body,
      );
      const [old, later] = deferred.value.courseEnrollments;
      expect(old).toMatchObject({ status: 'deferred', deferredToId: later!.id });
      expect(later).toMatchObject({
        status: 'enrolled',
        courseOfferingId: offerings.ex101s2,
        attemptNo: 1,
      });
    });
  });

  describe('the waitlist of a full offering', () => {
    it('queues, offers a freed seat to the next in line, holds it, and expires places after the add deadline', async () => {
      const [first, second, third] = [
        await newStudent(franchiseA),
        await newStudent(franchiseA),
        await newStudent(franchiseA),
      ];
      const seat = await add(first, offerings.ex101s3!);
      expect(await problemOf(add(second, offerings.ex101s3!))).toEqual({
        status: 409,
        code: 'sis.offering_full',
      });
      const join = (student: Student) => {
        const body = {
          programEnrollmentId: student.programEnrollmentId,
          courseOfferingId: offerings.ex101s3!,
        };
        return writeOf(registrar, WAITLIST, body).then((write) =>
          joinWaitlist(api.writer, write, student.studentId, body),
        );
      };
      const waiting = await join(second);
      expect(waiting.value.waitlistEntries[0]).toMatchObject({ status: 'waiting', position: 1 });
      const thirdWaiting = await join(third);
      expect(thirdWaiting.value.waitlistEntries[0]).toMatchObject({
        status: 'waiting',
        position: 2,
      });
      // The seat is freed: the oldest entry is offered and the seat held for it.
      const change = { reasonCode: 'student_request' as const };
      await endCourseEnrollment(
        api.writer,
        await writeOf(registrar, DROP, change),
        first.studentId,
        seat.value.courseEnrollments[0]!.id,
        'drop',
        'student_request',
      );
      const offered = await readStudentRegistration(
        api.reader,
        await writeOf(registrar, ADD),
        second.studentId,
      );
      const entry = offered!.waitlistEntries[0]!;
      expect(entry.status).toBe('offered');
      expect(entry.offerExpiresAt).not.toBeNull();
      expect(await problemOf(add(third, offerings.ex101s3!))).toEqual({
        status: 409,
        code: 'sis.offering_full',
      });
      const taken = await add(second, offerings.ex101s3!, { waitlistEntryId: entry.id });
      expect(taken.value.courseEnrollments[0]).toMatchObject({ status: 'enrolled' });
      expect(taken.value.waitlistEntries[0]).toMatchObject({ status: 'accepted' });
      // The third student withdraws and joins again; after the add deadline
      // the worker expires the place.
      const thirdEntry = thirdWaiting.value.waitlistEntries[0]!.id;
      const withdrawn = await withdrawWaitlistEntry(
        api.writer,
        await writeOf(registrar, WAITLIST_WITHDRAW),
        third.studentId,
        thirdEntry,
      );
      expect(withdrawn.value.waitlistEntries[0]).toMatchObject({ status: 'withdrawn' });
      const rejoined = await join(third);
      const rejoinedId = rejoined.value.waitlistEntries[1]!.id;
      // A raised capacity frees a seat: it goes to the queue, never to a
      // direct add that jumps it; the worker's run offers it.
      await asMigrator((client) =>
        client.query('UPDATE sis.course_offerings SET capacity = 2 WHERE id = $1', [
          offerings.ex101s3!,
        ]),
      );
      const fourth = await newStudent(franchiseA);
      expect(await problemOf(add(fourth, offerings.ex101s3!))).toEqual({
        status: 409,
        code: 'sis.offering_full',
      });
      await expireWaitlistOffers(worker.writerPool);
      const queued = await readOwnRegistration(api.reader, third.studentId);
      expect(queued!.waitlistEntries[1]).toMatchObject({ id: rejoinedId, status: 'offered' });
      await add(third, offerings.ex101s3!, { waitlistEntryId: rejoinedId });
      // The fourth waits now; after the add deadline the worker expires it.
      await join(fourth);
      await setDate(sessions.s3, 'add_deadline', daysFromNow(-1));
      expect(await expireWaitlistOffers(worker.writerPool)).toBeGreaterThanOrEqual(1);
      const own = await readOwnRegistration(api.reader, fourth.studentId);
      expect(own!.waitlistEntries.map((row) => row.status)).toEqual(['expired']);
    });

    it('settles the other places of a course once the student is enrolled in it', async () => {
      const student = await newStudent(franchiseA);
      const holder = await newStudent(franchiseA);
      // ex101s2 is not capped: cap it for this test only.
      await asMigrator((client) =>
        client.query('UPDATE sis.course_offerings SET capacity = 1 WHERE id = $1', [
          offerings.ex101s2!,
        ]),
      );
      // Full now, whether or not earlier tests took its seat.
      await add(holder, offerings.ex101s2!).catch(() => undefined);
      const body = {
        programEnrollmentId: student.programEnrollmentId,
        courseOfferingId: offerings.ex101s2!,
      };
      const waiting = await joinWaitlist(
        api.writer,
        await writeOf(registrar, WAITLIST, body),
        student.studentId,
        body,
      );
      expect(waiting.value.waitlistEntries[0]).toMatchObject({ status: 'waiting' });
      // Enrolled in another offering of the course: the place is withdrawn.
      const added = await add(student, offerings.ex101s1!);
      expect(added.value.waitlistEntries[0]).toMatchObject({ status: 'withdrawn' });
      await asMigrator((client) =>
        client.query('UPDATE sis.course_offerings SET capacity = NULL WHERE id = $1', [
          offerings.ex101s2!,
        ]),
      );
    });
  });

  describe('holds never block (FINF-07)', () => {
    it('keeps the student reading and registering while a withholding hold is open', async () => {
      const student = await newStudent(franchiseA);
      const body = {
        holdType: 'registrar_transcript_withholding' as const,
        reasonCode: 'official_transcript_withheld' as const,
      };
      const placed = await placeHold(
        api.writer,
        await writeOf(registrar, HOLD, body),
        student.studentId,
        body,
      );
      const hold = placed.value.holds[0]!;
      expect(hold).toMatchObject({ withholdsOfficialTranscript: true, releasedAt: null });
      // Nothing reads the hold to refuse: the course is added and the
      // student reads their own registration with the hold on it.
      const added = await add(student, offerings.ex101s1!);
      expect(added.value.courseEnrollments[0]).toMatchObject({ status: 'enrolled' });
      const own = await readOwnRegistration(api.reader, student.studentId);
      expect(own!.holds).toHaveLength(1);
      expect(own!.courseEnrollments).toHaveLength(1);
      expect(
        await problemOf(
          placeHold(api.writer, await writeOf(registrar, HOLD, body), student.studentId, body),
        ),
      ).toEqual({ status: 409, code: 'sis.hold_exists' });
      const release = { reasonCode: 'resolved' as const };
      const released = await releaseHold(
        api.writer,
        await writeOf(registrar, RELEASE, release),
        student.studentId,
        hold.id,
        'resolved',
      );
      expect(released.value.holds[0]!.releasedAt).not.toBeNull();
      expect(
        await problemOf(
          releaseHold(
            api.writer,
            await writeOf(registrar, RELEASE, release),
            student.studentId,
            hold.id,
            'resolved',
          ),
        ),
      ).toEqual({ status: 409, code: 'sis.hold_not_open' });
    });
  });

  describe('scoped access (CMS-SIS-01, TEN-01, D4)', () => {
    let studentA: Student;
    let studentB: Student;

    beforeAll(async () => {
      studentA = await newStudent(franchiseA);
      studentB = await newStudent(franchiseB);
      await add(studentA, offerings.ex101s1!);
      await add(studentB, offerings.ex101s1!);
    });

    it('shows a student only their own registration', async () => {
      const own = await readOwnRegistration(api.reader, studentA.studentId);
      expect(own!.studentId).toBe(studentA.studentId);
      const denied = await problemOf(
        readStudentRegistration(
          api.reader,
          { caller: { personId: studentA.studentId, tenantIds: [] } },
          studentB.studentId,
        ),
      );
      expect(denied).toEqual({ status: 403, code: 'sis.permission_denied' });
    });

    it('keeps course enrollments inside the academic scope for every login role (student-scope kit)', async () => {
      expect(
        await checkStudentScopeIsolation({
          database: DB,
          table: 'sis.course_enrollments',
          franchise: {
            tenantIds: [franchiseA],
            linked: studentA.studentId,
            unlinked: [studentB.studentId],
          },
          self: { student: studentA.studentId, other: studentB.studentId },
          readers: ['app_api'],
          updateColumn: 'status',
          updateValue: sql`'dropped'`,
        }),
      ).toEqual([]);
    });

    it('never shows a franchise the holds or waitlist places of its students', async () => {
      const body = { holdType: 'finance_overdue' as const, reasonCode: 'balance_overdue' as const };
      await placeHold(api.writer, await writeOf(registrar, HOLD, body), studentA.studentId, body);
      const seen = await withTransactionContext(
        api.reader,
        { tenantIds: [franchiseA], personId: randomUUID(), scopeAll: false },
        async (tx) =>
          (
            await tx.execute<{ holds: number; enrollments: number }>(
              sql`SELECT (SELECT count(*)::int FROM sis.holds
                           WHERE student_id = ${studentA.studentId}::uuid) AS holds,
                         (SELECT count(*)::int FROM sis.course_enrollments
                           WHERE student_id = ${studentA.studentId}::uuid) AS enrollments`,
            )
          ).rows[0]!,
      );
      expect(seen).toEqual({ holds: 0, enrollments: 1 });
    });

    it("never shows a franchise the same student's courses delivered by another franchise", async () => {
      const atA = await newStudent(franchiseA);
      const atB = await newStudent(franchiseB, atA.studentId);
      await add(atA, offerings.ex101s1!);
      await add(atB, offerings.ex101s2!);
      const seenBy = async (tenantId: string) =>
        withTransactionContext(
          api.reader,
          { tenantIds: [tenantId], personId: randomUUID(), scopeAll: false },
          async (tx) =>
            (
              await tx.execute<{ offering: string; memberships: number }>(
                sql`SELECT e.course_offering_id::text AS offering,
                           (SELECT count(*)::int FROM sis.section_memberships m
                             WHERE m.student_id = e.student_id) AS memberships
                      FROM sis.course_enrollments e
                     WHERE e.student_id = ${atA.studentId}::uuid`,
              )
            ).rows.map((row) => row.offering),
        );
      expect(await seenBy(franchiseA)).toEqual([offerings.ex101s1]);
      expect(await seenBy(franchiseB)).toEqual([offerings.ex101s2]);
    });

    it("lets a suspended franchise's student read their registration (FMS-08, REG-06)", async () => {
      const franchiseS = await newFranchise();
      const student = await newStudent(franchiseS);
      await add(student, offerings.ex101s1!);
      await setStatus(franchiseS, 'active', 'suspended');
      const own = await readOwnRegistration(api.reader, student.studentId);
      expect(own!.courseEnrollments.map((row) => row.status)).toEqual(['enrolled']);
      // Continuing study is not a new enrollment: the next course still passes the gate.
      const body = {
        programEnrollmentId: student.programEnrollmentId,
        courseOfferingId: offerings.ex102s1!,
        kind: 'requisites' as const,
        reasonCode: 'academic_board_approval' as const,
      };
      await approveEnrollmentOverride(
        api.writer,
        await writeOf(registrar, OVERRIDE, body),
        student.studentId,
        body,
      );
      const next = await add(student, offerings.ex102s1!);
      expect(next.value.courseEnrollments).toHaveLength(2);
    });

    it("counts a franchise's active program enrollments for the funding re-check", async () => {
      const franchiseC = await newFranchise();
      expect(await countCurrentEnrollments(worker.writerPool, franchiseC)).toBe(0);
      await newStudent(franchiseC);
      await newStudent(franchiseC);
      expect(await countCurrentEnrollments(worker.writerPool, franchiseC)).toBe(2);
    });
  });

  describe('a registrar never acts on their own record (security review)', () => {
    it("refuses an override, a hold and a course step on the caller's own record", async () => {
      // The registrar is also a student (one person may be both).
      const own = await newStudent(franchiseA, registrar.personId);
      const access = await loadCallerAccess(api.writer, registrar.personId);
      for (const query of [
        sql`SELECT sis.place_hold(${registrar.personId}::uuid, 'documents_outstanding',
                                  'documents_missing', NULL)`,
        sql`SELECT sis.approve_enrollment_override(${own.programEnrollmentId}::uuid,
                 ${offerings.ex102s1!}::uuid, 'requisites', 'academic_board_approval', NULL)`,
        sql`SELECT sis.add_course_enrollment(${own.programEnrollmentId}::uuid,
                 ${offerings.ex101s1!}::uuid, NULL, NULL, NULL)`,
      ]) {
        const answer = await withTransactionContext(
          api.writer,
          staffContext(registrar.personId, access.tenantIds),
          (tx) => tx.execute(query),
        ).then(
          () => 'done',
          (error: Error) => (error.cause as Error | undefined)?.message ?? error.message,
        );
        expect(answer).toContain('sis.self_approval');
      }
      // The route answers the fixed code.
      const body = {
        holdType: 'documents_outstanding' as const,
        reasonCode: 'documents_missing' as const,
      };
      expect(
        await problemOf(
          placeHold(api.writer, await writeOf(registrar, HOLD, body), own.studentId, body),
        ),
      ).toEqual({ status: 403, code: 'sis.self_approval' });
    });
  });

  describe('deferral overrides (security review)', () => {
    it('carries a requisites override only to the same course version, as a new row', async () => {
      const student = await newStudent(franchiseA);
      const body = {
        programEnrollmentId: student.programEnrollmentId,
        courseOfferingId: offerings.ex102s1!,
        kind: 'requisites' as const,
        reasonCode: 'equivalent_study_completed' as const,
      };
      await approveEnrollmentOverride(
        api.writer,
        await writeOf(registrar, OVERRIDE, body),
        student.studentId,
        body,
      );
      const added = await add(student, offerings.ex102s1!);
      const id = added.value.courseEnrollments[0]!.id;
      const defer = { targetOfferingId: offerings.ex102s2!, reasonCode: 'medical' as const };
      const deferred = await deferCourseEnrollment(
        api.writer,
        await writeOf(registrar, DEFER, defer),
        student.studentId,
        id,
        defer,
      );
      const later = deferred.value.courseEnrollments[1]!;
      const carried = deferred.value.overrides.find(
        (row) => row.courseOfferingId === offerings.ex102s2,
      )!;
      expect(carried).toMatchObject({
        kind: 'requisites',
        reasonCode: 'equivalent_study_completed',
        approvedBy: registrar.personId,
      });
      expect(later.requisitesOverrideId).toBe(carried.id);
    });
  });

  describe('deferral and the queue (review round 2)', () => {
    it("never lets a deferral take a freed seat ahead of the target's queue", async () => {
      const holder = await newStudent(franchiseA);
      const waiter = await newStudent(franchiseA);
      const mover = await newStudent(franchiseA);
      await add(holder, offerings.ex101s4!);
      const body = {
        programEnrollmentId: waiter.programEnrollmentId,
        courseOfferingId: offerings.ex101s4!,
      };
      await joinWaitlist(
        api.writer,
        await writeOf(registrar, WAITLIST, body),
        waiter.studentId,
        body,
      );
      const moving = await add(mover, offerings.ex101s1!);
      // A seat frees up (a raised capacity) before the worker's run.
      await asMigrator((client) =>
        client.query('UPDATE sis.course_offerings SET capacity = 2 WHERE id = $1', [
          offerings.ex101s4!,
        ]),
      );
      const defer = { targetOfferingId: offerings.ex101s4!, reasonCode: 'medical' as const };
      expect(
        await problemOf(
          deferCourseEnrollment(
            api.writer,
            await writeOf(registrar, DEFER, defer),
            mover.studentId,
            moving.value.courseEnrollments[0]!.id,
            defer,
          ),
        ),
      ).toEqual({ status: 409, code: 'sis.offering_full' });
      await expireWaitlistOffers(worker.writerPool);
      const queued = await readOwnRegistration(api.reader, waiter.studentId);
      expect(queued!.waitlistEntries[0]).toMatchObject({ status: 'offered' });
    });
  });

  describe('approved transfer credit on the record (CMS-ADM-06, HEF-02)', () => {
    it('copies an approved credit once, shows it and counts it toward a prerequisite', async () => {
      const student = await newStudent(franchiseA);
      const requestId = randomUUID();
      const decisionId = '019b2a99-0000-7000-8000-' + requestId.slice(-12);
      // Test-only, in this scratch database: the task 56 reader answers one
      // fixture approval for this student's application (the equivalence
      // workflow itself is tested in modules/admissions/equivalence).
      await asMigrator(async (client) => {
        await client.query('GRANT CREATE ON SCHEMA admissions TO fn_admissions_equivalence');
        await client.query('SET LOCAL ROLE fn_admissions_equivalence');
        await client.query(
          `CREATE OR REPLACE FUNCTION admissions.approved_transfer_credits(
             p_application_id uuid, p_after_decision_id uuid, p_limit integer)
             RETURNS TABLE (decision_id uuid, request_id uuid, application_id uuid, kind text,
                            target_course_version_id uuid, source_institution text,
                            source_course_code text, source_course_title text,
                            awarded_credits_x100 integer, awarded_credit_type text,
                            decided_by uuid, decided_at timestamptz)
             LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
           AS $fn$
             SELECT '${decisionId}'::uuid, '${requestId}'::uuid, '${student.applicationId}'::uuid,
                    'transfer_credit', '${EX101_V1}'::uuid, 'Example Institute of Study',
                    'EXS-101', 'Example study skills', 750, 'ects',
                    '${registrar.personId}'::uuid, now() - interval '1 day'
              WHERE (p_application_id IS NULL OR p_application_id = '${student.applicationId}'::uuid)
                AND (p_after_decision_id IS NULL OR p_after_decision_id < '${decisionId}'::uuid)
           $fn$`,
        );
        await client.query('RESET ROLE');
        await client.query('REVOKE CREATE ON SCHEMA admissions FROM fn_admissions_equivalence');
      });
      // A caller unrelated to the application copies nothing and learns nothing.
      const stranger = { tenantIds: [], personId: randomUUID(), scopeAll: false };
      expect(await recordExternalCredits(api.writer, stranger, student.applicationId)).toBe(0);
      // No person on the API's role is not the worker: refused too (fail closed).
      const nobody = { tenantIds: [HQ_TENANT_ID], personId: null, scopeAll: false };
      expect(await recordExternalCredits(api.writer, nobody, student.applicationId)).toBe(0);
      expect((await readOwnRegistration(api.reader, student.studentId))!.externalCredits).toEqual(
        [],
      );
      const access = await loadCallerAccess(api.writer, registrar.personId);
      const context = staffContext(registrar.personId, access.tenantIds);
      expect(await recordExternalCredits(api.writer, context, student.applicationId)).toBe(1);
      expect(await recordExternalCredits(api.writer, context, student.applicationId)).toBe(0);
      expect(await syncExternalCredits(worker.writerPool, null)).toBeNull();
      const own = await readOwnRegistration(api.reader, student.studentId);
      expect(own!.externalCredits).toEqual([
        expect.objectContaining({
          equivalentCourseId: EX101,
          creditsX100: 750,
          creditBasis: 'transfer',
          sourceInstitution: 'Example Institute of Study',
        }),
      ]);
      // EX102 needs EX101: the credit meets it, with no override.
      const added = await add(student, offerings.ex102s1!);
      expect(added.value.courseEnrollments[0]).toMatchObject({
        courseCode: 'EX102',
        requisitesOverrideId: null,
      });
    });
  });

  describe("a student's own course changes (task 29b, owner decision 2026-12-24)", () => {
    const OWN_ADD = 'POST /v1/students/me/course-enrollments';
    const OWN_DROP = 'POST /v1/students/me/course-enrollments/:courseEnrollmentId/drop';

    /** A signed-in person who is a student with an active program enrollment. */
    async function signedInStudent(): Promise<Student> {
      const person = await registerFakePerson(api, keyStore, fakeEmail('own-courses'));
      return newStudent(franchiseA, person.personId);
    }

    function ownAdd(student: Student, offering: string, key = idem(OWN_ADD)) {
      const body = { programEnrollmentId: student.programEnrollmentId, courseOfferingId: offering };
      return addOwnCourseEnrollment(
        api.writer,
        { personId: student.studentId, idempotency: key },
        body,
      );
    }

    it('adds a course once per key and drops it before the deadline, no attempt counted', async () => {
      const student = await signedInStudent();
      const key = idem(OWN_ADD, {
        programEnrollmentId: student.programEnrollmentId,
        courseOfferingId: offerings.ex101s1!,
      });
      const added = await ownAdd(student, offerings.ex101s1!, key);
      expect(added.outcome.replayed).toBe(false);
      const row = added.value.courseEnrollments[0]!;
      expect(row).toMatchObject({ status: 'enrolled', attemptNo: 1 });
      const replay = await ownAdd(student, offerings.ex101s1!, key);
      expect(replay.outcome.replayed).toBe(true);
      expect(replay.value.courseEnrollments).toHaveLength(1);
      // The same rules as the registrar's: no second active enrollment.
      expect(await problemOf(ownAdd(student, offerings.ex101s1!))).toEqual({
        status: 409,
        code: 'sis.course_enrollment_duplicate',
      });
      const dropped = await endOwnCourseEnrollment(
        api.writer,
        { personId: student.studentId, idempotency: idem(OWN_DROP) },
        row.id,
        'drop',
      );
      expect(dropped.value.courseEnrollments[0]).toMatchObject({ id: row.id, status: 'dropped' });
    });

    it('never uses an override: an unmet prerequisite stays refused for the student', async () => {
      const student = await signedInStudent();
      expect(await problemOf(ownAdd(student, offerings.ex102s1!))).toEqual({
        status: 422,
        code: 'sis.requisites_not_met',
      });
      const body = {
        programEnrollmentId: student.programEnrollmentId,
        courseOfferingId: offerings.ex102s1!,
        kind: 'requisites' as const,
        reasonCode: 'prior_learning_evidenced' as const,
      };
      await approveEnrollmentOverride(
        api.writer,
        await writeOf(registrar, OVERRIDE, body),
        student.studentId,
        body,
      );
      // The registrar's override is for the registrar's add, never the student's.
      expect(await problemOf(ownAdd(student, offerings.ex102s1!))).toEqual({
        status: 422,
        code: 'sis.requisites_not_met',
      });
      await expect(add(student, offerings.ex102s1!)).resolves.toBeDefined();
    });

    it("refuses another student's enrollments and a drop after the deadline", async () => {
      const student = await signedInStudent();
      const other = await signedInStudent();
      const otherRow = (await ownAdd(other, offerings.ex101s1!)).value.courseEnrollments[0]!;
      // Another student's program enrollment: the gate refuses (audited).
      const body = {
        programEnrollmentId: other.programEnrollmentId,
        courseOfferingId: offerings.ex101s1!,
      };
      expect(
        await problemOf(
          addOwnCourseEnrollment(
            api.writer,
            { personId: student.studentId, idempotency: idem(OWN_ADD) },
            body,
          ),
        ),
      ).toEqual({ status: 409, code: 'compliance.not_continuing_student' });
      // The definer itself answers not found (no enumeration).
      const self = { tenantIds: [], personId: student.studentId, scopeAll: false };
      const denied = await withTransactionContext(api.writer, self, (tx) =>
        tx.execute(
          sql`SELECT sis.add_own_course_enrollment(${other.programEnrollmentId}::uuid,
                                                   ${offerings.ex101s1!}::uuid, NULL, NULL, NULL)`,
        ),
      ).catch((error: Error) => (error.cause as Error | undefined)?.message ?? error.message);
      expect(String(denied)).toContain('sis.program_enrollment_not_found');
      expect(
        await problemOf(
          endOwnCourseEnrollment(
            api.writer,
            { personId: student.studentId, idempotency: idem(OWN_DROP) },
            otherRow.id,
            'drop',
          ),
        ),
      ).toMatchObject({ status: 404 });
      // After the drop deadline the attempt counts: withdrawing is the registrar's.
      const own = (await ownAdd(student, offerings.ex101s1!)).value.courseEnrollments[0]!;
      await setDate(sessions.s1, 'drop_deadline', daysFromNow(-1));
      try {
        expect(
          await problemOf(
            endOwnCourseEnrollment(
              api.writer,
              { personId: student.studentId, idempotency: idem(OWN_DROP) },
              own.id,
              'drop',
            ),
          ),
        ).toEqual({ status: 409, code: 'sis.drop_deadline_passed' });
      } finally {
        await setDate(sessions.s1, 'drop_deadline', daysFromNow(20));
      }
    });

    it('withdraws between the deadlines and joins and leaves the queue of a full offering', async () => {
      const OWN_WITHDRAW = 'POST /v1/students/me/course-enrollments/:courseEnrollmentId/withdrawal';
      const OWN_JOIN = 'POST /v1/students/me/waitlist-entries';
      const OWN_LEAVE = 'POST /v1/students/me/waitlist-entries/:waitlistEntryId/withdrawal';
      const student = await signedInStudent();
      const row = (await ownAdd(student, offerings.ex101s1!)).value.courseEnrollments[0]!;
      const withdraw = () =>
        endOwnCourseEnrollment(
          api.writer,
          { personId: student.studentId, idempotency: idem(OWN_WITHDRAW) },
          row.id,
          'withdraw',
        );
      // Before the drop deadline a withdrawal is refused (drop instead).
      expect(await problemOf(withdraw())).toEqual({
        status: 409,
        code: 'sis.withdrawal_before_drop_deadline',
      });
      await setDate(sessions.s1, 'drop_deadline', daysFromNow(-1));
      try {
        const withdrawn = await withdraw();
        expect(withdrawn.value.courseEnrollments[0]).toMatchObject({
          id: row.id,
          status: 'withdrawn',
        });
      } finally {
        await setDate(sessions.s1, 'drop_deadline', daysFromNow(20));
      }
      // The queue: only a full offering has one (a one-seat offering in a
      // fresh session of the same calendar, its add window open).
      const full = await asMigrator(async (client) => {
        const { rows: session } = await client.query<{ id: string }>(
          `INSERT INTO sis.academic_sessions (calendar_id, session_type, code, name, starts_on,
                                              ends_on, timezone, created_by, updated_by)
           SELECT s.calendar_id, 'term', 'T29B-Q', 'Example term (task 29b queue)', $2, $3,
                  'UTC', $4, $4
             FROM sis.academic_sessions s WHERE s.id = $1
           RETURNING id::text`,
          [sessions.s2, dateFromNow(140), dateFromNow(240), registrar.personId],
        );
        const { rows } = await client.query<{ id: string }>(
          `INSERT INTO sis.course_offerings (course_version_id, session_id, delivery_mode,
                                             capacity, created_by, updated_by)
           VALUES ($1, $2, 'async', 1, $3, $3) RETURNING id::text`,
          [EX101_V1, session[0]!.id, registrar.personId],
        );
        return { sessionId: session[0]!.id, offeringId: rows[0]!.id };
      });
      await setDate(full.sessionId, 'registration_open', daysFromNow(-10));
      await setDate(full.sessionId, 'add_deadline', daysFromNow(130));
      await setDate(full.sessionId, 'drop_deadline', daysFromNow(135));
      const first = await signedInStudent();
      const second = await signedInStudent();
      await ownAdd(first, full.offeringId);
      const join = (who: Student) =>
        joinOwnWaitlist(
          api.writer,
          { personId: who.studentId, idempotency: idem(OWN_JOIN) },
          { programEnrollmentId: who.programEnrollmentId, courseOfferingId: full.offeringId },
        );
      const joined = await join(second);
      const place = joined.value.waitlistEntries[0]!;
      expect(place).toMatchObject({ status: 'waiting' });
      // Nobody else leaves the student's place.
      expect(
        await problemOf(
          leaveOwnWaitlist(
            api.writer,
            { personId: first.studentId, idempotency: idem(OWN_LEAVE) },
            place.id,
          ),
        ),
      ).toMatchObject({ status: 404 });
      const left = await leaveOwnWaitlist(
        api.writer,
        { personId: second.studentId, idempotency: idem(OWN_LEAVE) },
        place.id,
      );
      expect(left.value.waitlistEntries[0]).toMatchObject({ id: place.id, status: 'withdrawn' });
    });

    it("ignores a forged self-step mark on the registrar's steps (no self-approval)", async () => {
      // The registrar is also a student; a session sets the mark itself and
      // calls a registrar definer on its own record: still refused. (A
      // program enrollment through franchise B: the earlier own-record test
      // linked the registrar to franchise A.)
      const own = await newStudent(franchiseB, registrar.personId);
      const access = await loadCallerAccess(api.writer, registrar.personId);
      const answer = await withTransactionContext(
        api.writer,
        staffContext(registrar.personId, access.tenantIds),
        async (tx) => {
          await tx.execute(
            sql`SELECT pg_catalog.set_config('sis.own_step', ${registrar.personId}, true)`,
          );
          return tx.execute(
            sql`SELECT sis.add_course_enrollment(${own.programEnrollmentId}::uuid,
                     ${offerings.ex101s1!}::uuid, NULL, NULL, NULL)`,
          );
        },
      ).then(
        () => 'done',
        (error: Error) => (error.cause as Error | undefined)?.message ?? error.message,
      );
      expect(answer).toContain('sis.self_approval');
    });

    it('caps own adds and waitlist places at 20 a day (429)', async () => {
      const student = await signedInStudent();
      for (let cycle = 0; cycle < 20; cycle += 1) {
        const row = (await ownAdd(student, offerings.ex101s1!)).value.courseEnrollments.find(
          (entry) => entry.status === 'enrolled',
        )!;
        await endOwnCourseEnrollment(
          api.writer,
          { personId: student.studentId, idempotency: idem(OWN_DROP) },
          row.id,
          'drop',
        );
      }
      expect(await problemOf(ownAdd(student, offerings.ex101s1!))).toEqual({
        status: 429,
        code: 'sis.self_change_limit',
      });
    });

    it('follows the catalog: without the student role holding the code, the definer refuses', async () => {
      const student = await signedInStudent();
      const setCode = (statement: string) =>
        asMigrator(async (client) => {
          await client.query('ALTER TABLE core.role_permissions NO FORCE ROW LEVEL SECURITY');
          await client.query('ALTER TABLE core.role_permissions DISABLE TRIGGER USER');
          await client.query(statement);
          await client.query('ALTER TABLE core.role_permissions ENABLE TRIGGER USER');
          await client.query('ALTER TABLE core.role_permissions FORCE ROW LEVEL SECURITY');
        });
      await setCode(
        `DELETE FROM core.role_permissions p USING core.roles r
          WHERE p.role_id = r.id AND r.code = 'student'
            AND p.permission_code = 'sis.enrolment.change_own'`,
      );
      try {
        expect(await problemOf(ownAdd(student, offerings.ex101s1!))).toEqual({
          status: 403,
          code: 'sis.permission_denied',
        });
      } finally {
        await setCode(
          `INSERT INTO core.role_permissions (role_id, permission_code)
           SELECT r.id, 'sis.enrolment.change_own' FROM core.roles r WHERE r.code = 'student'`,
        );
      }
    });
  });
});
