import { randomBytes, randomUUID } from 'node:crypto';
import { HttpException } from '@nestjs/common';
import type pg from 'pg';
import {
  HQ_TENANT_ID,
  idempotencyRequestHash,
  loadCallerAccess,
  type DatabaseClients,
} from './platform/index.js';
import { signedAgreementFor } from './platform/db/testing/agreement-fixtures.js';
import { FIXTURE_PROGRAM_VERSION } from './platform/db/testing/catalog-fixtures.js';
import {
  asOwnerRole,
  bootstrapGrant,
  createNetworkTenant,
  fakeEmail,
  registerFakePerson,
  seedOperator,
  seedTestCountry,
  type FakePerson,
  type SeededOperator,
} from './platform/db/testing/identity-fixtures.js';
import { connect, createTestClients } from './platform/db/testing/test-database.js';
import { MIGRATOR_ROLE } from './platform/db/roles.js';
import { LocalKeyStore } from './platform/key-store/testing/local-key-store.js';
import { readFranchiseDashboard, type DashboardCaller } from './modules/franchise/index.js';
import { createCalendar, createIntake, createSession } from './modules/sis/index.js';

// The franchise dashboard against the real database (Milestone 1 task 34
// "Done when": two franchisees see only their own figures (OPS-01); HQ
// sees each franchise only with the permission). Every figure is read in
// the caller's scope narrowed to the franchise, through each module's own
// interface; the helpdesk counts through its definer, which checks the
// dashboard code again.
//
// Fixture rows are written as the table owner with the tables' guard
// triggers off for that one transaction (as agreement-fixtures.ts does for
// RLS): this suite tests the reads, and each write path has its own suite
// (tasks 21, 23, 24, 27, 28, 55). Foreign keys and CHECKs still hold.
// Tenants, persons, numbers and amounts are fake. scratch_franchise_dashboard
// is used only by this file.

const DB = 'scratch_franchise_dashboard';
const DAY = 24 * 60 * 60 * 1000;

/** A fake envelope of the stored format (magic bytes, then random bytes). */
function envelope(): Buffer {
  return Buffer.concat([Buffer.from('49564501', 'hex'), randomBytes(40)]);
}

function civil(date: Date): string {
  return date.toISOString().slice(0, 10);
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

describe('franchise dashboard (M1-34, OPS-01)', () => {
  const keyStore = new LocalKeyStore({ nodeEnv: 'test' });
  // Every franchise here is in UTC, so the window is the UTC calendar.
  const now = new Date();
  const today = civil(now);
  const monthStart = `${today.slice(0, 7)}-01`;
  const beforeMonth = new Date(Date.parse(`${monthStart}T00:00:00Z`) - 5 * DAY);
  const inDays = (days: number): string => civil(new Date(now.getTime() + days * DAY));
  let api: DatabaseClients;
  let seeded: SeededOperator;
  let franchiseA: string;
  let franchiseB: string;
  let centreA: string;
  let intakeId: string;
  let adminA: FakePerson & { membershipId: string };
  let adminB: FakePerson & { membershipId: string };
  let counsellorA: FakePerson & { membershipId: string };
  let directorHq: FakePerson & { membershipId: string };

  async function member(
    tenantId: string,
    roleCode: string,
    label: string,
    secondApprovedBy?: string,
  ): Promise<FakePerson & { membershipId: string }> {
    const person = await registerFakePerson(api, keyStore, fakeEmail(label));
    const membershipId = randomUUID();
    await asOwnerRole(DB, 'fn_core_memberships', (client) =>
      client.query(
        `INSERT INTO core.memberships (tenant_id, id, person_id, kind, origin, valid_from)
         VALUES ($1, $2, $3, 'staff', 'seed', now() - interval '1 day')`,
        [tenantId, membershipId, person.personId],
      ),
    );
    await bootstrapGrant(DB, {
      tenantId,
      membershipId,
      roleCode,
      requestedBy: seeded.runbookA.personId,
      approvedBy: seeded.runbookB.personId,
      ...(secondApprovedBy === undefined ? {} : { secondApprovedBy }),
    });
    return { ...person, membershipId };
  }

  async function callerOf(person: FakePerson): Promise<DashboardCaller> {
    const access = await loadCallerAccess(api.writer, person.personId);
    return { personId: person.personId, tenantIds: access.tenantIds };
  }

  /** Writes fixture rows as the table owner, past RLS and the guard triggers, in one transaction. */
  async function asTableOwner(
    tables: readonly string[],
    work: (client: pg.Client) => Promise<unknown>,
  ): Promise<void> {
    const client = await connect(MIGRATOR_ROLE, DB);
    try {
      await client.query('BEGIN');
      for (const table of tables) {
        await client.query(`ALTER TABLE ${table} NO FORCE ROW LEVEL SECURITY`);
        await client.query(`ALTER TABLE ${table} DISABLE TRIGGER USER`);
      }
      await work(client);
      for (const table of tables) {
        await client.query(`ALTER TABLE ${table} ENABLE TRIGGER USER`);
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

  // -------------------------------------------------------------------------
  // Fixture rows
  // -------------------------------------------------------------------------

  async function lead(tenantId: string, createdAt: Date): Promise<void> {
    await asTableOwner(['admissions.leads'], (client) =>
      client.query(
        `INSERT INTO admissions.leads (tenant_id, catalog_entry_id, campaign_source, status,
           dek_id, hmac_key_version, pii_shredded_at, created_by, created_at)
         VALUES ($1, $2, 'example_fair', 'new', $3, 1, now(), $4, $5)`,
        [tenantId, randomUUID(), randomUUID(), randomUUID(), createdAt],
      ),
    );
  }

  let applicationCounter = 0;
  async function application(
    tenantId: string,
    submittedAt: Date,
    status = 'submitted',
  ): Promise<string> {
    applicationCounter += 1;
    const id = randomUUID();
    await asTableOwner(['admissions.applications'], (client) =>
      client.query(
        `INSERT INTO admissions.applications (id, person_id, catalog_entry_id, intake_id,
           program_version_id, handling_tenant_id, application_number, policy_version_id,
           policy_accepted_at, answers_dek_id, form_answers_enc, status, submitted_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $9)`,
        [
          id,
          randomUUID(),
          randomUUID(),
          intakeId,
          FIXTURE_PROGRAM_VERSION,
          tenantId,
          `A2099-${String(applicationCounter).padStart(7, '0')}`,
          randomUUID(),
          submittedAt,
          randomUUID(),
          envelope(),
          status,
        ],
      ),
    );
    return id;
  }

  async function offer(tenantId: string, applicationId: string, expiresAt: Date): Promise<void> {
    await asTableOwner(['admissions.offers'], (client) =>
      client.query(
        `INSERT INTO admissions.offers (application_id, kind, response_days, expires_at,
           issued_by, issued_for_tenant_id, program_authorization_id, issued_at)
         VALUES ($1, 'unconditional', 14, $2, $3, $4, $5, $6)`,
        [applicationId, expiresAt, randomUUID(), tenantId, randomUUID(), now],
      ),
    );
  }

  let studentCounter = 0;
  /**
   * A student linked to `linkedTo` (a closed link for `closedLinks`) with
   * one program enrollment made through `via`.
   */
  async function enrollment(options: {
    readonly via: string;
    readonly linkedTo: readonly string[];
    readonly closedLinks?: readonly string[];
    readonly createdAt: Date;
    readonly startedOn: string;
    /** Withdrawn this month (the timeline says when). */
    readonly withdrawnNow?: boolean;
  }): Promise<void> {
    studentCounter += 1;
    const studentId = randomUUID();
    const enrollmentId = randomUUID();
    await asTableOwner(
      ['sis.students', 'sis.student_tenant_links', 'sis.program_enrollments', 'sis.status_history'],
      async (client) => {
        await client.query(
          `INSERT INTO sis.students (student_id, student_number, first_enrolled_at, created_at)
           VALUES ($1, $2, $3, $3)`,
          [studentId, `S${String(900_000_000 + studentCounter)}`, options.createdAt],
        );
        for (const tenantId of [...options.linkedTo, ...(options.closedLinks ?? [])]) {
          const closed = options.closedLinks?.includes(tenantId) ?? false;
          await client.query(
            `INSERT INTO sis.student_tenant_links (student_id, tenant_id, valid_from, valid_to,
               reason, source_type, source_id)
             VALUES ($1, $2, $3, $4, 'delivering', 'program_enrollment', $5)`,
            [studentId, tenantId, options.createdAt, closed ? now : null, enrollmentId],
          );
        }
        await client.query(
          `INSERT INTO sis.program_enrollments (id, student_id, program_version_id, intake_id,
             enrolled_via_tenant_id, application_id, program_authorization_id, status,
             started_on, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $10)`,
          [
            enrollmentId,
            studentId,
            FIXTURE_PROGRAM_VERSION,
            intakeId,
            options.via,
            randomUUID(),
            randomUUID(),
            options.withdrawnNow === true ? 'withdrawn' : 'active',
            options.startedOn,
            options.createdAt,
          ],
        );
        await client.query(
          `INSERT INTO sis.status_history (student_id, entity_type, entity_id, to_status,
             reason_code, actor_type, effective_at, created_at)
           VALUES ($1, 'sis.program_enrollment', $2, 'active', 'enrolled', 'system', $3, $3)`,
          [studentId, enrollmentId, options.createdAt],
        );
        if (options.withdrawnNow === true) {
          await client.query(
            `INSERT INTO sis.status_history (student_id, entity_type, entity_id, from_status,
               to_status, reason_code, actor_type, effective_at, created_at)
             VALUES ($1, 'sis.program_enrollment', $2, 'active', 'withdrawn', 'withdrawn',
                     'system', $3, $3)`,
            [studentId, enrollmentId, now],
          );
        }
      },
    );
  }

  async function ticket(
    tenantId: string,
    handlingTenantId: string | null,
    kind: string,
    options: { readonly sensitive?: boolean; readonly overdue?: boolean; readonly topic?: string },
  ): Promise<void> {
    await asTableOwner(['services.tickets'], (client) =>
      kind === 'safeguarding'
        ? client.query(
            `INSERT INTO services.tickets (tenant_id, kind, priority, dek_id)
             VALUES ($1, 'safeguarding', 'high', $2)`,
            [tenantId, randomUUID()],
          )
        : client.query(
            `INSERT INTO services.tickets (tenant_id, kind, priority, dek_id, person_id,
               handling_tenant_id, sensitive, topic, first_response_due_at, resolution_due_at)
             VALUES ($1, $2, 'standard', $3, $4, $5, $6, $7, $8::timestamptz, $8::timestamptz + interval '2 days')`,
            [
              tenantId,
              kind,
              randomUUID(),
              randomUUID(),
              handlingTenantId,
              options.sensitive ?? false,
              options.topic ?? 'account_access',
              options.overdue === true
                ? new Date(now.getTime() - 3 * DAY)
                : new Date(now.getTime() + DAY),
            ],
          ),
    );
  }

  async function staffCheck(
    tenantId: string,
    membershipId: string,
    kind: 'training' | 'certification',
    expiresOn: string,
  ): Promise<void> {
    await asTableOwner(['franchise.staff_checks'], (client) =>
      client.query(
        `INSERT INTO franchise.staff_checks (tenant_id, membership_id, kind, outcome, checked_on,
           expires_on, evidence_file_id, recorded_by)
         VALUES ($1, $2, $3, 'passed', '2020-01-01', $4, $5, $6)`,
        [tenantId, membershipId, kind, expiresOn, randomUUID(), randomUUID()],
      ),
    );
  }

  beforeAll(async () => {
    await seedTestCountry(DB);
    api = createTestClients('app_api', DB);
    seeded = await seedOperator(DB, api, keyStore);
    franchiseA = await createNetworkTenant(DB, 'franchise', HQ_TENANT_ID, 'Example Franchise A');
    franchiseB = await createNetworkTenant(DB, 'franchise', HQ_TENANT_ID, 'Example Franchise B');
    centreA = await createNetworkTenant(DB, 'centre', franchiseA, 'Example Centre A');
    adminA = await member(franchiseA, 'franchise_admin', 'admin-a');
    adminB = await member(franchiseB, 'franchise_admin', 'admin-b');
    counsellorA = await member(franchiseA, 'counsellor', 'counsellor-a');
    const privacyOfficer = await member(HQ_TENANT_ID, 'privacy_officer', 'privacy-officer');
    directorHq = await member(
      HQ_TENANT_ID,
      'franchise_director',
      'director-hq',
      privacyOfficer.personId,
    );

    const registrar = { personId: randomUUID(), tenantIds: [HQ_TENANT_ID] };
    const structure = () => ({
      caller: registrar,
      idempotency: {
        key: `test-${randomUUID()}`,
        route: 'POST /v1/test',
        requestHash: idempotencyRequestHash({ method: 'POST', route: '/test', body: {} }),
      },
    });
    const calendar = await createCalendar(api.writer, structure(), {
      code: `CAL-${randomUUID().slice(0, 8).toUpperCase()}`,
      name: 'Example calendar',
    });
    const session = await createSession(api.writer, structure(), calendar.value.id, {
      sessionType: 'term',
      code: 'T2099A',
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

    // The agreements: A's renewal notice day has passed (it ends in 20
    // days, 30 days' notice); B's runs to 2099.
    await signedAgreementFor(DB, franchiseA, {
      programVersionIds: [FIXTURE_PROGRAM_VERSION],
      countries: ['XA'],
      exclusivity: 'non_exclusive',
      expiresOn: inDays(20),
    });
    await signedAgreementFor(DB, franchiseB, {
      programVersionIds: [FIXTURE_PROGRAM_VERSION],
      countries: ['XA'],
      exclusivity: 'non_exclusive',
    });

    // Leads: two this month and one before it for A; one for B.
    await lead(franchiseA, now);
    await lead(franchiseA, now);
    await lead(franchiseA, beforeMonth);
    await lead(franchiseB, now);

    // Applications: two live ones this month and a withdrawn one for A
    // (gone from A's view); one for B. One offer each, A's due in 2 days.
    const appA = await application(franchiseA, now);
    await application(franchiseA, now);
    await application(franchiseA, now, 'withdrawn');
    const appB = await application(franchiseB, now);
    await offer(franchiseA, appA, new Date(now.getTime() + 2 * DAY));
    await offer(franchiseB, appB, new Date(now.getTime() + 2 * DAY));

    // Enrollments through A: one from before the month still active, one
    // from before the month withdrawn this month, two this month (one
    // starts in two days, the other started before). A student linked to A and B enrolled through B
    // stays B's; a student whose link to A has closed leaves A's view.
    await enrollment({
      via: franchiseA,
      linkedTo: [franchiseA],
      createdAt: beforeMonth,
      startedOn: civil(beforeMonth),
    });
    await enrollment({
      via: franchiseA,
      linkedTo: [franchiseA],
      createdAt: beforeMonth,
      startedOn: civil(beforeMonth),
      withdrawnNow: true,
    });
    await enrollment({
      via: franchiseA,
      linkedTo: [franchiseA],
      createdAt: now,
      startedOn: inDays(2),
    });
    await enrollment({
      via: franchiseA,
      linkedTo: [franchiseA],
      createdAt: now,
      startedOn: civil(beforeMonth),
    });
    await enrollment({
      via: franchiseB,
      linkedTo: [franchiseA, franchiseB],
      createdAt: now,
      startedOn: civil(beforeMonth),
    });
    await enrollment({
      via: franchiseA,
      linkedTo: [],
      closedLinks: [franchiseA],
      createdAt: beforeMonth,
      startedOn: civil(beforeMonth),
    });

    // Tickets: A handles two of its own (one past its time limit) and one
    // of its centre; a sensitive case, a complaint and a safeguarding case
    // are never counted; B has one.
    await ticket(franchiseA, franchiseA, 'support', {});
    await ticket(franchiseA, franchiseA, 'support', { overdue: true });
    await ticket(centreA, franchiseA, 'support', {});
    await ticket(franchiseA, franchiseA, 'accessibility', {
      sensitive: true,
      topic: 'learning_materials',
      overdue: true,
    });
    await ticket(franchiseA, franchiseA, 'complaint', { topic: 'service', overdue: true });
    await ticket(franchiseA, null, 'safeguarding', {});
    await ticket(franchiseB, franchiseB, 'support', { overdue: true });

    // Staff checks of A: the admin's training expires in 3 days; the
    // counsellor has no training and a certification that expired
    // yesterday.
    await staffCheck(franchiseA, adminA.membershipId, 'training', inDays(3));
    await staffCheck(franchiseA, counsellorA.membershipId, 'certification', inDays(-1));
    await staffCheck(franchiseB, adminB.membershipId, 'training', '2099-01-01');

    // A reopened checklist item of A (the latest entry counts).
    await asTableOwner(['franchise.onboarding_tasks'], async (client) => {
      for (const [status, reason, at] of [
        ['done', null, beforeMonth],
        ['reopened', 'evidence_expired', now],
      ] as const) {
        await client.query(
          `INSERT INTO franchise.onboarding_tasks (tenant_id, code, status, reason_code,
             recorded_by, recorded_at)
           VALUES ($1, 'staff_training', $2, $3, $4, $5)`,
          [franchiseA, status, reason, randomUUID(), at],
        );
      }
    });
  }, 240_000);

  afterAll(async () => {
    await api?.close();
  });

  it('shows a franchisee only its own figures (OPS-01)', async () => {
    const dashboard = await readFranchiseDashboard(
      api.reader,
      await callerOf(adminA),
      franchiseA,
      now,
    );
    const previous = new Date(Date.parse(`${monthStart}T00:00:00Z`) - DAY);
    expect(dashboard).toEqual({
      tenantId: franchiseA,
      name: 'Example Franchise A',
      status: 'approved',
      timezone: 'UTC',
      asOf: now.toISOString(),
      month: today.slice(0, 7),
      contract: {
        status: 'signed',
        effectiveFrom: '2020-01-01',
        expiresOn: inDays(20),
        renewalNoticeOn: inDays(-10),
      },
      territories: [
        {
          countryCode: 'XA',
          areaCode: 'XA',
          name: expect.any(String),
          exclusivity: 'non_exclusive',
        },
      ],
      upNext: [
        { code: 'staff_checks_expired', count: 1, dueOn: inDays(-1) },
        { code: 'staff_training_missing', count: 1, dueOn: null },
        { code: 'contract_renewal_due', count: 1, dueOn: inDays(20) },
        { code: 'onboarding_tasks_reopened', count: 1, dueOn: null },
        { code: 'tickets_past_time_limit', count: 1, dueOn: null },
        { code: 'staff_checks_expiring', count: 1, dueOn: inDays(3) },
      ],
      figures: {
        activeLearners: 3,
        activeLearnersChange: 1,
        newEnrolments: 2,
        openTickets: 3,
        ticketsPastTimeLimit: 1,
      },
      funnel: { enquiries: 2, applied: 2, offers: 1, enrolled: 2 },
      statement: { month: civil(previous).slice(0, 7), book: 'franchise', totals: [] },
      thisWeek: [
        { date: inDays(2), code: 'students_start', count: 1 },
        { date: inDays(2), code: 'offer_replies_due', count: 1 },
        { date: inDays(3), code: 'staff_checks_expire', count: 1 },
      ],
    });

    const other = await readFranchiseDashboard(api.reader, await callerOf(adminB), franchiseB, now);
    expect(other).toMatchObject({
      tenantId: franchiseB,
      contract: { status: 'signed', expiresOn: '2099-12-31' },
      upNext: [{ code: 'tickets_past_time_limit', count: 1, dueOn: null }],
      figures: {
        activeLearners: 1,
        activeLearnersChange: 1,
        newEnrolments: 1,
        openTickets: 1,
        ticketsPastTimeLimit: 1,
      },
      funnel: { enquiries: 1, applied: 1, offers: 1, enrolled: 1 },
      thisWeek: [{ date: inDays(2), code: 'offer_replies_due', count: 1 }],
    });
  });

  it("answers 404 for another franchise's dashboard and for HQ (TEN-01)", async () => {
    expect(
      await problemOf(readFranchiseDashboard(api.reader, await callerOf(adminA), franchiseB)),
    ).toMatchObject({ status: 404 });
    expect(
      await problemOf(readFranchiseDashboard(api.reader, await callerOf(adminA), HQ_TENANT_ID)),
    ).toMatchObject({ status: 404 });
    // A centre is in A's scope but has no dashboard of its own.
    expect(
      await problemOf(readFranchiseDashboard(api.reader, await callerOf(adminA), centreA)),
    ).toMatchObject({ status: 404 });
  });

  it('counts tickets only for a holder of the dashboard code: the database checks it again', async () => {
    // The route refuses first (OpenFGA); this is the defense in depth: a
    // counsellor of A, whose scope holds A, lacks franchise.dashboard.read.
    const caller = await callerOf(counsellorA);
    expect(caller.tenantIds).toContain(franchiseA);
    expect(await problemOf(readFranchiseDashboard(api.reader, caller, franchiseA))).toEqual({
      status: 403,
      code: 'services.permission_denied',
    });
  });

  /** The dashboard reads audited on a franchise's stream, by actor (the sealer reads every event). */
  async function dashboardReads(tenantId: string): Promise<string[]> {
    const sealer = createTestClients('app_audit_sealer', DB);
    try {
      const { rows } = await sealer.writerPool.query<{ actor_id: string }>(
        `SELECT e.actor_id::text FROM audit.events e
          WHERE e.tenant_id = $1 AND e.action = 'franchise.dashboard.read'
            AND e.category = 'data_access'
          ORDER BY e.id`,
        [tenantId],
      );
      return rows.map((row) => row.actor_id);
    } finally {
      await sealer.close();
    }
  }

  it("lets the HQ franchise director read any franchise's dashboard, audited (owner decision 2026-12-24)", async () => {
    const audit = { writer: api.writer, route: 'GET /v1/franchises/:tenantId/dashboard' };
    const before = await dashboardReads(franchiseA);
    const dashboard = await readFranchiseDashboard(
      api.reader,
      await callerOf(directorHq),
      franchiseA,
      now,
      audit,
    );
    expect(dashboard).toMatchObject({
      tenantId: franchiseA,
      figures: { activeLearners: 3, openTickets: 3 },
      funnel: { enquiries: 2, applied: 2, offers: 1, enrolled: 2 },
    });
    // The same director reads franchise B too (HQ inherits down).
    await expect(
      readFranchiseDashboard(api.reader, await callerOf(directorHq), franchiseB, now, audit),
    ).resolves.toMatchObject({ tenantId: franchiseB });
    // HQ's read is audited on the franchise's own stream (TEN-05); the
    // franchise's own admin reading its dashboard is not.
    await readFranchiseDashboard(api.reader, await callerOf(adminA), franchiseA, now, audit);
    expect((await dashboardReads(franchiseA)).slice(before.length)).toEqual([directorHq.personId]);
    expect(await dashboardReads(franchiseB)).toContain(directorHq.personId);
    // An HQ read without its audit target is refused (fail closed, TEN-05).
    await expect(
      readFranchiseDashboard(api.reader, await callerOf(directorHq), franchiseA, now),
    ).rejects.toThrow('an HQ read needs its audit');
  });
});
