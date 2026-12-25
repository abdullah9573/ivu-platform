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
/** An encrypted-envelope placeholder the table checks accept (fake bytes). */
const ENVELOPE = `decode('49564501' || repeat('00', 40), 'hex')`;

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
  async function enrol(
    person: FakePerson,
    tenantId: string,
    applicationId: string = randomUUID(),
  ): Promise<void> {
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
            applicationId,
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

  /**
   * Admissions rows of the franchise, its centre and another franchise
   * (Milestone 2 task 10), written as the table owner: catalog entries,
   * applications in several states and a contacted lead.
   */
  const rows = {
    entryPublished: randomUUID(),
    entryDraft: randomUUID(),
    entryCentre: randomUUID(),
    entryOther: randomUUID(),
    submitted: randomUUID(),
    offered: randomUUID(),
    accepted: randomUUID(),
    enrolledAccepted: randomUUID(),
    held: randomUUID(),
    heldPerson: randomUUID(),
    hold: randomUUID(),
    rejected: randomUUID(),
    centreReview: randomUUID(),
    otherSubmitted: randomUUID(),
    draft: randomUUID(),
    lead: randomUUID(),
  };

  async function admissionsFixtures(): Promise<void> {
    const entry = (id: string, tenant: string, status: 'draft' | 'published') =>
      status === 'draft'
        ? `('${tenant}', '${id}', '${FIXTURE_PROGRAM_VERSION}', '${intakeId}', 'XA', 'hybrid',
            now() - interval '1 day', 'draft', NULL, '${registrar.personId}', NULL, NULL)`
        : `('${tenant}', '${id}', '${FIXTURE_PROGRAM_VERSION}', '${intakeId}', 'XA', 'online',
            now() - interval '1 day', 'published', '${randomUUID()}', '${registrar.personId}',
            '${registrar.personId}', now())`;
    const application = (
      id: string,
      entryId: string,
      tenant: string | null,
      status: string,
      person: string = randomUUID(),
    ) =>
      tenant === null
        ? `('${id}', '${randomUUID()}', '${entryId}', '${intakeId}', '${FIXTURE_PROGRAM_VERSION}',
            NULL, NULL, '${randomUUID()}', now(), '${randomUUID()}', ${ENVELOPE}, 'draft', NULL)`
        : `('${id}', '${person}', '${entryId}', '${intakeId}', '${FIXTURE_PROGRAM_VERSION}',
            '${tenant}', 'A2099-${String(Math.floor(Math.random() * 9e6) + 1e6)}',
            '${randomUUID()}', now(), '${randomUUID()}', ${ENVELOPE}, '${status}', now())`;
    await asTableOwner(
      ['admissions.catalog_entries', 'admissions.applications', 'admissions.leads'],
      async (client) => {
        // The timeline triggers record a signed-in person's step; these rows
        // are fixtures, written with them off inside this transaction.
        await client.query('ALTER TABLE admissions.applications DISABLE TRIGGER record_status');
        await client.query('ALTER TABLE admissions.leads DISABLE TRIGGER record_status');
        await client.query('ALTER TABLE admissions.leads DISABLE TRIGGER guard_change_v2');
        await client.query(`
          INSERT INTO admissions.catalog_entries (tenant_id, id, program_version_id, intake_id,
            country_code, delivery_mode, published_from, status, program_authorization_id,
            created_by, published_by, published_at) VALUES
            ${entry(rows.entryPublished, franchise, 'published')},
            ${entry(rows.entryDraft, franchise, 'draft')},
            ${entry(rows.entryCentre, centre, 'published')},
            ${entry(rows.entryOther, otherFranchise, 'published')}`);
        await client.query(`
          INSERT INTO admissions.applications (id, person_id, catalog_entry_id, intake_id,
            program_version_id, handling_tenant_id, application_number, policy_version_id,
            policy_accepted_at, answers_dek_id, form_answers_enc, status, submitted_at) VALUES
            ${application(rows.submitted, rows.entryPublished, franchise, 'submitted')},
            ${application(rows.offered, rows.entryPublished, franchise, 'offer_made')},
            ${application(rows.accepted, rows.entryPublished, franchise, 'accepted')},
            ${application(rows.enrolledAccepted, rows.entryPublished, franchise, 'accepted')},
            ${application(rows.held, rows.entryPublished, franchise, 'submitted', rows.heldPerson)},
            ${application(rows.rejected, rows.entryPublished, franchise, 'rejected')},
            ${application(rows.centreReview, rows.entryCentre, centre, 'under_review')},
            ${application(rows.otherSubmitted, rows.entryOther, otherFranchise, 'submitted')},
            ${application(rows.draft, rows.entryPublished, null, 'draft')}`);
        await client.query(
          `INSERT INTO admissions.leads (tenant_id, id, catalog_entry_id, campaign_source, status,
             dek_id, given_name_enc, family_name_enc, email_enc, email_hmac, hmac_key_version,
             first_contact_at, first_contact_method, first_contact_by, created_by)
           VALUES ($1, $2, $3, 'example', 'contacted', $4, ${ENVELOPE}, ${ENVELOPE}, ${ENVELOPE},
                   decode(repeat('ab', 32), 'hex'), 1, now(), 'email', $5, $5)`,
          [franchise, rows.lead, rows.entryPublished, randomUUID(), registrar.personId],
        );
        await client.query('ALTER TABLE admissions.applications ENABLE TRIGGER record_status');
        await client.query('ALTER TABLE admissions.leads ENABLE TRIGGER record_status');
        await client.query('ALTER TABLE admissions.leads ENABLE TRIGGER guard_change_v2');
      },
    );
    // A legal hold on one applicant (SEC-08), placed as the table owner.
    await holdRow(
      `INSERT INTO privacy.legal_holds (tenant_id, id, scope_type, scope_id, reason_code,
         case_reference, placed_by)
       VALUES ('${HQ_TENANT_ID}', '${rows.hold}', 'person', '${rows.heldPerson}', 'litigation',
               'CASE-EXAMPLE-1', '${registrar.personId}')`,
    );
  }

  /** One statement on privacy.legal_holds as the table owner (a fixture). */
  async function holdRow(statement: string): Promise<void> {
    await asTableOwner(['privacy.legal_holds'], async (client) => {
      await client.query('ALTER TABLE privacy.legal_holds DISABLE TRIGGER guard_change');
      await client.query('ALTER TABLE privacy.legal_holds DISABLE TRIGGER record_status');
      await client.query(statement);
      await client.query('ALTER TABLE privacy.legal_holds ENABLE TRIGGER guard_change');
      await client.query('ALTER TABLE privacy.legal_holds ENABLE TRIGGER record_status');
    });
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
    // The student's enrollment came from an accepted application (task 10).
    await enrol(student, franchise, rows.enrolledAccepted);
    await enrol(await registerFakePerson(api, keyStore, fakeEmail('centre-student')), centre);
    await admissionsFixtures();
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

    // Move students: their links close; the record stays with HQ. The
    // franchise's live applications move to HQ too, but one is under a legal
    // hold (SEC-08): it stays, and the step is not stamped (Milestone 2
    // task 10).
    expect(await problemOf(moveExitStudents(api.writer, await writeOf(directorA)))).toEqual({
      status: 409,
      code: 'franchise.exit_applications_left',
    });
    const waiting = await readExitCase(api.writer, await callerOf(directorA), franchise);
    expect(waiting.studentsMovedAt).toBeNull();
    expect(waiting.blockers).toEqual(['franchise.exit_students_not_moved']);
    // Once the hold is released, the step runs again and is stamped.
    await holdRow(
      `UPDATE privacy.legal_holds
          SET release_requested_by = '${registrar.personId}', release_requested_at = now(),
              release_reason_code = 'matter_closed', released_by = '${directorB.personId}',
              released_at = now()
        WHERE id = '${rows.hold}'`,
    );
    const moved = await moveExitStudents(api.writer, await writeOf(directorA));
    // The links were already ended by the first run (safe to repeat).
    expect(moved.body.changed).toBe(0);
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

  // Reads what the main exit test's "move students" step did (runs after it).
  it("withdrew the ended franchise's entries and moved its live applications to HQ (M2-10)", async () => {
    const client = await connect(MIGRATOR_ROLE, DB);
    try {
      await client.query('BEGIN');
      await client.query('ALTER TABLE admissions.catalog_entries NO FORCE ROW LEVEL SECURITY');
      await client.query('ALTER TABLE admissions.applications NO FORCE ROW LEVEL SECURITY');
      await client.query('ALTER TABLE admissions.status_history NO FORCE ROW LEVEL SECURITY');
      const entries = await client.query<{ id: string; status: string; reason: string | null }>(
        `SELECT id::text, status, withdrawal_reason_code AS reason FROM admissions.catalog_entries
          WHERE id = ANY ($1::uuid[])`,
        [[rows.entryPublished, rows.entryDraft, rows.entryCentre, rows.entryOther]],
      );
      const entryOf = (id: string) => entries.rows.find((row) => row.id === id);
      for (const id of [rows.entryPublished, rows.entryDraft, rows.entryCentre]) {
        expect(entryOf(id)).toMatchObject({ status: 'withdrawn', reason: 'no_longer_offered' });
      }
      expect(entryOf(rows.entryOther)?.status).toBe('published');

      const apps = await client.query<{ id: string; tenant: string | null; status: string }>(
        `SELECT id::text, handling_tenant_id::text AS tenant, status FROM admissions.applications
          WHERE id = ANY ($1::uuid[])`,
        [Object.values(rows)],
      );
      const appOf = (id: string) => apps.rows.find((row) => row.id === id);
      // Live applications continue with HQ, in the same status.
      expect(appOf(rows.submitted)).toMatchObject({ tenant: HQ_TENANT_ID, status: 'submitted' });
      expect(appOf(rows.offered)).toMatchObject({ tenant: HQ_TENANT_ID, status: 'offer_made' });
      // The once-held application moved on the second run.
      expect(appOf(rows.held)).toMatchObject({ tenant: HQ_TENANT_ID, status: 'submitted' });
      expect(appOf(rows.centreReview)).toMatchObject({
        tenant: HQ_TENANT_ID,
        status: 'under_review',
      });
      // Decided ones keep their history; another franchise's stay; a draft
      // has no handling tenant.
      expect(appOf(rows.rejected)?.tenant).toBe(franchise);
      // An accepted application waiting for its enrollment moves (the gate
      // refuses an ended tenant); an enrolled one keeps its history.
      expect(appOf(rows.accepted)).toMatchObject({ tenant: HQ_TENANT_ID, status: 'accepted' });
      expect(appOf(rows.enrolledAccepted)?.tenant).toBe(franchise);
      expect(appOf(rows.otherSubmitted)?.tenant).toBe(otherFranchise);
      expect(appOf(rows.draft)?.tenant).toBeNull();
      const history = await client.query<{ n: number }>(
        `SELECT count(*)::integer AS n FROM admissions.status_history
          WHERE entity_type = 'admissions.application_handler' AND reason_code = 'franchise_closed'
            AND actor_id = $1`,
        [directorA.personId],
      );
      expect(history.rows[0]!.n).toBe(5);
    } finally {
      await client.query('ROLLBACK');
      await client.end();
    }
  });

  it('refuses a submission or a lead conversion under the ended franchise (M2-10)', async () => {
    /** One statement in a rolled-back transaction, as the owner or as the submission's role. */
    const attempt = async (statement: string, asSubmitter = false): Promise<string> => {
      const client = await connect(MIGRATOR_ROLE, DB);
      try {
        await client.query('BEGIN');
        if (asSubmitter) {
          // The lead guard needs a signed-in person; the conversion runs as
          // the submission definer's owner (the real path).
          await client.query(`SELECT set_config('app.person_id', $1, true)`, [registrar.personId]);
          await client.query('SET LOCAL ROLE fn_admissions_submit');
        }
        await client.query(statement);
        return 'allowed';
      } catch (error) {
        return (error as Error).message;
      } finally {
        await client.query('ROLLBACK');
        await client.end();
      }
    };
    // The submission's own role, with a signed-in person, is refused.
    expect(
      await attempt(
        `UPDATE admissions.applications
                        SET status = 'submitted', submitted_at = now(),
                            handling_tenant_id = '${franchise}', application_number = 'A2099-9999999'
                      WHERE id = '${rows.draft}'`,
        true,
      ),
    ).toContain('admissions.franchise_not_open');
    expect(
      await attempt(
        `UPDATE admissions.leads
                        SET status = 'converted', converted_application_id = '${rows.draft}'
                      WHERE tenant_id = '${franchise}' AND id = '${rows.lead}'`,
        true,
      ),
    ).toContain('admissions.franchise_not_open');
    // Another franchise still recruits.
    expect(
      await attempt(
        `UPDATE admissions.applications
                        SET status = 'submitted', submitted_at = now(),
                            handling_tenant_id = '${otherFranchise}',
                            application_number = 'A2099-9999998'
                      WHERE id = '${rows.draft}'`,
        true,
      ),
    ).toBe('allowed');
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
