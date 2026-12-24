import { randomUUID } from 'node:crypto';
import { type TenantStatus } from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import {
  HQ_TENANT_ID,
  loadCallerAccess,
  withTransactionContext,
} from '../../../../platform/index.js';
import { signedAgreementFor } from '../../../../platform/db/testing/agreement-fixtures.js';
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
} from '../../../../platform/db/testing/identity-fixtures.js';
import { lifecycleReadyFor } from '../../../../platform/db/testing/onboarding-fixtures.js';
import type pg from 'pg';
import {
  createTestClients,
  type ScratchDatabase,
} from '../../../../platform/db/testing/test-database.js';
import { LocalKeyStore } from '../../../../platform/key-store/testing/local-key-store.js';
import { transitionRule } from '../../../tenancy/index.js';
import { approveTransfer } from '../application/approve-transfer.js';
import { requestTransfer } from '../application/request-transfer.js';
import { acceptTransfer } from '../application/answer-transfer.js';
import { commentOnTransfer } from '../application/comment-on-transfer.js';
import type { TransferWrite } from '../application/transfer-access.js';
import * as fx from './transfer-fixtures.js';
import {
  ACCEPT,
  APPROVE,
  COMMENT,
  PROGRAM_VERSION,
  REQUEST,
  idem,
  type Student,
} from './transfer-fixtures.js';

export * from './transfer-fixtures.js';

// The fixture world of the student transfer specs (Milestone 1 task 30):
// the academic structure and the student records are set up as their
// owners, as the earlier tasks' definers would leave them. Every person and
// value is fake.

/** The fixture world of the transfer specs: people, franchises, structure and helpers. */
export type TransferWorld = Awaited<ReturnType<typeof setUpTransferWorld>>;

/**
 * Sets up a scratch database for the transfer specs (task 30): HQ holders,
 * three active franchises with admins, an authorized program and a session.
 */
export async function setUpTransferWorld(DB: ScratchDatabase) {
  const keyStore = new LocalKeyStore({ nodeEnv: 'test' });
  let tenantCounter = 0;

  const asMigrator = <T>(work: (client: pg.Client) => Promise<T>) => fx.asMigrator(DB, work);
  const ownerRead = <R extends Record<string, unknown>>(
    tables: readonly string[],
    text: string,
    values: unknown[],
  ) => fx.ownerRead<R>(DB, tables, text, values);
  const asDefinerOwner = <T>(
    role: 'fn_sis_enrollment' | 'fn_sis_links',
    work: (client: pg.Client) => Promise<T>,
  ) => fx.asDefinerOwner(DB, role, work);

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

  /** Moves a tenant's status as HQ franchise directors (two people where the rule says). */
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
      await setStatus(tenantId, from, step);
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

  // Setup.
  const api = createTestClients('app_api', DB);
  const worker = createTestClients('app_worker', DB);
  const seeded = await seedOperator(DB, api, keyStore);
  const privacyOfficer = await hqHolder('privacy_officer');
  const directorB = await hqHolder('franchise_director');
  const directorC = await hqHolder('franchise_director');
  const registrar = await hqHolder('registrar');
  const registrar2 = await hqHolder('registrar');

  const authorization = await fx.seedAuthorization(DB);

  const franchiseA = await newFranchise();
  const franchiseB = await newFranchise();
  const franchiseC = await newFranchise();
  const adminA = await franchiseAdmin(franchiseA, 'admin-a');
  const adminB = await franchiseAdmin(franchiseB, 'admin-b');
  const adminC = await franchiseAdmin(franchiseC, 'admin-c');

  const structure = await fx.seedStructure(DB, registrar.personId);
  const { intakeId } = structure;
  const offerings = structure.offerings;
  return {
    keyStore,
    api,
    worker,
    seeded,
    registrar,
    registrar2,
    franchiseA,
    franchiseB,
    franchiseC,
    adminA,
    adminB,
    adminC,
    offerings,
    asMigrator,
    ownerRead,
    asDefinerOwner,
    hqHolder,
    franchiseAdmin,
    writeOf,
    newFranchise,
    setStatus,
    newStudent,
    request,
    approve,
    openLinks,
    accept,
    comment,
    closeCommentWindow,
    franchiseReadsEnrollment,
    franchiseReadsCourse,
    close: async () => {
      await api.close();
      await worker.close();
    },
  };
}
