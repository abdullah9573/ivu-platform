import { randomUUID } from 'node:crypto';
import { HttpException } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import type pg from 'pg';
import {
  HQ_TENANT_ID,
  idempotencyRequestHash,
  loadCallerAccess,
  withTransactionContext,
  type DatabaseClients,
  type IdempotencyRequest,
  type TransactionContext,
} from './platform/index.js';
import { FIXTURE_PROGRAM_VERSION } from './platform/db/testing/catalog-fixtures.js';
import {
  asOwnerRole,
  bootstrapGrant,
  createNetworkTenant,
  failureOf,
  fakeEmail,
  registerFakePerson,
  seedOperator,
  seedTestCountry,
  type FakePerson,
  type SeededOperator,
} from './platform/db/testing/identity-fixtures.js';
import { lifecycleReadyFor } from './platform/db/testing/onboarding-fixtures.js';
import { connect, createTestClients } from './platform/db/testing/test-database.js';
import { MIGRATOR_ROLE } from './platform/db/roles.js';
import { LocalKeyStore } from './platform/key-store/testing/local-key-store.js';
import {
  approveLifecycleChange,
  moveExitStudents,
  openExitCase,
  readExitCase,
  removeExitAccess,
  requestExit,
  type OnboardingCaller,
} from './modules/franchise/index.js';
import { endFranchiseAccess } from './modules/identity/index.js';
import { createCalendar, createIntake, createSession } from './modules/sis/index.js';

// The exit of an ended franchise against the real database (Milestone 1
// task 51 "Done when": after exit no franchise person can read anything;
// every student reads their record and learning without a gap; open refund
// obligations are listed and settled under the rules; the exit cannot
// complete with one approver; SRS FMS-10, REG-06, HEF-12). Student record
// rows are written as the table owner (the enrollment path has its own
// suite, task 28); everything else goes through the application functions
// the routes call. Persons and tenants are fake. scratch_franchise_exit is
// used only by this file.

const DB = 'scratch_franchise_exit';

function idem(route: string, body: unknown = {}): IdempotencyRequest {
  return {
    key: `test-${randomUUID()}`,
    route,
    requestHash: idempotencyRequestHash({ method: 'POST', route, body }),
  };
}

async function problemOf(call: Promise<unknown>): Promise<{ status: number; code: unknown }> {
  try {
    await call;
  } catch (error) {
    if (error instanceof HttpException) {
      const body = error.getResponse() as { code?: unknown };
      return { status: error.getStatus(), code: typeof body === 'object' ? body.code : body };
    }
    throw error;
  }
  throw new Error('expected the call to fail');
}

describe('franchise exit (M1-51, FMS-10, REG-06)', () => {
  const keyStore = new LocalKeyStore({ nodeEnv: 'test' });
  let api: DatabaseClients;
  let worker: DatabaseClients;
  let seeded: SeededOperator;
  let franchise: string;
  let centre: string;
  let otherFranchise: string;
  let intakeId: string;
  let directorA: FakePerson;
  let directorB: FakePerson;
  let registrar: FakePerson;
  let admin: FakePerson;
  let counsellor: FakePerson;
  let centreManager: FakePerson;
  let twoPlaces: FakePerson;
  let student: FakePerson;
  let counter = 0;

  /** A staff membership with its person link, as core.create_staff_person() leaves it. */
  async function membership(tenantId: string, person: FakePerson): Promise<string> {
    const membershipId = randomUUID();
    await asOwnerRole(DB, 'fn_core_memberships', async (client) => {
      await client.query(
        `INSERT INTO core.memberships (tenant_id, id, person_id, kind, origin, valid_from)
         VALUES ($1, $2, $3, 'staff', 'new_person', now() - interval '1 day')`,
        [tenantId, membershipId, person.personId],
      );
      await client.query(`SELECT core.apply_person_link($1, $2, 'staff', $3, NULL, NULL, NULL)`, [
        tenantId,
        person.personId,
        membershipId,
      ]);
    });
    return membershipId;
  }

  async function member(
    tenantId: string,
    roleCode: string,
    label: string,
    existing?: FakePerson,
    secondApprovedBy?: string,
  ): Promise<FakePerson> {
    const person = existing ?? (await registerFakePerson(api, keyStore, fakeEmail(label)));
    await bootstrapGrant(DB, {
      tenantId,
      membershipId: await membership(tenantId, person),
      roleCode,
      requestedBy: seeded.runbookA.personId,
      approvedBy: seeded.runbookB.personId,
      ...(secondApprovedBy === undefined ? {} : { secondApprovedBy }),
    });
    return person;
  }

  async function callerOf(person: FakePerson): Promise<OnboardingCaller> {
    const access = await loadCallerAccess(api.writer, person.personId);
    return { personId: person.personId, tenantIds: access.tenantIds };
  }

  async function writeOf(person: FakePerson, route = 'POST /test') {
    return { caller: await callerOf(person), tenantId: franchise, idempotency: idem(route) };
  }

  async function asPerson<T>(
    person: FakePerson,
    work: (tx: Parameters<Parameters<typeof withTransactionContext>[2]>[0]) => Promise<T>,
  ): Promise<T> {
    const caller = await callerOf(person);
    const context: TransactionContext = {
      tenantIds: caller.tenantIds,
      personId: person.personId,
      scopeAll: false,
    };
    return withTransactionContext(api.writer, context, work);
  }

  async function setStatus(by: FakePerson, status: string): Promise<string> {
    const rows = await asPerson(by, (tx) =>
      tx.execute<{ id: string }>(
        sql`SELECT core.set_tenant_status(${franchise}::uuid, ${status}, 'setup_step',
                                          'Example reason text')::text AS id`,
      ),
    );
    return rows.rows[0]!.id;
  }

  async function asTableOwner(
    tables: readonly string[],
    work: (client: pg.Client) => Promise<unknown>,
  ): Promise<void> {
    const client = await connect(MIGRATOR_ROLE, DB);
    try {
      await client.query('BEGIN');
      for (const table of tables) {
        await client.query(`ALTER TABLE ${table} NO FORCE ROW LEVEL SECURITY`);
      }
      await work(client);
      for (const table of tables) {
        await client.query(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`);
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      await client.end();
    }
  }

  /** A student of `tenantId` with one active enrollment through it. */
  async function enrol(person: FakePerson, tenantId: string): Promise<void> {
    counter += 1;
    const enrollmentId = randomUUID();
    await asTableOwner(
      ['sis.students', 'sis.student_tenant_links', 'sis.program_enrollments'],
      async (client) => {
        await client.query(
          `INSERT INTO sis.students (student_id, student_number) VALUES ($1, $2)`,
          [person.personId, `S${String(600_000_000 + counter)}`],
        );
        await client.query(
          `INSERT INTO sis.student_tenant_links (student_id, tenant_id, valid_from, reason,
             source_type, source_id)
           VALUES ($1, $2, now() - interval '1 day', 'delivering', 'program_enrollment', $3)`,
          [person.personId, tenantId, enrollmentId],
        );
        await client.query(
          `INSERT INTO sis.program_enrollments (id, student_id, program_version_id, intake_id,
             enrolled_via_tenant_id, application_id, program_authorization_id, started_on)
           VALUES ($1, $2, $3, $4, $5, $6, $7, '2099-09-01')`,
          [
            enrollmentId,
            person.personId,
            FIXTURE_PROGRAM_VERSION,
            intakeId,
            tenantId,
            randomUUID(),
            randomUUID(),
          ],
        );
      },
    );
    await withTransactionContext(
      worker.writer,
      { tenantIds: [tenantId], personId: null, scopeAll: false },
      (tx) => tx.execute(sql`SELECT core.link_student(${person.personId}::uuid)`),
    );
  }

  /** What the student reads of their own record (self scope, D4). */
  async function ownEnrollments(person: FakePerson): Promise<number> {
    const result = await withTransactionContext(
      api.writer,
      { tenantIds: [], personId: person.personId, scopeAll: false },
      (tx) =>
        tx.execute<{ n: number }>(
          sql`SELECT count(*)::integer AS n FROM sis.program_enrollments e
               WHERE e.student_id = ${person.personId}::uuid`,
        ),
    );
    return result.rows[0]!.n;
  }

  /** What a person sees of the franchise's students in their own scope. */
  async function franchiseStudentsSeenBy(person: FakePerson): Promise<number> {
    const result = await asPerson(person, (tx) =>
      tx.execute<{ n: number }>(
        sql`SELECT count(*)::integer AS n FROM sis.program_enrollments e
             WHERE e.enrolled_via_tenant_id = ${franchise}::uuid`,
      ),
    );
    return result.rows[0]!.n;
  }

  async function tokensRevoked(person: FakePerson): Promise<boolean> {
    const result = await asOwnerRole(DB, 'fn_core_identity', (client) =>
      client.query<{ revoked: boolean }>(
        `SELECT bool_or(a.tokens_revoked_before IS NOT NULL) AS revoked FROM core.accounts a
          WHERE a.person_id = $1`,
        [person.personId],
      ),
    );
    return result.rows[0]?.revoked === true;
  }

  beforeAll(async () => {
    await seedTestCountry(DB);
    api = createTestClients('app_api', DB);
    worker = createTestClients('app_worker', DB);
    seeded = await seedOperator(DB, api, keyStore);
    const privacyOfficer = await member(HQ_TENANT_ID, 'privacy_officer', 'privacy-officer');
    directorA = await member(
      HQ_TENANT_ID,
      'franchise_director',
      'director-a',
      undefined,
      privacyOfficer.personId,
    );
    directorB = await member(
      HQ_TENANT_ID,
      'franchise_director',
      'director-b',
      undefined,
      privacyOfficer.personId,
    );
    registrar = await member(HQ_TENANT_ID, 'registrar', 'registrar');
    franchise = await createNetworkTenant(DB, 'franchise', HQ_TENANT_ID, 'Example Franchise X');
    centre = await createNetworkTenant(DB, 'centre', franchise, 'Example Centre X');
    otherFranchise = await createNetworkTenant(DB, 'franchise', HQ_TENANT_ID, 'Example Other X');
    await lifecycleReadyFor(DB, franchise);
    admin = await member(franchise, 'franchise_admin', 'admin');
    counsellor = await member(franchise, 'counsellor', 'counsellor');
    centreManager = await member(centre, 'centre_manager', 'centre-manager');
    twoPlaces = await member(franchise, 'counsellor', 'two-places');
    await member(otherFranchise, 'counsellor', 'two-places', twoPlaces);

    const structureCaller = { personId: randomUUID(), tenantIds: [HQ_TENANT_ID] };
    const structure = () => ({ caller: structureCaller, idempotency: idem('POST /v1/test') });
    const calendar = await createCalendar(api.writer, structure(), {
      code: `CAL-${randomUUID().slice(0, 8).toUpperCase()}`,
      name: 'Example calendar',
    });
    const session = await createSession(api.writer, structure(), calendar.value.id, {
      sessionType: 'term',
      code: 'T2099X',
      name: 'Example term 2099',
      startsOn: '2099-09-01',
      endsOn: '2099-12-31',
      timezone: 'UTC',
    });
    intakeId = (
      await createIntake(api.writer, structure(), {
        programVersionId: FIXTURE_PROGRAM_VERSION,
        sessionId: session.value.id,
        applicationDeadline: '2099-08-01T00:00:00Z',
      })
    ).value.id;
    student = await registerFakePerson(api, keyStore, fakeEmail('student'));
    await enrol(student, franchise);
    await enrol(await registerFakePerson(api, keyStore, fakeEmail('centre-student')), centre);
  }, 240_000);

  afterAll(async () => {
    await Promise.all([api?.close(), worker?.close()]);
  });

  it('opens no exit case while the franchise is still running', async () => {
    expect(await problemOf(openExitCase(api.writer, await writeOf(directorA)))).toMatchObject({
      status: 403,
    });
  });

  it('exits a terminated franchise in steps, two people, students untouched', async () => {
    // The two-person termination of task 15 (contracted, then terminated).
    await setStatus(directorA, 'contracted');
    const termination = await setStatus(directorA, 'terminated');
    await asPerson(directorB, (tx) =>
      tx.execute(sql`SELECT core.approve_tenant_status_change(${termination}::uuid)`),
    );
    expect(await ownEnrollments(student)).toBe(1);
    expect(await franchiseStudentsSeenBy(admin)).toBe(1);

    // Nothing to exit yet; an HQ person without the exit code is refused by
    // the database itself.
    expect(
      await problemOf(requestExit(api.writer, await writeOf(directorA), { reasonCode: 'exit' })),
    ).toEqual({ status: 409, code: 'franchise.exit_case_missing' });
    // The database refuses `-> exited` itself while the case is missing.
    const early = await failureOf(setStatus(directorA, 'exited'));
    expect(early.message).toContain('franchise.exit_case_missing');
    // A franchise person cannot end the franchise's access either.
    const adminCaller = await callerOf(admin);
    expect(
      (
        await failureOf(
          endFranchiseAccess(
            api.writer,
            { tenantIds: adminCaller.tenantIds, personId: admin.personId, scopeAll: false },
            franchise,
          ),
        )
      ).code,
    ).toBe('42501');
    const registrarCaller = await callerOf(registrar);
    const refusal = await failureOf(
      endFranchiseAccess(
        api.writer,
        { tenantIds: registrarCaller.tenantIds, personId: registrar.personId, scopeAll: false },
        franchise,
      ),
    );
    expect(refusal.code).toBe('42501');

    // Open: the approved teach-out plan becomes active (HEF-12).
    const opened = await openExitCase(api.writer, await writeOf(directorA));
    expect(opened.outcome.result.statusCode).toBe(201);
    expect(opened.body).toMatchObject({
      successorTenantId: HQ_TENANT_ID,
      accessRemovedAt: null,
      studentsMovedAt: null,
      blockers: ['franchise.exit_access_not_removed', 'franchise.exit_students_not_moved'],
      refunds: { refundsInFlight: 0, payments: [] },
    });
    expect(await problemOf(openExitCase(api.writer, await writeOf(directorA)))).toMatchObject({
      status: 409,
    });

    // Remove access: every membership of the franchise and its centre ends,
    // grants are revoked, sessions end, except for someone who still works
    // for another franchise.
    const removed = await removeExitAccess(api.writer, await writeOf(directorB));
    expect(removed.body.changed).toBeGreaterThanOrEqual(5);
    expect(removed.body.exitCase.accessRemovedBy).toBe(directorB.personId);
    for (const person of [admin, counsellor, centreManager]) {
      const access = await loadCallerAccess(api.writer, person.personId);
      expect(access.tenantIds).not.toContain(franchise);
      expect(access.tenantIds).not.toContain(centre);
      expect(await tokensRevoked(person)).toBe(true);
      // Nothing of the franchise is readable any more (404 at the routes).
      expect(await franchiseStudentsSeenBy(person)).toBe(0);
    }
    const stillWorking = await loadCallerAccess(api.writer, twoPlaces.personId);
    expect(stillWorking.tenantIds).toContain(otherFranchise);
    expect(stillWorking.tenantIds).not.toContain(franchise);
    expect(await tokensRevoked(twoPlaces)).toBe(false);
    expect(await problemOf(removeExitAccess(api.writer, await writeOf(directorB)))).toMatchObject({
      status: 409,
      code: 'franchise.exit_step_done',
    });

    // The student reads their record throughout.
    expect(await ownEnrollments(student)).toBe(1);

    // Move students: their links close; the record stays with HQ.
    const moved = await moveExitStudents(api.writer, await writeOf(directorA));
    expect(moved.body.changed).toBe(2);
    expect(moved.body.exitCase.blockers).toEqual([]);
    expect(await ownEnrollments(student)).toBe(1);
    // HQ, the successor, serves the student: a registrar (HQ scope, not
    // all-tenant) reads their enrollment made through the exited franchise.
    const seenByHq = await asPerson(registrar, (tx) =>
      tx.execute<{ n: number }>(
        sql`SELECT count(*)::integer AS n FROM sis.program_enrollments e
             WHERE e.student_id = ${student.personId}::uuid`,
      ),
    );
    expect(seenByHq.rows[0]!.n).toBe(1);

    // The exit: one person requests, the same person cannot approve, a
    // second person does.
    const request = await requestExit(api.writer, await writeOf(directorA), { reasonCode: 'exit' });
    expect(request.change).toMatchObject({ toStatus: 'exited', state: 'pending' });
    expect(
      await problemOf(
        approveLifecycleChange(api.writer, await writeOf(directorA), request.change.id, 'exit'),
      ),
    ).toMatchObject({ status: 403 });
    const approved = await approveLifecycleChange(
      api.writer,
      await writeOf(directorB),
      request.change.id,
      'exit',
    );
    expect(approved.change).toMatchObject({ toStatus: 'exited', state: 'applied' });
    expect(await ownEnrollments(student)).toBe(1);

    // Nobody gets access again under the exited franchise.
    const reentry = await failureOf(membership(franchise, counsellor));
    expect(reentry.message).toContain('core.tenant_ended');

    const after = await readExitCase(api.writer, await callerOf(directorA), franchise);
    expect(after.blockers).toEqual([]);
    expect(after.studentsMovedBy).toBe(directorA.personId);
  });

  it('exits a franchise ended before it had a student, without a teach-out plan', async () => {
    const bare = await createNetworkTenant(DB, 'franchise', HQ_TENANT_ID, 'Example Bare X');
    await lifecycleReadyFor(DB, bare);
    const bareAdmin = await member(bare, 'franchise_admin', 'bare-admin');
    const status = async (by: FakePerson, to: string) =>
      (
        await asPerson(by, (tx) =>
          tx.execute<{ id: string }>(
            sql`SELECT core.set_tenant_status(${bare}::uuid, ${to}, 'setup_step',
                                              'Example reason text')::text AS id`,
          ),
        )
      ).rows[0]!.id;
    await status(directorA, 'contracted');
    const termination = await status(directorA, 'terminated');
    await asPerson(directorB, (tx) =>
      tx.execute(sql`SELECT core.approve_tenant_status_change(${termination}::uuid)`),
    );
    // No approved plan: the fixture's plan is closed (as if never approved).
    const owner = await connect(MIGRATOR_ROLE, DB);
    try {
      await owner.query('BEGIN');
      await owner.query('ALTER TABLE franchise.teach_out_plans NO FORCE ROW LEVEL SECURITY');
      await owner.query('ALTER TABLE franchise.teach_out_plans DISABLE TRIGGER USER');
      await owner.query(
        `UPDATE franchise.teach_out_plans SET status = 'closed' WHERE tenant_id = $1`,
        [bare],
      );
      await owner.query('ALTER TABLE franchise.teach_out_plans ENABLE TRIGGER USER');
      await owner.query('ALTER TABLE franchise.teach_out_plans FORCE ROW LEVEL SECURITY');
      await owner.query('COMMIT');
    } finally {
      await owner.end();
    }
    const write = async (person: FakePerson) => ({
      caller: await callerOf(person),
      tenantId: bare,
      idempotency: idem('POST /test'),
    });
    const opened = await openExitCase(api.writer, await write(directorA));
    expect(opened.body).toMatchObject({ teachOutPlanId: null, successorTenantId: HQ_TENANT_ID });
    await removeExitAccess(api.writer, await write(directorB));
    expect((await loadCallerAccess(api.writer, bareAdmin.personId)).tenantIds).not.toContain(bare);
    const moved = await moveExitStudents(api.writer, await write(directorA));
    expect(moved.body.exitCase.blockers).toEqual([]);
  });

  it('never lets a master franchise exit reach the franchises below it', async () => {
    const master = await createNetworkTenant(DB, 'master_franchise', HQ_TENANT_ID, 'Example M X');
    const below = await createNetworkTenant(DB, 'franchise', master, 'Example Below X');
    const tenants = await asOwnerRole(DB, 'fn_core_memberships', (client) =>
      client.query<{ master: string[]; below: string[] }>(
        `SELECT core.exit_tenants($1)::text[] AS master, core.exit_tenants($2)::text[] AS below`,
        [master, below],
      ),
    );
    expect(tenants.rows[0]!.master).toEqual([]);
    expect(tenants.rows[0]!.below).toEqual([below]);
  });
});
