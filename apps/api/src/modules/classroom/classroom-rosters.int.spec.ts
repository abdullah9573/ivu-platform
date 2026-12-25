import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type pg from 'pg';
import {
  HQ_TENANT_ID,
  withTransactionContext,
  type DatabaseClients,
  type TransactionContext,
} from '../../platform/index.js';
import {
  STUDENT_SCOPE_FIXTURE_SQL,
  fixtureStudentId,
  fixtureTenantId,
} from '../../platform/db/testing/academic-fixtures.js';
import {
  SECTION_SCOPE_FIXTURE_SQL,
  fixtureSectionId,
} from '../../platform/db/testing/section-fixtures.js';
import {
  checkSectionScopeIsolation,
  type SectionScopeCaller,
} from '../../platform/db/testing/section-scope-kit.js';
import { connect, createTestClients } from '../../platform/db/testing/test-database.js';
import {
  publishLmsEvents,
  readCourseEnrollmentRosterState,
  readCourseOfferingLmsState,
} from '../sis/index.js';
import { applyOfferingState, applyRosterState } from './index.js';
import { rosterSyncHandler } from './rosters/application/roster-jobs.js';

// The SRS §19 campus events and the section roster (Milestone 2 task 16
// "Done when"; migrations 20270112000100 and 20270112000200): a replayed
// event changes nothing; a withdrawn enrollment leaves the roster in one
// step; the roster never crosses the section wall. The campus rows are
// loaded by hand in a scratch database (foreign keys to the program
// enrollment, offering and session loosened), as the course definers would
// leave them; the triggers, the publisher, the state readers and the
// classroom definers are the migrated ones. Every person and value is fake.

const DB = 'scratch_roster_events';
const FRANCHISE_A = fixtureTenantId(0xa);
const FRANCHISE_B = fixtureTenantId(0xb);
const FRANCHISE_C = fixtureTenantId(0xc);
const S1 = fixtureSectionId(1);
const S2 = fixtureSectionId(2);
const AT_A = fixtureStudentId(1); // franchise A, section S1; also linked to B (another program)
const AT_B = fixtureStudentId(2); // franchise B, section S1 (a classmate)
const AT_A_S2 = fixtureStudentId(3); // franchise A, section S2
// Section S2, delivered by A; the program enrollment then transferred to B,
// while A keeps a link for another program of the student.
const AT_T = fixtureStudentId(4);
const PE_T = randomUUID();
const CE_T = randomUUID();
const TEACHER = fixtureStudentId(0x7e);
const STAFF_A = fixtureStudentId(0x5a);
const STAFF_B = fixtureStudentId(0x5b);
const STAFF_C = fixtureStudentId(0x5c);
const OFFERING = randomUUID();
const CE_A = randomUUID();
const CE_B = randomUUID();
const CE_A2 = randomUUID();

const LOOSEN = `
  ALTER TABLE sis.course_enrollments
    DROP CONSTRAINT course_enrollments_program_enrollment_fk,
    DROP CONSTRAINT course_enrollments_course_offering_id_fkey,
    DROP CONSTRAINT course_enrollments_session_id_fkey,
    NO FORCE ROW LEVEL SECURITY;
  ALTER TABLE sis.course_offerings DROP CONSTRAINT course_offerings_session_id_fkey;
  ALTER TABLE sis.section_memberships NO FORCE ROW LEVEL SECURITY;
  ALTER TABLE sis.student_tenant_links NO FORCE ROW LEVEL SECURITY;
  ALTER TABLE sis.transfers DROP CONSTRAINT transfers_program_enrollment_fk,
    NO FORCE ROW LEVEL SECURITY;
`;

function enrollment(id: string, student: string, tenant: string, program = randomUUID()): string {
  return `('${id}', '${student}', '${program}', '${OFFERING}', '${randomUUID()}',
           '${randomUUID()}', '${randomUUID()}', '${tenant}', 1, 'first', '${TEACHER}')`;
}

const ROWS = `
  INSERT INTO sis.student_tenant_links (student_id, tenant_id, valid_from) VALUES
    ('${AT_A}', '${FRANCHISE_A}', '2026-01-01'), ('${AT_B}', '${FRANCHISE_B}', '2026-01-01'),
    ('${AT_A_S2}', '${FRANCHISE_A}', '2026-01-01'), ('${AT_A}', '${FRANCHISE_B}', '2026-01-01'),
    ('${AT_T}', '${FRANCHISE_A}', '2026-01-01'), ('${AT_T}', '${FRANCHISE_B}', '2026-06-01');
  INSERT INTO sis.section_staff (section_id, person_id, roster_role, created_by, updated_by)
    VALUES ('${S1}', '${TEACHER}', 'teacher', '${TEACHER}', '${TEACHER}');
  INSERT INTO sis.course_offerings (id, course_version_id, session_id, delivery_mode,
                                    created_by, updated_by)
    VALUES ('${OFFERING}', '${randomUUID()}', '${randomUUID()}', 'async', '${TEACHER}', '${TEACHER}');
  INSERT INTO sis.course_enrollments (id, student_id, program_enrollment_id, course_offering_id,
      course_id, course_version_id, session_id, delivering_tenant_id, attempt_no, repeat_code,
      created_by) VALUES
    ${enrollment(CE_A, AT_A, FRANCHISE_A)}, ${enrollment(CE_B, AT_B, FRANCHISE_B)},
    ${enrollment(CE_A2, AT_A_S2, FRANCHISE_A)}, ${enrollment(CE_T, AT_T, FRANCHISE_A, PE_T)};
  INSERT INTO sis.section_memberships (student_id, course_enrollment_id, section_id, valid_from)
    VALUES ('${AT_A}', '${CE_A}', '${S1}', '2026-01-01'), ('${AT_B}', '${CE_B}', '${S1}', '2026-01-01'),
           ('${AT_A_S2}', '${CE_A2}', '${S2}', '2026-01-01'),
           ('${AT_T}', '${CE_T}', '${S2}', '2026-01-01');
  INSERT INTO sis.transfers (student_id, program_enrollment_id, from_tenant_id, to_tenant_id,
      status, requested_by, requested_at, comment_deadline, accepted_by, accepted_at,
      receiving_authorization_id, approved_by, approved_at, effective_at, completed_at)
    VALUES ('${AT_T}', '${PE_T}', '${FRANCHISE_A}', '${FRANCHISE_B}', 'completed', '${STAFF_C}',
            '2026-05-01', '2026-05-15', '${STAFF_B}', '2026-05-02', '${randomUUID()}', '${TEACHER}',
            '2026-05-20', '2026-06-01', '2026-06-01');
`;

const scope = (tenantId: string): TransactionContext => ({
  tenantIds: [tenantId],
  personId: null,
  scopeAll: false,
});

describe('campus events and section rosters (M2-16, SRS §19)', () => {
  let migrator: pg.Client;
  let relay: pg.Client;
  let worker: DatabaseClients;
  let api: DatabaseClients;

  /**
   * The roster job's two steps: its handler's load in the job's tenant (a
   * missing row, or one of another tenant, refuses the job in
   * TenantJobWorker), then the classroom apply its afterCommit runs.
   */
  async function syncRoster(courseEnrollmentId: string, tenantId = HQ_TENANT_ID) {
    const state = await withTransactionContext(worker.writer, scope(tenantId), (tx) =>
      rosterSyncHandler(worker.writer).load(tx, courseEnrollmentId),
    );
    if (state === null || state.tenantId !== tenantId) return 'refused';
    return applyRosterState(worker.writer, state);
  }

  async function roster(): Promise<string[]> {
    const { rows } = await migrator.query<{ row: string }>(
      `SELECT course_enrollment_id || ':' || section_id AS row
         FROM classroom.section_rosters ORDER BY 1`,
    );
    return rows.map((entry) => entry.row);
  }

  beforeAll(async () => {
    migrator = await connect('app_migrator', DB);
    relay = await connect('app_outbox_relay', DB);
    await migrator.query(STUDENT_SCOPE_FIXTURE_SQL);
    await migrator.query(SECTION_SCOPE_FIXTURE_SQL);
    await migrator.query(LOOSEN);
    await migrator.query(ROWS);
    // The roster projection is FORCE RLS; the migrator reads it for the checks.
    await migrator.query('ALTER TABLE classroom.section_rosters NO FORCE ROW LEVEL SECURITY');
    worker = createTestClients('app_worker', DB);
    api = createTestClients('app_api', DB);
  });

  afterAll(async () => {
    await migrator.query('ALTER TABLE classroom.section_rosters FORCE ROW LEVEL SECURITY');
    await worker.close();
    await api.close();
    await relay.end();
    await migrator.end();
  });

  it('publishes EnrollmentCreated, the change and the offering opening on HQ', async () => {
    expect(await publishLmsEvents(worker.writer)).toBeGreaterThanOrEqual(7);
    const { rows } = await relay.query<{ tenant: string; type: string; payload: unknown }>(
      `SELECT tenant_id::text AS tenant, event_type AS type, payload FROM core.outbox
        WHERE event_type LIKE 'sis.course_%' ORDER BY id`,
    );
    expect(rows).toEqual(
      expect.arrayContaining([
        {
          tenant: HQ_TENANT_ID,
          type: 'sis.course_offering.opened',
          payload: { course_offering_id: OFFERING },
        },
        {
          tenant: HQ_TENANT_ID,
          type: 'sis.course_enrollment.created',
          payload: { course_enrollment_id: CE_A },
        },
        {
          tenant: HQ_TENANT_ID,
          type: 'sis.course_enrollment.created',
          payload: { course_enrollment_id: CE_B },
        },
        {
          tenant: HQ_TENANT_ID,
          type: 'sis.course_enrollment.changed',
          payload: { course_enrollment_id: CE_A },
        },
      ]),
    );
    // Published once: a second run finds nothing left.
    expect(await publishLmsEvents(worker.writer)).toBe(0);
  });

  it('projects the offering and the roster, and a replayed event changes nothing', async () => {
    const offering = await withTransactionContext(worker.writer, scope(HQ_TENANT_ID), (tx) =>
      readCourseOfferingLmsState(tx, OFFERING),
    );
    expect(await applyOfferingState(worker.writer, offering!)).toBe('applied');
    expect(await applyOfferingState(worker.writer, offering!)).toBe('unchanged');

    for (const id of [CE_A, CE_B, CE_A2, CE_T]) {
      expect(await syncRoster(id)).toBe('applied');
    }
    const before = await roster();
    expect(before).toEqual(
      [`${CE_A}:${S1}`, `${CE_B}:${S1}`, `${CE_A2}:${S2}`, `${CE_T}:${S2}`].sort(),
    );
    expect(await syncRoster(CE_A)).toBe('unchanged');
    expect(await roster()).toEqual(before);
  });

  it('refuses a roster job outside HQ, even in the delivering tenant', async () => {
    expect(await syncRoster(CE_A, FRANCHISE_A)).toBe('refused');
    expect(await syncRoster(CE_B, FRANCHISE_A)).toBe('refused');
  });

  it('refuses an older state than the one applied', async () => {
    const state = await withTransactionContext(worker.writer, scope(HQ_TENANT_ID), (tx) =>
      readCourseEnrollmentRosterState(tx, CE_A),
    );
    const stale = { ...state!, version: state!.version - 1, status: 'withdrawn' };
    expect(await applyRosterState(worker.writer, stale)).toBe('unchanged');
    expect(await roster()).toContain(`${CE_A}:${S1}`);
  });

  it('removes a withdrawn enrollment from the roster in one step', async () => {
    await migrator.query(`
      UPDATE sis.course_enrollments SET status = 'withdrawn', ended_at = now() WHERE id = '${CE_A2}';
      UPDATE sis.section_memberships SET valid_to = now() WHERE course_enrollment_id = '${CE_A2}';
    `);
    expect(await publishLmsEvents(worker.writer)).toBe(2);
    expect(await syncRoster(CE_A2)).toBe('applied');
    expect(await roster()).not.toContain(`${CE_A2}:${S2}`);
    // The second change event of the same state is a replay.
    expect(await syncRoster(CE_A2)).toBe('unchanged');
  });

  it('follows a section change', async () => {
    await migrator.query(`
      UPDATE sis.section_memberships SET valid_to = now() WHERE course_enrollment_id = '${CE_B}';
      INSERT INTO sis.section_memberships (student_id, course_enrollment_id, section_id, valid_from)
        VALUES ('${AT_B}', '${CE_B}', '${S2}', now());
    `);
    await publishLmsEvents(worker.writer);
    expect(await syncRoster(CE_B)).toBe('applied');
    expect(await roster()).toContain(`${CE_B}:${S2}`);
    // Back to S1 for the wall probe below.
    await migrator.query(`
      UPDATE sis.section_memberships SET valid_to = now()
       WHERE course_enrollment_id = '${CE_B}' AND valid_to IS NULL;
      INSERT INTO sis.section_memberships (student_id, course_enrollment_id, section_id, valid_from)
        VALUES ('${AT_B}', '${CE_B}', '${S1}', now());
    `);
    await publishLmsEvents(worker.writer);
    expect(await syncRoster(CE_B)).toBe('applied');
    expect(await roster()).toContain(`${CE_B}:${S1}`);
  });

  it('keeps every caller inside the section wall for every login role', async () => {
    const callers: readonly SectionScopeCaller[] = [
      {
        name: 'member',
        personId: AT_A,
        tenantIds: [],
        sections: [S1],
        students: [AT_A],
        mustSee: true,
        foreignSection: S2,
      },
      {
        name: 'classmate of franchise B',
        personId: AT_B,
        tenantIds: [],
        sections: [S1],
        students: [AT_B],
        mustSee: true,
        foreignSection: S2,
      },
      {
        name: 'section teacher',
        personId: TEACHER,
        tenantIds: [],
        sections: [S1],
        students: [TEACHER],
        mustSee: true,
        foreignSection: S2,
      },
      {
        name: 'member of S2 whose program moved to B',
        personId: AT_T,
        tenantIds: [],
        sections: [S2],
        students: [AT_T],
        mustSee: true,
        foreignSection: S1,
      },
      {
        name: 'withdrawn student',
        personId: AT_A_S2,
        tenantIds: [],
        sections: [],
        students: [AT_A_S2],
        mustSee: false,
        foreignSection: S1,
      },
      {
        name: 'franchise A staff',
        personId: STAFF_A,
        tenantIds: [FRANCHISE_A],
        sections: [],
        // Not AT_T: the program enrollment left A, which keeps a link to
        // the student for another program (transfer_restrict).
        students: [AT_A, AT_A_S2],
        mustSee: true,
        foreignSection: S1,
      },
      {
        name: 'franchise B staff',
        personId: STAFF_B,
        tenantIds: [FRANCHISE_B],
        sections: [],
        // Not AT_A (linked to B for another program, delivered by A) nor
        // AT_T (moved to B, but this course enrollment was delivered by A).
        students: [AT_B],
        mustSee: true,
        foreignSection: S1,
      },
      {
        name: 'staff of a third franchise',
        personId: STAFF_C,
        tenantIds: [FRANCHISE_C],
        sections: [],
        students: [],
        mustSee: false,
        foreignSection: S1,
      },
    ];
    await migrator.query('ALTER TABLE classroom.section_rosters FORCE ROW LEVEL SECURITY');
    try {
      expect(
        await checkSectionScopeIsolation({
          database: DB,
          table: 'classroom.section_rosters',
          studentColumn: 'student_id',
          callers,
          readers: ['app_api'],
          updateColumn: 'synced_at',
          updateValue: sql`now()`,
          insertProbe: (section, student) =>
            sql`INSERT INTO classroom.section_rosters
                  (course_enrollment_id, section_id, student_id, course_offering_id)
                VALUES (gen_random_uuid(), ${section}::uuid, ${student}::uuid, ${OFFERING}::uuid)`,
        }),
      ).toEqual([]);
    } finally {
      await migrator.query('ALTER TABLE classroom.section_rosters NO FORCE ROW LEVEL SECURITY');
    }
  });

  it('shows franchise staff only the rows of course enrollments they may read', async () => {
    const studentsOf = (tenantId: string, personId: string) =>
      withTransactionContext(
        api.writer,
        { tenantIds: [tenantId], personId, scopeAll: false },
        async (tx) =>
          (
            await tx.execute<{ student: string }>(
              sql`SELECT student_id::text AS student FROM classroom.section_rosters ORDER BY 1`,
            )
          ).rows.map((row) => row.student),
      );
    // A student linked to two franchises: only the delivering one sees the row.
    expect(await studentsOf(FRANCHISE_A, STAFF_A)).toEqual([AT_A]);
    // A transferred program: the franchise it left no longer sees it, and the
    // receiving one does not see a course enrollment it did not deliver.
    expect(await studentsOf(FRANCHISE_B, STAFF_B)).toEqual([AT_B]);
  });

  it('never shows app_api the delivering franchise of a roster row', async () => {
    const outcome = await withTransactionContext(
      api.writer,
      { tenantIds: [], personId: AT_A, scopeAll: false },
      (tx) =>
        tx.execute(sql`SELECT delivering_tenant_id FROM classroom.section_rosters`).then(
          () => 'allowed',
          (error: { cause?: { code?: string }; code?: string }) =>
            error.cause?.code ?? error.code ?? 'error',
        ),
    );
    expect(outcome).toBe('42501');
  });
});
