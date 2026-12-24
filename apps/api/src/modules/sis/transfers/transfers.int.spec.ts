import { randomUUID } from 'node:crypto';
import { TenantTransferSchema, type TenantStatus } from '@ivu/contracts';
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
import {
  asOwnerRole,
  bootstrapGrant,
  createNetworkTenant,
  fakeEmail,
  joinTenant,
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
} from '../course-registration/application/course-registration.js';
import { completeDueTransfers, repairTransferLinks } from './application/transfer-links.js';
import { publishTransferNotices, TRANSFER_NOTICE_EVENT } from './application/transfer-notices.js';
import {
  acceptTransfer,
  approveTransfer,
  commentOnTransfer,
  declineTransfer,
  readOwnTransfers,
  readStudentTransfers,
  readTenantTransfers,
  rejectTransfer,
  requestTransfer,
  type TransferWrite,
} from './application/transfers.js';

// Student transfers against the migrated database (Milestone 1 task 30
// "Done when"; OPS-06, FMS-08, REG-06; owner decision 2026-12-19; Q-20;
// migrations 20261230900000 to 20261230900400): the transfer keeps
// completed courses without a duplicate enrollment; the old franchise
// loses academic access when its link closes; the sending franchise cannot
// block the transfer; HQ's approval is a second registrar's; a franchise
// never learns the other franchise; the student is told.
//
// The academic structure and the student records are set up as their
// owners, as the earlier tasks' definers would leave them. Every person and
// value is fake.

const DB = 'scratch_transfers';
const PROGRAM_VERSION = '019b2a01-0000-7000-8000-000000000412';
const EX101_V1 = '019b2a01-0000-7000-8000-000000000302';
const EX102_V1 = '019b2a01-0000-7000-8000-000000000312';
const AWARDING_BODY = 'Imperial Virtual University';
const DAY = 24 * 60 * 60 * 1000;
const AREAS = [
  'franchise_disclosure',
  'registration',
  'education_licensing',
  'consumer_protection',
  'tax',
  'privacy',
  'employment',
  'ai_delivery',
];
const SIGNATORY_ROLES = [
  'academic_board',
  'registrar',
  'legal_counsel',
  'security_officer',
  'franchise_director',
];

const REQUEST = 'POST /v1/transfers';
const APPROVE = 'POST /v1/transfers/:transferId/approval';
const REJECT = 'POST /v1/transfers/:transferId/rejection';
const ACCEPT = 'POST /v1/tenants/:tenantId/transfers/:transferId/acceptance';
const DECLINE = 'POST /v1/tenants/:tenantId/transfers/:transferId/decline';
const COMMENT = 'POST /v1/tenants/:tenantId/transfers/:transferId/comment';
const ADD = 'POST /v1/students/:studentId/course-enrollments';
const OVERRIDE = 'POST /v1/students/:studentId/enrollment-overrides';

function daysFromNow(days: number): string {
  return new Date(Date.now() + days * DAY).toISOString();
}

function signoffs(): string {
  return JSON.stringify(
    SIGNATORY_ROLES.map((role, index) => ({
      role,
      signatory: `fixture_signatory_${'abcde'[index]}`,
      signed_on: '2026-12-20',
    })),
  );
}

function review(): string {
  return JSON.stringify(
    AREAS.map((area) => ({
      area,
      outcome: 'cleared',
      evidence_ref: `fixture/evidence/${area}`,
      reviewed_on: '2026-12-20',
    })),
  );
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

interface Student {
  readonly studentId: string;
  readonly programEnrollmentId: string;
}

describe('student transfers (M1-30, OPS-06)', () => {
  const keyStore = new LocalKeyStore({ nodeEnv: 'test' });
  let api: DatabaseClients;
  let worker: DatabaseClients;
  let seeded: SeededOperator;
  let registrar: FakePerson;
  let registrar2: FakePerson;
  let privacyOfficer: FakePerson;
  let directorB: FakePerson;
  let directorC: FakePerson;
  let franchiseA: string;
  let franchiseB: string;
  let franchiseC: string;
  let adminA: FakePerson;
  let adminB: FakePerson;
  let adminC: FakePerson;
  let authorization: string;
  let intakeId: string;
  let sessionId: string;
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

  /**
   * Reads as the table owner past FORCE ROW LEVEL SECURITY, in a transaction
   * that is rolled back (test-only; the tables keep FORCE).
   */
  async function ownerRead<R extends Record<string, unknown>>(
    tables: readonly string[],
    text: string,
    values: unknown[],
  ): Promise<R[]> {
    const client = await connect(MIGRATOR_ROLE, DB);
    try {
      await client.query('BEGIN');
      for (const table of tables) {
        await client.query(`ALTER TABLE ${table} NO FORCE ROW LEVEL SECURITY`);
      }
      const { rows } = await client.query<R>(text, values);
      return rows;
    } finally {
      await client.query('ROLLBACK');
      await client.end();
    }
  }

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

  async function franchiseAdmin(
    tenantId: string,
    label: string,
    existing?: FakePerson,
  ): Promise<FakePerson> {
    const person = existing ?? (await registerFakePerson(api, keyStore, fakeEmail(label)));
    const access = await loadCallerAccess(api.writer, seeded.operator.personId);
    const membershipId = await joinTenant(
      api,
      staffContext(seeded.operator.personId, access.tenantIds),
      api,
      keyStore,
      person,
      tenantId,
    );
    await bootstrapGrant(DB, {
      tenantId,
      membershipId,
      roleCode: 'franchise_admin',
      requestedBy: seeded.runbookA.personId,
      approvedBy: seeded.runbookB.personId,
    });
    return person;
  }

  async function writeOf(person: FakePerson, route: string, body: unknown = {}) {
    const access = await loadCallerAccess(api.writer, person.personId);
    return {
      caller: { personId: person.personId, tenantIds: access.tenantIds },
      idempotency: idem(route, body),
    } satisfies TransferWrite;
  }

  async function newFranchise(): Promise<string> {
    tenantCounter += 1;
    const tenantId = await createNetworkTenant(
      DB,
      'franchise',
      HQ_TENANT_ID,
      `Example Franchise ${tenantCounter}`,
      'approved',
      'XT',
    );
    await signedAgreementFor(DB, tenantId, {
      programVersionIds: [PROGRAM_VERSION],
      countries: ['XT'],
      exclusivity: 'non_exclusive',
    });
    await lifecycleReadyFor(DB, tenantId);
    let from: TenantStatus = 'approved';
    for (const step of ['contracted', 'onboarding', 'active'] as const) {
      const accessC = await loadCallerAccess(api.writer, directorC.personId);
      const { rows } = await withTransactionContext(
        api.writer,
        staffContext(directorC.personId, accessC.tenantIds),
        (tx) =>
          tx.execute<{ id: string }>(
            sql`SELECT core.set_tenant_status(${tenantId}::uuid, ${step}, 'setup_step',
                                              'Example reason text')::text AS id`,
          ),
      );
      if (transitionRule(from, step)?.approval === 'two_person') {
        const accessB = await loadCallerAccess(api.writer, directorB.personId);
        await withTransactionContext(
          api.writer,
          staffContext(directorB.personId, accessB.tenantIds),
          (tx) => tx.execute(sql`SELECT core.approve_tenant_status_change(${rows[0]!.id}::uuid)`),
        );
      }
      from = step;
    }
    return tenantId;
  }

  /** A student with an active program enrollment through `tenantId` and its delivering link. */
  async function newStudent(
    tenantId: string,
    studentId: string = randomUUID(),
    withLink = true,
  ): Promise<Student> {
    const number = `S${String(Math.floor(Math.random() * 1e9)).padStart(9, '0')}`;
    const programEnrollmentId = await asDefinerOwner('fn_sis_enrollment', async (client) => {
      await client.query(
        'INSERT INTO sis.students (student_id, student_number) VALUES ($1, $2) ON CONFLICT (student_id) DO NOTHING',
        [studentId, number],
      );
      const { rows } = await client.query<{ id: string }>(
        `INSERT INTO sis.program_enrollments (student_id, program_version_id, intake_id,
                                              enrolled_via_tenant_id, application_id,
                                              program_authorization_id, started_on)
         VALUES ($1, $2, $3, $4, $5, $6, current_date - 5) RETURNING id::text`,
        [studentId, PROGRAM_VERSION, intakeId, tenantId, randomUUID(), authorization],
      );
      return rows[0]!.id;
    });
    if (withLink) {
      await asDefinerOwner('fn_sis_links', (client) =>
        client.query(
          `INSERT INTO sis.student_tenant_links (student_id, tenant_id, valid_from, reason,
                                                 source_type, source_id)
           VALUES ($1, $2, now() - interval '1 day', 'delivering', 'program_enrollment', $3)`,
          [studentId, tenantId, programEnrollmentId],
        ),
      );
    }
    return { studentId, programEnrollmentId };
  }

  async function request(student: Student, toTenantId: string, who = registrar) {
    const body = { programEnrollmentId: student.programEnrollmentId, toTenantId };
    return requestTransfer(api.writer, await writeOf(who, REQUEST, body), body);
  }

  async function approve(transferId: string, who = registrar2, effectiveAt?: string) {
    const body = effectiveAt === undefined ? {} : { effectiveAt };
    return approveTransfer(api.writer, await writeOf(who, APPROVE, body), transferId, effectiveAt);
  }

  async function openLinks(studentId: string): Promise<string[]> {
    const rows = await ownerRead<{ tenant_id: string }>(
      ['sis.student_tenant_links'],
      `SELECT tenant_id::text FROM sis.student_tenant_links
        WHERE student_id = $1 AND valid_to IS NULL`,
      [studentId],
    );
    return rows.map((row) => row.tenant_id).sort();
  }

  async function accept(transferId: string, tenantId: string, who: FakePerson) {
    return acceptTransfer(api.writer, await writeOf(who, ACCEPT), tenantId, transferId);
  }

  async function comment(transferId: string, tenantId: string, who: FakePerson) {
    const body = { commentCode: 'outstanding_coursework' as const };
    return commentOnTransfer(
      api.writer,
      await writeOf(who, COMMENT, body),
      tenantId,
      transferId,
      body.commentCode,
    );
  }

  /** Moves a transfer's comment deadline into the past (the guard keeps it otherwise). */
  async function closeCommentWindow(transferId: string) {
    await asMigrator(async (client) => {
      await client.query('ALTER TABLE sis.transfers DISABLE TRIGGER guard_change');
      await client.query('ALTER TABLE sis.transfers NO FORCE ROW LEVEL SECURITY');
      await client.query(
        `UPDATE sis.transfers SET comment_deadline = now() - interval '1 minute' WHERE id = $1`,
        [transferId],
      );
      await client.query('ALTER TABLE sis.transfers FORCE ROW LEVEL SECURITY');
      await client.query('ALTER TABLE sis.transfers ENABLE TRIGGER guard_change');
    });
  }

  async function franchiseReadsEnrollment(
    who: FakePerson,
    tenantId: string,
    programEnrollmentId: string,
  ): Promise<number> {
    const { rows } = await withTransactionContext(
      api.reader,
      { tenantIds: [tenantId], personId: who.personId, scopeAll: false },
      (tx) =>
        tx.execute<{ id: string }>(
          sql`SELECT id::text FROM sis.program_enrollments WHERE id = ${programEnrollmentId}::uuid`,
        ),
    );
    return rows.length;
  }

  async function franchiseReadsCourse(
    who: FakePerson,
    tenantId: string,
    courseEnrollmentId: string,
  ): Promise<number> {
    const { rows } = await withTransactionContext(
      api.reader,
      { tenantIds: [tenantId], personId: who.personId, scopeAll: false },
      (tx) =>
        tx.execute<{ id: string }>(
          sql`SELECT id::text FROM sis.course_enrollments WHERE id = ${courseEnrollmentId}::uuid`,
        ),
    );
    return rows.length;
  }

  async function setDate(kind: string, at: string) {
    await asMigrator((client) =>
      client.query(
        `INSERT INTO sis.session_dates (session_id, kind, at, created_by, updated_by)
         VALUES ($1, $2, $3, $4, $4)
         ON CONFLICT (session_id, kind) DO UPDATE SET at = EXCLUDED.at`,
        [sessionId, kind, at, registrar.personId],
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
    registrar2 = await hqHolder('registrar');

    // XT: an approved market with an online authorization of the program.
    authorization = randomUUID();
    const sync = await connect('app_refdata_sync', DB);
    try {
      await sync.query('BEGIN');
      await sync.query(
        `INSERT INTO ref.countries (code, name, default_currency, default_timezone)
         VALUES ('XT', 'Example Country XT', 'XTS', 'UTC') ON CONFLICT DO NOTHING`,
      );
      await sync.query(
        `INSERT INTO compliance.country_policies (id, country_code, version_no, launch_status,
           residency_rule, effective_from, approved_by, approval_ref, legal_review, signoffs)
         VALUES ($1, 'XT', 1, 'approved', 'none', '2020-01-01', 'test_fixture', 'fixture',
                 $2::jsonb, $3::jsonb)`,
        [randomUUID(), review(), signoffs()],
      );
      await sync.query(
        `INSERT INTO compliance.program_authorizations (id, program_version_id, country_code,
           delivery_mode, awarding_body, qualification_level, recognition_notes, valid_from,
           approved_by, approval_ref, signoffs)
         VALUES ($1, $2, 'XT', 'online', $3, 'ce', 'Example note', '2020-01-01T00:00:00Z',
                 'test_fixture', 'fixture', $4::jsonb)`,
        [authorization, PROGRAM_VERSION, AWARDING_BODY, signoffs()],
      );
      await sync.query(
        `INSERT INTO compliance.program_authorization_locations
           (program_authorization_id, location_type, location_ref) VALUES ($1, 'online', '*')`,
        [authorization],
      );
      await sync.query('COMMIT');
    } catch (error) {
      await sync.query('ROLLBACK');
      throw error;
    } finally {
      await sync.end();
    }

    franchiseA = await newFranchise();
    franchiseB = await newFranchise();
    franchiseC = await newFranchise();
    adminA = await franchiseAdmin(franchiseA, 'admin-a');
    adminB = await franchiseAdmin(franchiseB, 'admin-b');
    adminC = await franchiseAdmin(franchiseC, 'admin-c');

    await asMigrator(async (client) => {
      const by = registrar.personId;
      const { rows: calendar } = await client.query<{ id: string }>(
        `INSERT INTO sis.academic_calendars (code, name, created_by, updated_by)
         VALUES ('EX-CAL-30', 'Example calendar (task 30)', $1, $1) RETURNING id::text`,
        [by],
      );
      const { rows: session } = await client.query<{ id: string }>(
        `INSERT INTO sis.academic_sessions (calendar_id, session_type, code, name, starts_on,
                                            ends_on, timezone, created_by, updated_by)
         VALUES ($1, 'term', 'T30-S1', 'Example term', current_date - 5, current_date + 90,
                 'UTC', $2, $2) RETURNING id::text`,
        [calendar[0]!.id, by],
      );
      sessionId = session[0]!.id;
      const { rows: intake } = await client.query<{ id: string }>(
        `INSERT INTO sis.intakes (program_version_id, session_id, application_deadline,
                                  created_by, updated_by)
         VALUES ($1, $2, $3, $4, $4) RETURNING id::text`,
        [PROGRAM_VERSION, sessionId, daysFromNow(-6), by],
      );
      intakeId = intake[0]!.id;
      for (const [name, version] of [
        ['ex101', EX101_V1],
        ['ex102', EX102_V1],
      ] as const) {
        const { rows } = await client.query<{ id: string }>(
          `INSERT INTO sis.course_offerings (course_version_id, session_id, delivery_mode,
                                             capacity, created_by, updated_by)
           VALUES ($1, $2, 'async', NULL, $3, $3) RETURNING id::text`,
          [version, sessionId, by],
        );
        offerings[name] = rows[0]!.id;
      }
    });
    await setDate('registration_open', daysFromNow(-10));
    await setDate('add_deadline', daysFromNow(10));
    await setDate('drop_deadline', daysFromNow(20));
    await setDate('census', daysFromNow(25));
    await setDate('last_withdrawal', daysFromNow(40));
  }, 240_000);

  afterAll(async () => {
    await api.close();
    await worker.close();
  });

  describe('a transfer from request to completion (Done when)', () => {
    let student: Student;
    let transferId: string;
    let firstCourseEnrollment: string;

    beforeAll(async () => {
      // A registered (fake) person, so the student person links can follow.
      const person = await registerFakePerson(api, keyStore, fakeEmail('transfer-student'));
      student = await newStudent(franchiseA, person.personId);
      const body = {
        programEnrollmentId: student.programEnrollmentId,
        courseOfferingId: offerings.ex101!,
      };
      const added = await addCourseEnrollment(
        api.writer,
        await writeOf(registrar, ADD, body),
        student.studentId,
        body,
      );
      firstCourseEnrollment = added.value.courseEnrollments[0]!.id;
    });

    it('records the request once per key, with the comment deadline of the setting', async () => {
      const body = { programEnrollmentId: student.programEnrollmentId, toTenantId: franchiseB };
      const write = await writeOf(registrar, REQUEST, body);
      const requested = await requestTransfer(api.writer, write, body);
      transferId = requested.value.id;
      expect(requested.value).toMatchObject({
        studentId: student.studentId,
        fromTenantId: franchiseA,
        toTenantId: franchiseB,
        status: 'requested',
        senderCommentCode: null,
        effectiveAt: null,
      });
      // 10 working days (Q-20): 12 to 14 calendar days ahead.
      const days = (Date.parse(requested.value.commentDeadline) - Date.now()) / DAY;
      expect(days).toBeGreaterThan(11.9);
      expect(days).toBeLessThan(14.1);
      const replay = await requestTransfer(api.writer, write, body);
      expect(replay.outcome.replayed).toBe(true);
      expect(replay.value.id).toBe(transferId);
      // One live transfer per program enrollment.
      expect(await problemOf(request(student, franchiseC))).toEqual({
        status: 409,
        code: 'sis.transfer_exists',
      });
    });

    it('shows each franchise its side only, never the other franchise', async () => {
      const incoming = await readTenantTransfers(
        api.reader,
        await writeOf(adminB, 'GET'),
        franchiseB,
      );
      expect(incoming.items).toHaveLength(1);
      expect(incoming.items[0]).toMatchObject({ id: transferId, direction: 'incoming' });
      const outgoing = await readTenantTransfers(
        api.reader,
        await writeOf(adminA, 'GET'),
        franchiseA,
      );
      expect(outgoing.items[0]).toMatchObject({ id: transferId, direction: 'outgoing' });
      for (const item of [...incoming.items, ...outgoing.items]) {
        expect(Object.keys(item)).not.toContain('fromTenantId');
        expect(Object.keys(item)).not.toContain('toTenantId');
        expect(TenantTransferSchema.safeParse(item).success).toBe(true);
      }
      // An unrelated franchise sees nothing and cannot answer it.
      const other = await readTenantTransfers(api.reader, await writeOf(adminC, 'GET'), franchiseC);
      expect(other.items).toEqual([]);
      expect(await problemOf(accept(transferId, franchiseC, adminC))).toEqual({
        status: 404,
        code: undefined,
      });
      // The sending franchise cannot accept (or refuse) for the receiving one.
      expect(await problemOf(accept(transferId, franchiseA, adminA))).toEqual({
        status: 404,
        code: undefined,
      });
      // No franchise reads the transfer table itself (no app_api grant).
      const denied = await withTransactionContext(
        api.reader,
        { tenantIds: [franchiseB], personId: adminB.personId, scopeAll: false },
        (tx) => tx.execute<{ id: string }>(sql`SELECT id::text FROM sis.transfers`),
      ).then(
        () => 'read',
        (error: Error) => error.message,
      );
      expect(denied).not.toBe('read');
    });

    it('needs the receiving franchise to accept and the sender to comment or time out', async () => {
      expect(await problemOf(approve(transferId))).toEqual({
        status: 409,
        code: 'sis.transfer_not_accepted',
      });
      const accepted = await accept(transferId, franchiseB, adminB);
      expect(accepted.value.status).toBe('accepted');
      expect(await problemOf(approve(transferId))).toEqual({
        status: 409,
        code: 'sis.transfer_comment_window_open',
      });
      const commented = await comment(transferId, franchiseA, adminA);
      expect(commented.value.senderCommentCode).toBe('outstanding_coursework');
      // The receiving franchise never reads the sender's comment.
      const incoming = await readTenantTransfers(
        api.reader,
        await writeOf(adminB, 'GET'),
        franchiseB,
      );
      expect(incoming.items[0]!.senderCommentCode).toBeNull();
      expect(await problemOf(comment(transferId, franchiseA, adminA))).toEqual({
        status: 409,
        code: 'sis.transfer_comment_exists',
      });
    });

    it('takes a second registrar for HQ approval (four eyes)', async () => {
      expect(await problemOf(approve(transferId, registrar))).toEqual({
        status: 403,
        code: 'sis.transfer_self_approval',
      });
      // A franchise admin holds no HQ code.
      expect(await problemOf(approve(transferId, adminB))).toEqual({
        status: 403,
        code: 'sis.permission_denied',
      });
    });

    it('completes: links move, no academic row changes, the old franchise loses access', async () => {
      expect(await franchiseReadsEnrollment(adminA, franchiseA, student.programEnrollmentId)).toBe(
        1,
      );
      expect(await franchiseReadsEnrollment(adminB, franchiseB, student.programEnrollmentId)).toBe(
        0,
      );
      const counted = ['sis.program_enrollments', 'sis.course_enrollments'];
      const [before] = await ownerRead(
        counted,
        `SELECT (SELECT count(*) FROM sis.program_enrollments WHERE student_id = $1)::int AS programs,
                (SELECT count(*) FROM sis.course_enrollments WHERE student_id = $1)::int AS courses`,
        [student.studentId],
      );
      expect(before).toEqual({ programs: 1, courses: 1 });
      const approved = await approve(transferId);
      expect(approved.value).toMatchObject({ status: 'completed', toTenantId: franchiseB });
      expect(approved.value.effectiveAt).not.toBeNull();

      const links = await ownerRead(
        ['sis.student_tenant_links'],
        `SELECT tenant_id::text, reason, source_type, valid_to IS NULL AS open
           FROM sis.student_tenant_links WHERE student_id = $1 ORDER BY valid_from, id`,
        [student.studentId],
      );
      expect(links).toEqual([
        {
          tenant_id: franchiseA,
          reason: 'delivering',
          source_type: 'program_enrollment',
          open: false,
        },
        { tenant_id: franchiseB, reason: 'successor', source_type: 'transfer', open: true },
      ]);
      // The student's person link to the receiving franchise follows (D9).
      const personLinks = await ownerRead<{ tenant_id: string }>(
        ['core.person_tenant_links'],
        `SELECT tenant_id::text FROM core.person_tenant_links
          WHERE person_id = $1 AND reason = 'student' AND valid_to IS NULL`,
        [student.studentId],
      );
      expect(personLinks.map((row) => row.tenant_id)).toContain(franchiseB);
      // The completed course enrollment, the program enrollment and its
      // recruiting tenant stay; no duplicate row appears (OPS-06, D4).
      const [after] = await ownerRead(
        counted,
        `SELECT (SELECT count(*) FROM sis.program_enrollments WHERE student_id = $1)::int AS programs,
                (SELECT count(*) FROM sis.course_enrollments WHERE student_id = $1)::int AS courses,
                (SELECT enrolled_via_tenant_id::text FROM sis.program_enrollments WHERE id = $2) AS via,
                (SELECT delivering_tenant_id::text FROM sis.course_enrollments WHERE id = $3) AS delivering`,
        [student.studentId, student.programEnrollmentId, firstCourseEnrollment],
      );
      expect(after).toEqual({
        ...before,
        via: franchiseA,
        delivering: franchiseA,
      });
      // The old franchise loses academic access; the new one gains it (DM-6).
      expect(await franchiseReadsEnrollment(adminA, franchiseA, student.programEnrollmentId)).toBe(
        0,
      );
      // The receiving franchise never reads the program enrollment row: it
      // names the recruiting franchise (security review); it reads the
      // transfer through its own list and the courses it delivers.
      expect(await franchiseReadsEnrollment(adminB, franchiseB, student.programEnrollmentId)).toBe(
        0,
      );
      // A course added after the transfer is delivered by the receiving franchise.
      const overrideBody = {
        programEnrollmentId: student.programEnrollmentId,
        courseOfferingId: offerings.ex102!,
        kind: 'requisites' as const,
        reasonCode: 'prior_learning_evidenced' as const,
      };
      await approveEnrollmentOverride(
        api.writer,
        await writeOf(registrar, OVERRIDE, overrideBody),
        student.studentId,
        overrideBody,
      );
      const body = {
        programEnrollmentId: student.programEnrollmentId,
        courseOfferingId: offerings.ex102!,
      };
      const added = await addCourseEnrollment(
        api.writer,
        await writeOf(registrar, ADD, body),
        student.studentId,
        body,
      );
      const later = added.value.courseEnrollments.find((row) => row.id !== firstCourseEnrollment)!;
      const delivering = await ownerRead<{ tenant: string }>(
        ['sis.course_enrollments'],
        'SELECT delivering_tenant_id::text AS tenant FROM sis.course_enrollments WHERE id = $1',
        [later.id],
      );
      expect(delivering[0]!.tenant).toBe(franchiseB);
      // A second approval (a new key) is refused by the transfer's state.
      const write = await writeOf(registrar2, APPROVE);
      expect(await problemOf(approveTransfer(api.writer, write, transferId))).toEqual({
        status: 409,
        code: 'sis.transfer_not_accepted',
      });
    });

    it('keeps an append-only timeline and audit trail with codes only', async () => {
      const events = await ownerRead<{ event: string }>(
        ['sis.transfer_events'],
        'SELECT event FROM sis.transfer_events WHERE transfer_id = $1 ORDER BY created_at, id',
        [transferId],
      );
      expect(events.map((row) => row.event)).toEqual([
        'requested',
        'accepted',
        'commented',
        'approved',
        'completed',
      ]);
      const audit = await ownerRead<{ action: string; tenant_id: string }>(
        ['audit.events'],
        `SELECT action, tenant_id::text FROM audit.events
          WHERE target_type = 'sis.transfer' AND target_id = $1 ORDER BY occurred_at, id`,
        [transferId],
      );
      expect(audit.map((row) => row.action)).toEqual([
        'sis.transfer.requested',
        'sis.transfer.accepted',
        'sis.transfer.commented',
        'sis.transfer.approved',
        'sis.transfer.completed',
      ]);
      expect(new Set(audit.map((row) => row.tenant_id))).toEqual(new Set([HQ_TENANT_ID]));
      const failure = await asMigrator(async (client) => {
        await client.query('ALTER TABLE sis.transfer_events NO FORCE ROW LEVEL SECURITY');
        await client.query(
          `UPDATE sis.transfer_events SET event = 'rejected' WHERE transfer_id = $1`,
          [transferId],
        );
        return 'updated';
      }).catch((error: Error) => error.message);
      expect(failure).not.toBe('updated');
    });

    it('tells the student once and lets them read their own transfers', async () => {
      await publishTransferNotices(worker.writer);
      await publishTransferNotices(worker.writer);
      const outbox = await ownerRead(
        ['core.outbox'],
        `SELECT tenant_id::text FROM core.outbox WHERE event_type = $1`,
        [TRANSFER_NOTICE_EVENT],
      );
      expect(outbox).toEqual([{ tenant_id: franchiseB }]);
      const own = await readOwnTransfers(api.reader, student.studentId);
      expect(own.items.map((item) => [item.id, item.status])).toEqual([[transferId, 'completed']]);
      const hq = await readStudentTransfers(
        api.reader,
        await writeOf(registrar, 'GET'),
        student.studentId,
      );
      expect(hq.items).toHaveLength(1);
      // Another student reads none of it.
      const stranger = await newStudent(franchiseA);
      expect((await readOwnTransfers(api.reader, stranger.studentId)).items).toEqual([]);
    });
  });

  describe('the sending franchise cannot block the transfer (Done when)', () => {
    it('lets HQ approve once the comment window has closed without a comment', async () => {
      const student = await newStudent(franchiseA);
      const { value } = await request(student, franchiseC);
      await accept(value.id, franchiseC, adminC);
      expect(await problemOf(approve(value.id))).toEqual({
        status: 409,
        code: 'sis.transfer_comment_window_open',
      });
      await closeCommentWindow(value.id);
      expect(await problemOf(comment(value.id, franchiseA, adminA))).toEqual({
        status: 409,
        code: 'sis.transfer_comment_closed',
      });
      const approved = await approve(value.id);
      expect(approved.value.status).toBe('completed');
      expect(approved.value.senderCommentCode).toBeNull();
    });

    it('keeps the old franchise while it still serves another program of the student', async () => {
      const student = await newStudent(franchiseA);
      // A second program through the same franchise shares its one link.
      const second = await newStudent(franchiseA, student.studentId, false);
      // A course of the program that moves, delivered by the old franchise.
      const body = {
        programEnrollmentId: student.programEnrollmentId,
        courseOfferingId: offerings.ex101!,
      };
      const added = await addCourseEnrollment(
        api.writer,
        await writeOf(registrar, ADD, body),
        student.studentId,
        body,
      );
      const courseId = added.value.courseEnrollments[0]!.id;
      expect(await franchiseReadsCourse(adminA, franchiseA, courseId)).toBe(1);
      const { value } = await request(student, franchiseB);
      await accept(value.id, franchiseB, adminB);
      await comment(value.id, franchiseA, adminA);
      await approve(value.id);
      const open = await ownerRead<{ tenant_id: string }>(
        ['sis.student_tenant_links'],
        `SELECT tenant_id::text FROM sis.student_tenant_links
          WHERE student_id = $1 AND valid_to IS NULL`,
        [student.studentId],
      );
      expect(open.map((row) => row.tenant_id).sort()).toEqual([franchiseA, franchiseB].sort());
      // The old franchise reads only the program it still serves.
      expect(await franchiseReadsEnrollment(adminA, franchiseA, second.programEnrollmentId)).toBe(
        1,
      );
      expect(await franchiseReadsEnrollment(adminA, franchiseA, student.programEnrollmentId)).toBe(
        0,
      );
      // Its course rows follow it (security review), and the receiving
      // franchise never reads a course another franchise delivered.
      expect(await franchiseReadsCourse(adminA, franchiseA, courseId)).toBe(0);
      expect(await franchiseReadsCourse(adminB, franchiseB, courseId)).toBe(0);
      // The student still reads their own course.
      const own = await withTransactionContext(
        api.reader,
        { tenantIds: [], personId: student.studentId, scopeAll: false },
        (tx) =>
          tx.execute<{ id: string }>(
            sql`SELECT id::text FROM sis.course_enrollments WHERE id = ${courseId}::uuid`,
          ),
      );
      expect(own.rows).toHaveLength(1);

      // The second program ends later: the old franchise keeps its link to
      // the record it delivered (domain review), and the repair leaves it.
      await asMigrator(async (client) => {
        await client.query('ALTER TABLE sis.program_enrollments NO FORCE ROW LEVEL SECURITY');
        await client.query(
          `UPDATE sis.program_enrollments SET status = 'withdrawn' WHERE id = $1`,
          [second.programEnrollmentId],
        );
        await client.query('ALTER TABLE sis.program_enrollments FORCE ROW LEVEL SECURITY');
      });
      await repairTransferLinks(worker.writerPool);
      expect(await openLinks(student.studentId)).toEqual([franchiseA, franchiseB].sort());
    });

    it('repairs a link of the old franchise that a race left open', async () => {
      const student = await newStudent(franchiseA);
      const { value } = await request(student, franchiseB);
      await accept(value.id, franchiseB, adminB);
      await comment(value.id, franchiseA, adminA);
      await approve(value.id);
      expect(await openLinks(student.studentId)).toEqual([franchiseB]);
      // A delivering link to the old franchise written after the move.
      await asDefinerOwner('fn_sis_links', (client) =>
        client.query(
          `INSERT INTO sis.student_tenant_links (student_id, tenant_id, valid_from, reason,
                                                 source_type, source_id)
           VALUES ($1, $2, now(), 'delivering', 'program_enrollment', $3)`,
          [student.studentId, franchiseA, student.programEnrollmentId],
        ),
      );
      expect(await repairTransferLinks(worker.writerPool)).toBeGreaterThanOrEqual(1);
      expect(await openLinks(student.studentId)).toEqual([franchiseB]);
    });
  });

  describe('effective dates (OPS-06)', () => {
    it('keeps a future-dated approval until its day, then the worker completes it', async () => {
      const student = await newStudent(franchiseA);
      const { value } = await request(student, franchiseC);
      await accept(value.id, franchiseC, adminC);
      await comment(value.id, franchiseA, adminA);
      expect(await problemOf(approve(value.id, registrar2, daysFromNow(400)))).toEqual({
        status: 422,
        code: 'sis.transfer_effective_invalid',
      });
      const approved = await approve(value.id, registrar2, daysFromNow(2));
      expect(approved.value).toMatchObject({ status: 'approved', completedAt: null });
      expect(await openLinks(student.studentId)).toEqual([franchiseA]);
      // Comments close with the approval; a second request stays refused.
      expect(await problemOf(comment(value.id, franchiseA, adminA))).toEqual({
        status: 409,
        code: 'sis.transfer_not_open',
      });
      expect(await problemOf(request(student, franchiseB))).toEqual({
        status: 409,
        code: 'sis.transfer_exists',
      });
      expect(await completeDueTransfers(worker.writerPool)).toBe(0);
      // The day comes.
      await asMigrator(async (client) => {
        await client.query('ALTER TABLE sis.transfers DISABLE TRIGGER guard_change');
        await client.query('ALTER TABLE sis.transfers NO FORCE ROW LEVEL SECURITY');
        await client.query(`UPDATE sis.transfers SET effective_at = approved_at WHERE id = $1`, [
          value.id,
        ]);
        await client.query('ALTER TABLE sis.transfers FORCE ROW LEVEL SECURITY');
        await client.query('ALTER TABLE sis.transfers ENABLE TRIGGER guard_change');
      });
      expect(await completeDueTransfers(worker.writerPool)).toBeGreaterThanOrEqual(1);
      expect(await openLinks(student.studentId)).toEqual([franchiseC]);
      const [done] = (await readOwnTransfers(api.reader, student.studentId)).items;
      expect(done).toMatchObject({ id: value.id, status: 'completed' });
      expect(done!.completedAt).not.toBeNull();
      const events = await ownerRead<{ event: string; actor: string | null }>(
        ['sis.transfer_events'],
        `SELECT event, actor_id::text AS actor FROM sis.transfer_events
          WHERE transfer_id = $1 ORDER BY created_at, id`,
        [value.id],
      );
      expect(events.at(-1)).toEqual({ event: 'completed', actor: null });
    });

    it('refuses a request when the serving franchise holds no link', async () => {
      const student = await newStudent(franchiseA, randomUUID(), false);
      expect(await problemOf(request(student, franchiseB))).toEqual({
        status: 409,
        code: 'sis.transfer_source_not_serving',
      });
    });

    it('keeps the transfer rows away from direct student reads', async () => {
      const student = await newStudent(franchiseA);
      await request(student, franchiseB);
      const failure = await withTransactionContext(
        api.reader,
        { tenantIds: [], personId: student.studentId, scopeAll: false },
        (tx) => tx.execute(sql`SELECT requested_by FROM sis.transfers`),
      ).then(
        () => 'read',
        (error: Error) => error.message,
      );
      expect(failure).not.toBe('read');
    });
  });

  describe('separation of duties (security review)', () => {
    let dual: FakePerson;

    beforeAll(async () => {
      // A registrar who is also franchise C's admin.
      dual = await hqHolder('registrar');
      await franchiseAdmin(franchiseC, 'dual', dual);
    });

    it('never lets the requester answer, nor the acceptor approve', async () => {
      const student = await newStudent(franchiseA);
      const { value } = await request(student, franchiseC, dual);
      expect(await problemOf(accept(value.id, franchiseC, dual))).toEqual({
        status: 403,
        code: 'sis.transfer_self_approval',
      });
      await accept(value.id, franchiseC, adminC);
      expect(await problemOf(approve(value.id, dual))).toEqual({
        status: 403,
        code: 'sis.transfer_self_approval',
      });
      await rejectTransfer(
        api.writer,
        await writeOf(registrar2, REJECT, { reasonCode: 'other_reason' }),
        value.id,
        'other_reason',
      );

      const other = await newStudent(franchiseA);
      const second = await request(other, franchiseC);
      await accept(second.value.id, franchiseC, dual);
      expect(await problemOf(approve(second.value.id, dual))).toEqual({
        status: 403,
        code: 'sis.transfer_self_approval',
      });
      await comment(second.value.id, franchiseA, adminA);
      expect((await approve(second.value.id)).value.status).toBe('completed');
    });

    it('never lets the sending franchise commenter approve', async () => {
      const student = await newStudent(franchiseC);
      const { value } = await request(student, franchiseB);
      await accept(value.id, franchiseB, adminB);
      await comment(value.id, franchiseC, dual);
      expect(await problemOf(approve(value.id, dual))).toEqual({
        status: 403,
        code: 'sis.transfer_self_approval',
      });
      expect((await approve(value.id)).value.status).toBe('completed');
    });

    it('backs the separation with constraints on the row', async () => {
      const student = await newStudent(franchiseA);
      const { value } = await request(student, franchiseC);
      const failure = await asMigrator(async (client) => {
        await client.query('ALTER TABLE sis.transfers NO FORCE ROW LEVEL SECURITY');
        await client.query(
          `UPDATE sis.transfers SET status = 'accepted', accepted_by = requested_by,
                                    accepted_at = now() WHERE id = $1`,
          [value.id],
        );
        return 'updated';
      }).catch((error: Error) => error.message);
      expect(failure).toMatch(/transfers_acceptor_not_requester/);
    });
  });

  describe('declines, rejections and refusals', () => {
    it('lets the receiving franchise decline, after which a new request may be made', async () => {
      const student = await newStudent(franchiseA);
      const { value } = await request(student, franchiseC);
      const body = { reasonCode: 'no_capacity' as const };
      const declined = await declineTransfer(
        api.writer,
        await writeOf(adminC, DECLINE, body),
        franchiseC,
        value.id,
        body.reasonCode,
      );
      expect(declined.value.status).toBe('declined');
      expect(await problemOf(approve(value.id))).toEqual({
        status: 409,
        code: 'sis.transfer_not_accepted',
      });
      const again = await request(student, franchiseB);
      expect(again.value.status).toBe('requested');
      const reject = { reasonCode: 'student_withdrew_request' as const };
      const rejected = await rejectTransfer(
        api.writer,
        await writeOf(registrar2, REJECT, reject),
        again.value.id,
        reject.reasonCode,
      );
      expect(rejected.value).toMatchObject({
        status: 'rejected',
        decisionReasonCode: 'student_withdrew_request',
      });
      expect(await problemOf(accept(again.value.id, franchiseB, adminB))).toEqual({
        status: 409,
        code: 'sis.transfer_not_open',
      });
    });

    it('runs the enrollment gate for the receiving franchise and refuses bad targets', async () => {
      const student = await newStudent(franchiseA);
      expect(await problemOf(request(student, randomUUID()))).toEqual({
        status: 409,
        code: 'core.tenant_not_found',
      });
      expect(await problemOf(request(student, franchiseA))).toEqual({
        status: 422,
        code: 'sis.transfer_target_invalid',
      });
      // A franchise admin cannot request a transfer.
      expect(await problemOf(request(student, franchiseB, adminA))).toEqual({
        status: 403,
        code: 'sis.permission_denied',
      });
    });

    it('never lets a registrar transfer their own record', async () => {
      const own = await newStudent(franchiseA, registrar2.personId);
      expect(await problemOf(request(own, franchiseB, registrar2))).toEqual({
        status: 403,
        code: 'sis.self_approval',
      });
    });

    it('keeps the comment limit as a versioned setting of 10 working days', async () => {
      const { rows } = await withTransactionContext(
        api.reader,
        { tenantIds: [HQ_TENANT_ID], personId: registrar.personId, scopeAll: false },
        (tx) =>
          tx.execute<{ comment_working_days: number }>(
            sql`SELECT comment_working_days FROM sis.transfer_settings ORDER BY effective_from`,
          ),
      );
      expect(rows).toEqual([{ comment_working_days: 10 }]);
    });
  });
});
