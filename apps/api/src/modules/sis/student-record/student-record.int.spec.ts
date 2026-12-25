import { randomUUID } from 'node:crypto';
import { HttpException } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import {
  HQ_TENANT_ID,
  MIGRATOR_ROLE,
  idempotencyRequestHash,
  loadCallerAccess,
  personKeyId,
  withTransactionContext,
  type DatabaseClients,
  type IdempotencyRequest,
  type OperationalAlert,
} from '../../../platform/index.js';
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
import { connect, createTestClients } from '../../../platform/db/testing/test-database.js';
import { LocalKeyStore } from '../../../platform/key-store/testing/local-key-store.js';
import {
  TICKET_KEY_SWEEP,
  closeTicket,
  destroyTicketKeysForErasure,
  openApplicantTicket,
  readMyTicket,
  readStaffTicket,
  routeWaitingSensitiveCases,
} from '../../services/index.js';
import { runRowKeySweep } from '../../../platform/index.js';
import { endAccommodation, replaceAccommodation } from './application/accommodation-changes.js';
import {
  ACCOMMODATION_KEY_SWEEP,
  destroyAccommodationKeys,
  exportAccommodations,
} from './application/accommodation-privacy.js';
import {
  readAcademicHistory,
  readAccommodations,
  recordAccommodation,
  selfReader,
  staffReader,
} from './application/student-record.js';

// The student record against the migrated database (Milestone 1 task 67
// "Done when"; CMS-SIS-01, NFR-06; D4, D15; Decisions 46; migrations
// 20261230700000 to 20261230700600): a student cannot view another record;
// a franchise without a link sees nothing; an accommodation is hidden from
// every role except the HQ registrar and the student; a new accommodation
// type is added by reference data without code; after a link closes the old
// franchise loses read access and the student keeps it.
//
// The structure and the student records are set up as their owners, as the
// earlier tasks' definers would leave them; the accessibility case goes
// through task 55's own steps. Every person and value is fake.

const DB = 'scratch_student_record';
const PROGRAM_VERSION = '019b2a01-0000-7000-8000-000000000412';
const EX101_V1 = '019b2a01-0000-7000-8000-000000000302';
const EX101 = '019b2a01-0000-7000-8000-000000000301';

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

const RECORD = 'POST /v1/accessibility-cases/:ticketId/accommodations';

describe('the student record (M1-67, CMS-SIS-01)', () => {
  const keyStore = new LocalKeyStore({ nodeEnv: 'test' });
  const alerts: OperationalAlert[] = [];
  let api: DatabaseClients;
  let worker: DatabaseClients;
  let seeded: SeededOperator;
  let registrar: FakePerson;
  let specialist: FakePerson;
  let franchise: string;
  let intakeId: string;
  let offeringId: string;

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

  async function hqHolder(roleCode: string, label: string): Promise<FakePerson> {
    const person = await registerFakePerson(api, keyStore, fakeEmail(label));
    const membershipId = randomUUID();
    await asOwnerRole(DB, 'fn_core_memberships', (client) =>
      client.query(
        `INSERT INTO core.memberships (tenant_id, id, person_id, kind, origin, valid_from)
         VALUES ($1, $2, $3, 'staff', 'seed', now() - interval '1 day')`,
        [HQ_TENANT_ID, membershipId, person.personId],
      ),
    );
    await bootstrapGrant(DB, {
      tenantId: HQ_TENANT_ID,
      membershipId,
      roleCode,
      requestedBy: seeded.runbookA.personId,
      approvedBy: seeded.runbookB.personId,
    });
    return person;
  }

  async function staffOf(person: FakePerson) {
    const access = await loadCallerAccess(api.writer, person.personId);
    return staffReader({ personId: person.personId, tenantIds: access.tenantIds });
  }

  async function writeOf(person: FakePerson, body: unknown) {
    const access = await loadCallerAccess(api.writer, person.personId);
    return {
      caller: { personId: person.personId, tenantIds: access.tenantIds },
      idempotency: idem(RECORD, body),
    };
  }

  /**
   * A student (the person id) with an accepted application, its program
   * enrollment, one course attempt and one approved transfer credit, linked
   * to `tenantId`. Rows are written as the tables' owners, RLS lifted for
   * the load only.
   */
  async function newStudent(studentId: string, tenantId: string) {
    const applicationId = randomUUID();
    const dekId = await keyStore.createDataKey();
    const answers = Buffer.from(
      (
        await keyStore.encrypt(
          personKeyId(dekId),
          Buffer.from(
            JSON.stringify({
              countryOfResidence: 'XA',
              birthDate: '2000-05-20',
              highestQualification: 'Example secondary diploma',
              alternativeVerification: null,
            }),
            'utf8',
          ),
        )
      ).bytes,
    );
    return asMigrator(async (client) => {
      const tables = [
        'admissions.applications',
        'sis.students',
        'sis.program_enrollments',
        'sis.student_tenant_links',
        'sis.course_enrollments',
        'sis.external_credits',
      ];
      for (const table of tables) {
        await client.query(`ALTER TABLE ${table} NO FORCE ROW LEVEL SECURITY`);
      }
      // Test-only, in this scratch database: the accepted application is
      // loaded as its table owner without its timeline trigger (the
      // admissions steps themselves are tested in modules/admissions).
      await client.query('ALTER TABLE admissions.applications DISABLE TRIGGER record_status');
      await client.query(
        `INSERT INTO admissions.applications (id, person_id, catalog_entry_id, intake_id,
           program_version_id, handling_tenant_id, application_number, policy_version_id,
           policy_accepted_at, answers_dek_id, form_answers_enc, status, submitted_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now(), $9, $10, 'accepted', now())`,
        [
          applicationId,
          studentId,
          randomUUID(),
          intakeId,
          PROGRAM_VERSION,
          tenantId,
          `A2026-${String(Math.floor(Math.random() * 1e9)).padStart(9, '0')}`,
          randomUUID(),
          dekId,
          answers,
        ],
      );
      await client.query(
        `INSERT INTO sis.students (student_id, student_number) VALUES ($1, $2)
         ON CONFLICT (student_id) DO NOTHING`,
        [studentId, `S${String(Math.floor(Math.random() * 1e9)).padStart(9, '0')}`],
      );
      const { rows } = await client.query<{ id: string }>(
        `INSERT INTO sis.program_enrollments (student_id, program_version_id, intake_id,
           enrolled_via_tenant_id, application_id, program_authorization_id, started_on)
         VALUES ($1, $2, $3, $4, $5, $6, current_date) RETURNING id::text`,
        [studentId, PROGRAM_VERSION, intakeId, tenantId, applicationId, randomUUID()],
      );
      const programEnrollmentId = rows[0]!.id;
      await client.query(
        `INSERT INTO sis.student_tenant_links (student_id, tenant_id, valid_from, reason,
           source_type, source_id)
         VALUES ($1, $2, now() - interval '1 day', 'delivering', 'program_enrollment', $3)`,
        [studentId, tenantId, programEnrollmentId],
      );
      await client.query(
        `INSERT INTO sis.course_enrollments (student_id, program_enrollment_id, course_offering_id,
           course_id, course_version_id, session_id, delivering_tenant_id, attempt_no,
           repeat_code, created_by)
         SELECT $1, $2, o.id, $3, o.course_version_id, o.session_id, $4, 1, 'first', $1
           FROM sis.course_offerings o WHERE o.id = $5`,
        [studentId, programEnrollmentId, EX101, tenantId, offeringId],
      );
      await client.query(
        `INSERT INTO sis.external_credits (student_id, program_enrollment_id, source_institution,
           source_course_code, credits_x100, credit_type, equivalent_course_id,
           equivalent_course_version_id, credit_basis, approved_by, approved_at,
           credit_transfer_request_id)
         VALUES ($1, $2, 'Example Institute of Study', 'EXS-101', 750, 'ects', $3, $4,
                 'transfer', $5, now(), $6)`,
        [studentId, programEnrollmentId, EX101, EX101_V1, registrar.personId, randomUUID()],
      );
      await client.query('ALTER TABLE admissions.applications ENABLE TRIGGER record_status');
      // The deferred foreign key checks run now, so RLS can be forced again.
      await client.query('SET CONSTRAINTS ALL IMMEDIATE');
      for (const table of tables) {
        await client.query(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`);
      }
      return { studentId, programEnrollmentId };
    });
  }

  async function auditOf(targetId: string): Promise<{ action: string; reason: string | null }[]> {
    const sealer = await connect('app_audit_sealer', DB);
    try {
      const { rows } = await sealer.query<{ action: string; reason_code: string | null }>(
        `SELECT action, reason_code FROM audit.events
          WHERE target_id = $1 OR subject_person_id = $1 ORDER BY recorded_at`,
        [targetId],
      );
      return rows.map((row) => ({ action: row.action, reason: row.reason_code }));
    } finally {
      await sealer.end();
    }
  }

  /** An accessibility case of `requester`, routed to the specialist and closed as `outcome`. */
  async function agreedCase(
    requester: FakePerson,
    outcome: 'accommodation_agreed' | 'accommodation_declined' | null = 'accommodation_agreed',
  ): Promise<string> {
    const input = {
      kind: 'accessibility' as const,
      topic: 'assessment_arrangements',
      priority: 'standard' as const,
      description: 'Example request for extra time in example assessments.',
    };
    const opened = await openApplicantTicket(
      api.writer,
      keyStore,
      (raised) => alerts.push(raised),
      { personId: requester.personId, idempotency: idem('POST /v1/me/tickets', input) },
      input,
    );
    const ticketId = opened.body.id;
    await routeWaitingSensitiveCases(worker.writerPool, (raised) => alerts.push(raised));
    if (outcome === null) return ticketId;
    await closeCase(ticketId, outcome);
    return ticketId;
  }

  /** The specialist closes an accessibility case with its outcome. */
  async function closeCase(
    ticketId: string,
    outcome: 'accommodation_agreed' | 'accommodation_declined',
  ): Promise<void> {
    const access = await loadCallerAccess(api.writer, specialist.personId);
    const caller = { personId: specialist.personId, tenantIds: access.tenantIds };
    const detail = await readStaffTicket(
      api.writer,
      keyStore,
      caller,
      { role: 'specialist' },
      ticketId,
    );
    await closeTicket(
      api.writer,
      keyStore,
      { caller, idempotency: idem('POST /v1/sensitive-cases/{ticketId}/closure') },
      { role: 'specialist' },
      ticketId,
      { outcome, rowVersion: detail.rowVersion },
    );
  }

  beforeAll(async () => {
    api = createTestClients('app_api', DB);
    worker = createTestClients('app_worker', DB);
    seeded = await seedOperator(DB, api, keyStore);
    registrar = await hqHolder('registrar', 'registrar');
    specialist = await hqHolder('support_specialist', 'specialist');
    franchise = await createNetworkTenant(DB, 'franchise', HQ_TENANT_ID, 'Example Franchise R');
    await asMigrator(async (client) => {
      const by = registrar.personId;
      const { rows: calendar } = await client.query<{ id: string }>(
        `INSERT INTO sis.academic_calendars (code, name, created_by, updated_by)
         VALUES ('EX-CAL-67', 'Example calendar (task 67)', $1, $1) RETURNING id::text`,
        [by],
      );
      const { rows: session } = await client.query<{ id: string }>(
        `INSERT INTO sis.academic_sessions (calendar_id, session_type, code, name, starts_on,
           ends_on, timezone, created_by, updated_by)
         VALUES ($1, 'term', 'T67', 'Example term 67', current_date - 5, current_date + 90,
                 'UTC', $2, $2) RETURNING id::text`,
        [calendar[0]!.id, by],
      );
      const { rows: intake } = await client.query<{ id: string }>(
        `INSERT INTO sis.intakes (program_version_id, session_id, application_deadline,
           created_by, updated_by)
         VALUES ($1, $2, now() - interval '6 days', $3, $3) RETURNING id::text`,
        [PROGRAM_VERSION, session[0]!.id, by],
      );
      intakeId = intake[0]!.id;
      const { rows: offering } = await client.query<{ id: string }>(
        `INSERT INTO sis.course_offerings (course_version_id, session_id, delivery_mode,
           created_by, updated_by)
         VALUES ($1, $2, 'async', $3, $3) RETURNING id::text`,
        [EX101_V1, session[0]!.id, by],
      );
      offeringId = offering[0]!.id;
    });
  }, 180_000);

  afterAll(async () => {
    await worker?.close();
    await api?.close();
  });

  describe('academic history (CMS-SIS-01)', () => {
    it('shows the student their own history, read-only, with the admission evidence', async () => {
      const student = await newStudent(randomUUID(), franchise);
      const history = await readAcademicHistory(
        api.reader,
        keyStore,
        selfReader(student.studentId),
        student.studentId,
      );
      expect(history!.programs).toHaveLength(1);
      expect(history!.programs[0]!.admission).toMatchObject({
        highestQualification: 'Example secondary diploma',
        documents: [],
      });
      expect(history!.courses).toEqual([
        expect.objectContaining({ courseCode: 'EX101', attemptNo: 1, status: 'enrolled' }),
      ]);
      expect(history!.externalCredits).toEqual([
        expect.objectContaining({ equivalentCourseCode: 'EX101', creditBasis: 'transfer' }),
      ]);
      // The student's own read is not audited (it is theirs).
      expect((await auditOf(student.studentId)).map((row) => row.action)).not.toContain(
        'sis.academic_history.read',
      );
    });

    it('lets the HQ registrar read it, audited, and nobody else', async () => {
      const student = await newStudent(randomUUID(), franchise);
      const other = await newStudent(randomUUID(), franchise);
      const read = await readAcademicHistory(
        api.writer,
        keyStore,
        await staffOf(registrar),
        student.studentId,
      );
      expect(read!.studentId).toBe(student.studentId);
      expect((await auditOf(student.studentId)).map((row) => row.action)).toContain(
        'sis.academic_history.read',
      );
      // A student cannot view another record (CMS-SIS-01 acceptance).
      expect(
        await problemOf(
          readAcademicHistory(api.reader, keyStore, selfReader(other.studentId), student.studentId),
        ),
      ).toEqual({ status: 403, code: 'sis.permission_denied' });
      // HQ staff without the registrar's code, and the specialist, are refused.
      for (const person of [seeded.operator, specialist]) {
        expect(
          await problemOf(
            readAcademicHistory(api.writer, keyStore, await staffOf(person), student.studentId),
          ),
        ).toEqual({ status: 403, code: 'sis.permission_denied' });
      }
      // An unknown student is not found for the registrar.
      expect(
        await readAcademicHistory(api.writer, keyStore, await staffOf(registrar), randomUUID()),
      ).toBeUndefined();
    });

    it('keeps a franchise to its linked students; after the link closes the student keeps access', async () => {
      const student = await newStudent(randomUUID(), franchise);
      const otherFranchise = await createNetworkTenant(
        DB,
        'franchise',
        HQ_TENANT_ID,
        'Example Franchise S',
      );
      const seenBy = (tenantId: string) =>
        withTransactionContext(
          api.reader,
          { tenantIds: [tenantId], personId: randomUUID(), scopeAll: false },
          async (tx) =>
            (
              await tx.execute<{ programs: number; courses: number }>(
                sql`SELECT (SELECT count(*)::int FROM sis.program_enrollments
                             WHERE student_id = ${student.studentId}::uuid) AS programs,
                           (SELECT count(*)::int FROM sis.course_enrollments
                             WHERE student_id = ${student.studentId}::uuid) AS courses`,
              )
            ).rows[0]!,
        );
      expect(await seenBy(franchise)).toEqual({ programs: 1, courses: 1 });
      // A franchise without a link sees nothing at the table level (no
      // franchise route exists yet, task 67b).
      expect(await seenBy(otherFranchise)).toEqual({ programs: 0, courses: 0 });
      // The link closes (a transfer or teach-out, task 30).
      await asMigrator(async (client) => {
        await client.query('SET LOCAL ROLE fn_sis_links');
        await client.query(
          `UPDATE sis.student_tenant_links SET valid_to = now()
            WHERE student_id = $1 AND valid_to IS NULL`,
          [student.studentId],
        );
      });
      expect(await seenBy(franchise)).toEqual({ programs: 0, courses: 0 });
      const own = await readAcademicHistory(
        api.reader,
        keyStore,
        selfReader(student.studentId),
        student.studentId,
      );
      expect(own!.programs).toHaveLength(1);
      expect(own!.courses).toHaveLength(1);
    });
  });

  describe('accommodations (NFR-06, D15, Decisions 46)', () => {
    let requester: FakePerson;
    let ticketId: string;

    beforeAll(async () => {
      requester = await registerFakePerson(api, keyStore, fakeEmail('student-requester'));
      await newStudent(requester.personId, franchise);
      ticketId = await agreedCase(requester);
    });

    it('records an accommodation from the agreed case; only the registrar and the student read it', async () => {
      const body = {
        accommodationType: 'extra_time_25',
        details: 'Example: a quiet room for timed work (fake).',
      };
      const recorded = await recordAccommodation(
        api.writer,
        keyStore,
        await writeOf(specialist, body),
        ticketId,
        body,
      );
      const expected = {
        id: recorded.id,
        accommodationType: 'extra_time_25',
        extraTimeBp: 2500,
        details: 'Example: a quiet room for timed work (fake).',
      };
      expect(
        await readAccommodations(
          api.writer,
          keyStore,
          await staffOf(registrar),
          requester.personId,
        ),
      ).toEqual([expect.objectContaining(expected)]);
      expect(
        await readAccommodations(
          api.writer,
          keyStore,
          selfReader(requester.personId),
          requester.personId,
        ),
      ).toEqual([expect.objectContaining(expected)]);
      // Hidden from every other role: HQ staff, the specialist who recorded
      // it, a franchise, another student.
      const franchiseReader = {
        personId: randomUUID(),
        context: { tenantIds: [franchise], personId: randomUUID(), scopeAll: false },
      };
      for (const reader of [
        await staffOf(seeded.operator),
        await staffOf(specialist),
        franchiseReader,
        selfReader(randomUUID()),
      ]) {
        expect(
          await problemOf(readAccommodations(api.writer, keyStore, reader, requester.personId)),
        ).toEqual({ status: 403, code: 'sis.permission_denied' });
      }
      // No login role reads the table directly.
      const direct = await withTransactionContext(
        api.writer,
        selfReader(requester.personId).context,
        (tx) => tx.execute(sql`SELECT 1 FROM sensitive.accommodations`),
      ).then(
        () => 'read',
        () => 'refused',
      );
      expect(direct).toBe('refused');
      // Every read is audited, with codes only: never the type or details.
      const audit = await auditOf(requester.personId);
      expect(audit.filter((row) => row.action === 'sis.accommodation.read')).toEqual([
        { action: 'sis.accommodation.read', reason: 'registrar' },
        { action: 'sis.accommodation.read', reason: 'self' },
      ]);
      expect(JSON.stringify(audit)).not.toContain('extra_time');
      // No accommodation event has a subject (security review): the recorded
      // event targets the accommodation, never the student; a read event
      // targets the student but is written whether or not a row exists.
      const sealer = await connect('app_audit_sealer', DB);
      try {
        const { rows } = await sealer.query<{ subject: string | null }>(
          `SELECT subject_person_id::text AS subject FROM audit.events
            WHERE action IN ('sis.accommodation.recorded', 'sis.accommodation.read')
              AND (target_id = $1 OR target_id = $2)`,
          [recorded.id, requester.personId],
        );
        expect(rows.length).toBeGreaterThanOrEqual(3);
        expect(rows.every((row) => row.subject === null)).toBe(true);
      } finally {
        await sealer.end();
      }
      // The same type of the same case is recorded once.
      expect(
        await problemOf(
          recordAccommodation(
            api.writer,
            keyStore,
            await writeOf(specialist, body),
            ticketId,
            body,
          ),
        ),
      ).toEqual({ status: 409, code: 'sis.accommodation_exists' });
    });

    it('takes a new accommodation type from reference data, without code', async () => {
      const body = { accommodationType: 'example_rest_breaks' };
      expect(
        await problemOf(
          recordAccommodation(
            api.writer,
            keyStore,
            await writeOf(specialist, body),
            ticketId,
            body,
          ),
        ),
      ).toEqual({ status: 422, code: 'sis.accommodation_type_unknown' });
      const sync = await connect('app_refdata_sync', DB);
      try {
        await sync.query(
          `INSERT INTO ref.accommodation_types (code, label, extra_time_bp, status)
           VALUES ('example_rest_breaks', 'Example: rest breaks in timed work (fake)', NULL,
                   'active')`,
        );
      } finally {
        await sync.end();
      }
      const recorded = await recordAccommodation(
        api.writer,
        keyStore,
        await writeOf(specialist, body),
        ticketId,
        body,
      );
      expect(recorded.id).toMatch(/^[0-9a-f-]{36}$/);
    });

    it('refuses a case that is not agreed, and anyone but the holding specialist', async () => {
      const body = { accommodationType: 'extra_time_25' };
      const declined = await agreedCase(requester, 'accommodation_declined');
      expect(
        await problemOf(
          recordAccommodation(
            api.writer,
            keyStore,
            await writeOf(specialist, body),
            declined,
            body,
          ),
        ),
      ).toEqual({ status: 409, code: 'services.accommodation_not_agreed' });
      // The registrar holds no case: refused in the database too (D3).
      const access = await loadCallerAccess(api.writer, registrar.personId);
      const denied = await withTransactionContext(
        api.writer,
        staffContext(registrar.personId, access.tenantIds),
        (tx) =>
          tx.execute(
            sql`SELECT sis.record_accommodation(${ticketId}::uuid, 'extra_time_25',
                                                ${randomUUID()}::uuid, NULL, NULL, NULL)`,
          ),
      ).catch((error: Error) => (error.cause as Error | undefined)?.message ?? error.message);
      expect(String(denied)).toContain('sis.permission_denied');
    });
  });

  describe('ending, correcting and erasing an accommodation (M1-67c, SEC-08, D14)', () => {
    let requester: FakePerson;
    let ticketId: string;
    let privacyOfficer: FakePerson;

    async function record(type: string, details?: string): Promise<string> {
      const body =
        details === undefined ? { accommodationType: type } : { accommodationType: type, details };
      return (
        await recordAccommodation(
          api.writer,
          keyStore,
          await writeOf(specialist, body),
          ticketId,
          body,
        )
      ).id;
    }

    async function read() {
      return readAccommodations(api.writer, keyStore, await staffOf(registrar), requester.personId);
    }

    /** Loads a row as the table owner (RLS lifted for the load only), as the earlier steps would. */
    async function asOwner(
      table: string,
      text: string,
      values: unknown[],
      withoutTriggers = false,
    ): Promise<void> {
      await asMigrator(async (client) => {
        await client.query(`ALTER TABLE ${table} NO FORCE ROW LEVEL SECURITY`);
        if (withoutTriggers) await client.query(`ALTER TABLE ${table} DISABLE TRIGGER USER`);
        await client.query(text, values);
        if (withoutTriggers) await client.query(`ALTER TABLE ${table} ENABLE TRIGGER USER`);
        await client.query(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`);
      });
    }

    async function privacyRequest(
      kind: 'erase' | 'access',
      status: string,
      subjectId: string = requester.personId,
    ): Promise<string> {
      const id = randomUUID();
      await asMigrator(async (client) => {
        await client.query('ALTER TABLE privacy.dsr_requests NO FORCE ROW LEVEL SECURITY');
        await client.query('ALTER TABLE privacy.dsr_requests DISABLE TRIGGER USER');
        await client.query(
          `INSERT INTO privacy.dsr_requests (tenant_id, id, subject_person_id, requested_by, kind,
             received_via, due_at, status, approved_by, approved_at)
           VALUES ($1, $2, $3, $3, $4, 'self_service', now() + interval '30 days', $5,
                   CASE WHEN $5 = 'approved' THEN $6::uuid END,
                   CASE WHEN $5 = 'approved' THEN now() END)`,
          [HQ_TENANT_ID, id, subjectId, kind, status, registrar.personId],
        );
        await client.query('ALTER TABLE privacy.dsr_requests ENABLE TRIGGER USER');
        await client.query('ALTER TABLE privacy.dsr_requests FORCE ROW LEVEL SECURITY');
      });
      return id;
    }

    const END = 'POST /v1/students/:studentId/accommodations/:accommodationId/end';

    beforeAll(async () => {
      privacyOfficer = await hqHolder('privacy_officer', 'privacy-officer');
      requester = await registerFakePerson(api, keyStore, fakeEmail('student-lifecycle'));
      await newStudent(requester.personId, franchise);
      ticketId = await agreedCase(requester);
    });

    it('ends one by the registrar and corrects one by the specialist, append-only and audited', async () => {
      const ended = await record('extra_time_25', 'Example: a quiet room (fake).');
      const endBody = { reasonCode: 'no_longer_needed' as const };
      const registrarWrite = {
        ...(await writeOf(registrar, endBody)),
        idempotency: idem(END, endBody),
      };
      await endAccommodation(
        api.writer,
        registrarWrite,
        { accommodationId: ended, studentId: requester.personId },
        endBody,
      );
      // A replay answers the same; a second ending is refused.
      await endAccommodation(
        api.writer,
        registrarWrite,
        { accommodationId: ended, studentId: requester.personId },
        endBody,
      );
      expect(
        await problemOf(
          endAccommodation(
            api.writer,
            { ...(await writeOf(registrar, endBody)), idempotency: idem(END, endBody) },
            { accommodationId: ended, studentId: requester.personId },
            endBody,
          ),
        ),
      ).toEqual({ status: 409, code: 'sis.accommodation_ended' });
      // The same type of the case may be recorded again once a correction
      // names it; an original is still once per case and type.
      const sync = await connect('app_refdata_sync', DB);
      try {
        await sync.query(
          `INSERT INTO ref.accommodation_types (code, label, extra_time_bp, status)
           VALUES ('example_extra_time_50', 'Example: 50 % extra time (fake)', 5000, 'active')
           ON CONFLICT DO NOTHING`,
        );
      } finally {
        await sync.end();
      }
      const wrong = await record('example_extra_time_50');
      const fix = { accommodationType: 'extra_time_25', details: 'Example: corrected (fake).' };
      const replaced = await replaceAccommodation(
        api.writer,
        keyStore,
        await writeOf(specialist, fix),
        { accommodationId: wrong, ticketId },
        fix,
      );
      const rows = await read();
      expect(rows.find((row) => row.id === ended)).toMatchObject({
        endReason: 'no_longer_needed',
        detailsErased: false,
      });
      expect(rows.find((row) => row.id === ended)?.endedAt).not.toBeNull();
      expect(rows.find((row) => row.id === wrong)).toMatchObject({ endReason: 'replaced' });
      expect(rows.find((row) => row.id === replaced.id)).toMatchObject({
        replacesId: wrong,
        accommodationType: 'extra_time_25',
        extraTimeBp: 2500,
        details: 'Example: corrected (fake).',
        endedAt: null,
      });
      // A replaced row is not changed twice.
      expect(
        await problemOf(
          replaceAccommodation(
            api.writer,
            keyStore,
            await writeOf(specialist, fix),
            { accommodationId: wrong, ticketId },
            fix,
          ),
        ),
      ).toEqual({ status: 409, code: 'sis.accommodation_ended' });
      expect((await auditOf(ended)).map((row) => row.action)).toContain('sis.accommodation.ended');
      expect(await auditOf(replaced.id)).toContainEqual({
        action: 'sis.accommodation.replaced',
        reason: 'specialist',
      });
    });

    it('refuses a mismatched case or student, other staff and the student themself', async () => {
      const id = await record('example_rest_breaks');
      const body = { reasonCode: 'recorded_in_error' as const };
      const other = await registerFakePerson(api, keyStore, fakeEmail('student-other'));
      await newStudent(other.personId, franchise);
      // The registrar by another student, the specialist by another case.
      expect(
        await problemOf(
          endAccommodation(
            api.writer,
            await writeOf(registrar, body),
            { accommodationId: id, studentId: other.personId },
            body,
          ),
        ),
      ).toEqual({ status: 404, code: undefined });
      const otherCase = await agreedCase(other);
      expect(
        await problemOf(
          endAccommodation(
            api.writer,
            await writeOf(specialist, body),
            { accommodationId: id, ticketId: otherCase },
            body,
          ),
        ),
      ).toEqual({ status: 404, code: undefined });
      // HQ staff without the codes, and the specialist by the student route.
      for (const person of [seeded.operator, specialist]) {
        expect(
          await problemOf(
            endAccommodation(
              api.writer,
              await writeOf(person, body),
              { accommodationId: id, studentId: requester.personId },
              body,
            ),
          ),
        ).toEqual({ status: 403, code: 'sis.permission_denied' });
      }
      // The student cannot end their own (no role code, and the definer refuses).
      const denied = await withTransactionContext(
        api.writer,
        selfReader(requester.personId).context,
        (tx) =>
          tx.execute(
            sql`SELECT sis.end_accommodation(${id}::uuid, ${requester.personId}::uuid, NULL,
                                             'recorded_in_error', NULL)`,
          ),
      ).catch((error: Error) => (error.cause as Error | undefined)?.message ?? error.message);
      expect(String(denied)).toContain('sis.permission_denied');
      expect((await read()).find((row) => row.id === id)?.endedAt).toBeNull();
    });

    it('exports them for a privacy officer with an access request in progress only', async () => {
      const officer = await staffOf(privacyOfficer);
      const failure = (call: Promise<unknown>) =>
        call.then(
          () => 'allowed',
          (error: Error) => (error.cause as Error | undefined)?.message ?? error.message,
        );
      // No request in progress: refused.
      expect(
        String(
          await failure(
            exportAccommodations(api.writer, keyStore, officer.context, privacyOfficer.personId, {
              personId: requester.personId,
              requestId: randomUUID(),
            }),
          ),
        ),
      ).toContain('privacy.permission_denied');
      const requestId = await privacyRequest('access', 'in_progress');
      // Not a privacy officer (the registrar): refused in the database (D3).
      const registrarReader = await staffOf(registrar);
      expect(
        String(
          await failure(
            exportAccommodations(
              api.writer,
              keyStore,
              registrarReader.context,
              registrar.personId,
              { personId: requester.personId, requestId },
            ),
          ),
        ),
      ).toContain('privacy.permission_denied');
      const exported = await exportAccommodations(
        api.writer,
        keyStore,
        officer.context,
        privacyOfficer.personId,
        { personId: requester.personId, requestId },
      );
      expect(exported.map((row) => row.id).sort()).toEqual(
        (await read()).map((row) => row.id).sort(),
      );
      expect(exported.some((row) => row.details === 'Example: corrected (fake).')).toBe(true);
      expect(await auditOf(requester.personId)).toContainEqual({
        action: 'sis.accommodation.read',
        reason: 'privacy_export',
      });
    });

    it('destroys every row key under an approved erasure only, and the details read as gone', async () => {
      const officer = await staffOf(privacyOfficer);
      const failure = (call: Promise<unknown>) =>
        call.then(
          () => 'allowed',
          (error: Error) => (error.cause as Error | undefined)?.message ?? error.message,
        );
      expect(
        String(
          await failure(
            destroyAccommodationKeys(api.writer, keyStore, officer.context, {
              personId: requester.personId,
              requestId: randomUUID(),
            }),
          ),
        ),
      ).toContain('privacy.permission_denied');
      const approved = await privacyRequest('erase', 'approved');
      const erasure = { personId: requester.personId, requestId: approved };
      // Not a privacy officer (the registrar): nothing is destroyed.
      expect(
        String(
          await failure(
            destroyAccommodationKeys(
              api.writer,
              keyStore,
              (await staffOf(registrar)).context,
              erasure,
            ),
          ),
        ),
      ).toContain('privacy.permission_denied');
      const destroyed = await destroyAccommodationKeys(
        api.writer,
        keyStore,
        officer.context,
        erasure,
      );
      expect(destroyed).toBe((await read()).length);
      // Safe to repeat: nothing is left.
      expect(await destroyAccommodationKeys(api.writer, keyStore, officer.context, erasure)).toBe(
        0,
      );
      for (const row of await read()) {
        expect(row).toMatchObject({ details: null, detailsErased: true });
      }
      // No new accommodation, original or correction, once the erasure is
      // approved (its key would be missed; commit review of task 67c).
      const late = { accommodationType: 'example_extra_time_50' };
      expect(
        await problemOf(
          recordAccommodation(
            api.writer,
            keyStore,
            await writeOf(specialist, late),
            ticketId,
            late,
          ),
        ),
      ).toEqual({ status: 409, code: 'sis.student_erased' });
    });

    it('destroys keys past the retention rule `accommodation`, never under a legal hold', async () => {
      const student = await registerFakePerson(api, keyStore, fakeEmail('student-retention'));
      await newStudent(student.personId, franchise);
      const held = await registerFakePerson(api, keyStore, fakeEmail('student-held'));
      await newStudent(held.personId, franchise);
      // A student enrolled through a franchise under a tenant hold (commit
      // review of task 67c): the enrollment's tenant counts too.
      const heldFranchise = await createNetworkTenant(
        DB,
        'franchise',
        HQ_TENANT_ID,
        'Example Franchise Held',
      );
      const tenantHeld = await registerFakePerson(api, keyStore, fakeEmail('student-tenant-held'));
      await newStudent(tenantHeld.personId, heldFranchise);
      const sync = await connect('app_refdata_sync', DB);
      try {
        await sync.query(
          `INSERT INTO privacy.retention_rules (id, data_category, country_code, version_no,
             legal_basis, keep_for_months, trigger_event, action, legal_review, valid_from, status)
           VALUES ($1, 'accommodation', NULL, 1, 'legal_obligation', 72, 'closed', 'shred',
                   'pending', current_date - 1, 'published')
           ON CONFLICT DO NOTHING`,
          [randomUUID()],
        );
      } finally {
        await sync.end();
      }
      const ids: Record<string, string> = {};
      for (const person of [student, held, tenantHeld]) {
        const id = randomUUID();
        ids[person.personId] = id;
        const dekId = await keyStore.createDataKey();
        const details = Buffer.from(
          (await keyStore.encrypt(personKeyId(dekId), Buffer.from('Example (fake).', 'utf8')))
            .bytes,
        );
        // Ended seven years ago (loaded as the owner, as task 67c's steps would).
        await asOwner(
          'sensitive.accommodations',
          `INSERT INTO sensitive.accommodations (id, student_id, accommodation_type, extra_time_bp,
             dek_id, details_enc, source_ticket_id, source_ticket_tenant_id, approved_by,
             valid_from, created_at)
           VALUES ($1, $2, 'extra_time_25', 2500, $3, $4, $5, $6, $7, now() - interval '8 years',
                   now() - interval '8 years')`,
          [id, person.personId, dekId, details, randomUUID(), HQ_TENANT_ID, specialist.personId],
        );
        await asOwner(
          'sensitive.accommodation_endings',
          `INSERT INTO sensitive.accommodation_endings (accommodation_id, student_id, reason_code,
             ended_by, ended_at)
           VALUES ($1, $2, 'no_longer_needed', $3, now() - interval '7 years')`,
          [id, person.personId, registrar.personId],
        );
      }
      await asOwner(
        'privacy.legal_holds',
        `INSERT INTO privacy.legal_holds (tenant_id, scope_type, scope_id, reason_code,
           case_reference, placed_by)
         VALUES ($1, 'person', $2, 'litigation', 'CASE-2027-67', $3)`,
        [HQ_TENANT_ID, held.personId, registrar.personId],
        true,
      );
      await asOwner(
        'privacy.legal_holds',
        `INSERT INTO privacy.legal_holds (tenant_id, scope_type, scope_id, reason_code,
           case_reference, placed_by)
         VALUES ($1, 'tenant', $2, 'litigation', 'CASE-2027-68', $3)`,
        [HQ_TENANT_ID, heldFranchise, registrar.personId],
        true,
      );
      const result = await runRowKeySweep(
        worker.writerPool,
        keyStore,
        ACCOMMODATION_KEY_SWEEP,
        (raised) => alerts.push(raised),
      );
      expect(result.failed).toBe(0);
      expect(result.destroyed).toBeGreaterThanOrEqual(1);
      const own = await readAccommodations(
        api.writer,
        keyStore,
        selfReader(student.personId),
        student.personId,
      );
      expect(own).toEqual([expect.objectContaining({ details: null, detailsErased: true })]);
      const kept = await readAccommodations(
        api.writer,
        keyStore,
        selfReader(held.personId),
        held.personId,
      );
      expect(kept).toEqual([
        expect.objectContaining({ details: 'Example (fake).', detailsErased: false }),
      ]);
      const keptByTenant = await readAccommodations(
        api.writer,
        keyStore,
        selfReader(tenantHeld.personId),
        tenantHeld.personId,
      );
      expect(keptByTenant).toEqual([
        expect.objectContaining({ details: 'Example (fake).', detailsErased: false }),
      ]);
      // An approved erasure keeps it too while the tenant hold lasts (the
      // erasure's key step stays pending; security review of task 67c).
      const erasureId = await privacyRequest('erase', 'approved', tenantHeld.personId);
      const held67 = await destroyAccommodationKeys(
        api.writer,
        keyStore,
        (await staffOf(privacyOfficer)).context,
        { personId: tenantHeld.personId, requestId: erasureId },
      ).then(
        () => 'destroyed',
        (error: Error) => (error.cause as Error | undefined)?.message ?? error.message,
      );
      expect(String(held67)).toContain('privacy.legal_hold_active');
      expect(await auditOf(ids[student.personId]!)).toContainEqual({
        action: 'sis.accommodation.key_destroyed',
        reason: 'retention',
      });
    });

    /** The ticket keys destroyed so far, of these tickets (read as the owner). */
    async function destroyedTickets(ticketIds: string[]): Promise<string[]> {
      let ids: string[] = [];
      await asMigrator(async (client) => {
        await client.query(
          'ALTER TABLE services.ticket_key_destructions NO FORCE ROW LEVEL SECURITY',
        );
        const { rows } = await client.query<{ ticket_id: string }>(
          `SELECT ticket_id::text FROM services.ticket_key_destructions
            WHERE ticket_id = ANY ($1::uuid[]) ORDER BY ticket_id`,
          [ticketIds],
        );
        ids = rows.map((row) => row.ticket_id);
        await client.query('ALTER TABLE services.ticket_key_destructions FORCE ROW LEVEL SECURITY');
      });
      return ids;
    }

    it('records accommodations again once an approved erasure a hold stopped is closed (follow-up)', async () => {
      const student = await registerFakePerson(api, keyStore, fakeEmail('student-erasure-closed'));
      await newStudent(student.personId, franchise);
      const caseId = await agreedCase(student);
      const requestId = await privacyRequest('erase', 'approved', student.personId);
      const body = { accommodationType: 'extra_time_25' };
      const attempt = async () =>
        recordAccommodation(api.writer, keyStore, await writeOf(specialist, body), caseId, body);
      expect(await problemOf(attempt())).toEqual({ status: 409, code: 'sis.student_erased' });
      // A hold another officer placed stops the erasure; the privacy officer
      // closes it as refused through the request guard.
      await asOwner(
        'privacy.legal_holds',
        `INSERT INTO privacy.legal_holds (tenant_id, scope_type, scope_id, reason_code,
           case_reference, placed_by)
         VALUES ($1, 'person', $2, 'litigation', 'CASE-2027-69', $3)`,
        [HQ_TENANT_ID, student.personId, registrar.personId],
        true,
      );
      await withTransactionContext(api.writer, (await staffOf(privacyOfficer)).context, (tx) =>
        tx.execute(
          sql`UPDATE privacy.dsr_requests SET status = 'rejected', refusal_basis = 'legal_hold'
               WHERE tenant_id = ${HQ_TENANT_ID}::uuid AND id = ${requestId}::uuid`,
        ),
      );
      await expect(attempt()).resolves.toMatchObject({ id: expect.any(String) });
    });

    it('keeps an accessibility case key while its accommodation applies (follow-up)', async () => {
      const student = await registerFakePerson(api, keyStore, fakeEmail('student-case-kept'));
      await newStudent(student.personId, franchise);
      const caseId = await agreedCase(student);
      const body = { accommodationType: 'extra_time_25', details: 'Example (fake).' };
      const recorded = await recordAccommodation(
        api.writer,
        keyStore,
        await writeOf(specialist, body),
        caseId,
        body,
      );
      const sync = await connect('app_refdata_sync', DB);
      try {
        await sync.query(
          `INSERT INTO privacy.retention_rules (id, data_category, country_code, version_no,
             legal_basis, keep_for_months, trigger_event, action, legal_review, valid_from, status)
           VALUES ($1, 'helpdesk_ticket', NULL, 1, 'legitimate_interest', 72, 'closed', 'shred',
                   'pending', current_date - 1, 'published')
           ON CONFLICT DO NOTHING`,
          [randomUUID()],
        );
      } finally {
        await sync.end();
      }
      // Closed seven years ago (as the owner, test-only).
      await asOwner(
        'services.tickets',
        `UPDATE services.tickets SET closed_at = now() - interval '7 years' WHERE id = $1`,
        [caseId],
        true,
      );
      const sweep = () =>
        runRowKeySweep(worker.writerPool, keyStore, TICKET_KEY_SWEEP, (raised) =>
          alerts.push(raised),
        );
      expect((await sweep()).failed).toBe(0);
      // The accommodation still applies: the case keeps its key.
      expect(await destroyedTickets([caseId])).toEqual([]);
      const endBody = { reasonCode: 'no_longer_needed' as const };
      await endAccommodation(
        api.writer,
        { ...(await writeOf(registrar, endBody)), idempotency: idem(END, endBody) },
        { accommodationId: recorded.id, studentId: student.personId },
        endBody,
      );
      expect((await sweep()).failed).toBe(0);
      expect(await destroyedTickets([caseId])).toEqual([caseId]);
    });

    it('destroys the person\u2019s own ticket keys under an approved erasure, after the accommodations (follow-up)', async () => {
      const student = await registerFakePerson(api, keyStore, fakeEmail('student-ticket-erase'));
      await newStudent(student.personId, franchise);
      const caseId = await agreedCase(student);
      const body = { accommodationType: 'extra_time_25', details: 'Example (fake).' };
      await recordAccommodation(
        api.writer,
        keyStore,
        await writeOf(specialist, body),
        caseId,
        body,
      );
      // A second case, still open (never routed to an outcome).
      const openCase = await agreedCase(student, null);
      const officer = (await staffOf(privacyOfficer)).context;
      const failure = (call: Promise<unknown>) =>
        call.then(
          () => 'allowed',
          (error: Error) =>
            String((error.cause as Error | undefined)?.message ?? error.message) +
            JSON.stringify((error as { response?: unknown }).response ?? null),
        );
      // Without an approved erasure, or as the registrar: nothing.
      const approved = await privacyRequest('erase', 'approved', student.personId);
      const erasure = { personId: student.personId, requestId: approved };
      // No new ticket once the erasure is approved (its key would be missed).
      expect(await problemOf(agreedCase(student, null))).toEqual({
        status: 409,
        code: 'services.requester_erased',
      });
      expect(
        await failure(
          destroyTicketKeysForErasure(api.writer, keyStore, officer, {
            personId: student.personId,
            requestId: randomUUID(),
          }),
        ),
      ).toContain('privacy.permission_denied');
      expect(
        await failure(
          destroyTicketKeysForErasure(
            api.writer,
            keyStore,
            (await staffOf(registrar)).context,
            erasure,
          ),
        ),
      ).toContain('privacy.permission_denied');
      // The accommodation still has its key, or a case is still open: the
      // step stays pending.
      // The agreed case comes first (time-ordered ids): its accommodation
      // still has its key, so the step stays pending.
      expect(
        await failure(destroyTicketKeysForErasure(api.writer, keyStore, officer, erasure)),
      ).toContain('privacy.erasure_incomplete');
      await destroyAccommodationKeys(api.writer, keyStore, officer, erasure);
      expect(
        await failure(destroyTicketKeysForErasure(api.writer, keyStore, officer, erasure)),
      ).toContain('privacy.ticket_open');
      // Once the specialist closes it, every own key goes, safe to repeat.
      await closeCase(openCase, 'accommodation_declined');
      expect(await destroyTicketKeysForErasure(api.writer, keyStore, officer, erasure)).toBe(1);
      expect(await destroyTicketKeysForErasure(api.writer, keyStore, officer, erasure)).toBe(0);
      expect(await destroyedTickets([caseId, openCase])).toEqual([caseId, openCase].sort());
      const mine = await readMyTicket(api.writer, keyStore, student.personId, caseId);
      expect(mine.messages.every((message) => message.text === null)).toBe(true);
      expect(await auditOf(caseId)).toContainEqual({
        action: 'services.ticket.key_destroyed',
        reason: 'erasure',
      });
    });
  });
});
