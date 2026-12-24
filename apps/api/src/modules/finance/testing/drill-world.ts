import { randomUUID } from 'node:crypto';
import type { TenantStatus } from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import {
  HQ_TENANT_ID,
  idempotencyRequestHash,
  loadCallerAccess,
  withTransactionContext,
  type ContextTransaction,
  type DatabaseClients,
  type IdempotencyRequest,
} from '../../../platform/index.js';
import { FIXTURE_PROGRAM_VERSION } from '../../../platform/db/testing/catalog-fixtures.js';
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
} from '../../../platform/db/testing/identity-fixtures.js';
import { lifecycleReadyFor } from '../../../platform/db/testing/onboarding-fixtures.js';
import { makeTestStudent } from '../../../platform/db/testing/student-fixtures.js';
import {
  createTestClients,
  type TestDatabase,
} from '../../../platform/db/testing/test-database.js';
import { LocalKeyStore } from '../../../platform/key-store/testing/local-key-store.js';
import { createCalendar, createIntake, createSession } from '../../sis/index.js';
import { transitionRule } from '../../tenancy/index.js';

// The people, tenants and checks of the closure and teach-out drill
// (Milestone 1 task 53; SRS REG-06, HEF-12, FMS-10; drill record
// docs/runbooks/franchise-closure.md). Each drill spec builds its own world
// in its own scratch database with the shared fixtures (identity,
// onboarding, student); everything here is fake.

/** The HQ people of the drill, each with the role the SRS gives them. */
export interface DrillPeople {
  readonly directorA: FakePerson;
  readonly directorB: FakePerson;
  readonly networkAdmin: FakePerson;
  readonly auditor: FakePerson;
  readonly registrar: FakePerson;
  readonly hqFinanceApprover: FakePerson;
}

/** One drill's database, clients, key store, HQ people and intake. */
export interface DrillWorld {
  readonly db: TestDatabase;
  readonly api: DatabaseClients;
  readonly worker: DatabaseClients;
  readonly keyStore: LocalKeyStore;
  readonly seeded: SeededOperator;
  readonly people: DrillPeople;
  readonly intakeId: string;
}

/** A fresh Idempotency-Key for one write. */
export function idem(route = 'POST /v1/tenants/{tenantId}/test'): IdempotencyRequest {
  const key = `test-${randomUUID()}`;
  return { key, route, requestHash: idempotencyRequestHash({ method: 'POST', route, body: key }) };
}

async function staffMembership(
  world: Pick<DrillWorld, 'db'>,
  tenantId: string,
  person: FakePerson,
): Promise<string> {
  const membershipId = randomUUID();
  await asOwnerRole(world.db, 'fn_core_memberships', async (client) => {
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

/** A fake person with an approved grant of `roleCode` on `tenantId` (bootstrap runbook). */
export async function member(
  world: Omit<DrillWorld, 'people' | 'intakeId'>,
  tenantId: string,
  roleCode: string,
  label: string,
  secondApprovedBy?: string,
): Promise<FakePerson> {
  const person = await registerFakePerson(world.api, world.keyStore, fakeEmail(label));
  await bootstrapGrant(world.db, {
    tenantId,
    membershipId: await staffMembership(world, tenantId, person),
    roleCode,
    requestedBy: world.seeded.runbookA.personId,
    approvedBy: world.seeded.runbookB.personId,
    ...(secondApprovedBy === undefined ? {} : { secondApprovedBy }),
  });
  return person;
}

async function drillIntake(api: DatabaseClients): Promise<string> {
  const caller = { personId: randomUUID(), tenantIds: [HQ_TENANT_ID] };
  const structure = () => ({ caller, idempotency: idem('POST /v1/test') });
  const calendar = await createCalendar(api.writer, structure(), {
    code: `CAL-${randomUUID().slice(0, 8).toUpperCase()}`,
    name: 'Example drill calendar',
  });
  const session = await createSession(api.writer, structure(), calendar.value.id, {
    sessionType: 'term',
    code: 'T2099D',
    name: 'Example drill term 2099',
    startsOn: '2099-09-01',
    endsOn: '2099-12-31',
    timezone: 'UTC',
  });
  const intake = await createIntake(api.writer, structure(), {
    programVersionId: FIXTURE_PROGRAM_VERSION,
    sessionId: session.value.id,
    applicationDeadline: '2099-08-01T00:00:00Z',
  });
  return intake.value.id;
}

/** Builds a drill world in `db`: clients, the operator, the HQ people and an intake. */
export async function drillWorld(db: TestDatabase): Promise<DrillWorld> {
  await seedTestCountry(db);
  const api = createTestClients('app_api', db);
  const worker = createTestClients('app_worker', db);
  const keyStore = new LocalKeyStore({ nodeEnv: 'test' });
  const seeded = await seedOperator(db, api, keyStore);
  const base = { db, api, worker, keyStore, seeded };
  const privacy = await member(base, HQ_TENANT_ID, 'privacy_officer', 'drill-privacy');
  const people: DrillPeople = {
    directorA: await member(base, HQ_TENANT_ID, 'franchise_director', 'drill-a', privacy.personId),
    directorB: await member(base, HQ_TENANT_ID, 'franchise_director', 'drill-b', privacy.personId),
    networkAdmin: await member(base, HQ_TENANT_ID, 'hq_network_admin', 'drill-network'),
    auditor: await member(base, HQ_TENANT_ID, 'security_auditor', 'drill-auditor'),
    registrar: await member(base, HQ_TENANT_ID, 'registrar', 'drill-registrar'),
    hqFinanceApprover: await member(base, HQ_TENANT_ID, 'hq_finance_approver', 'drill-finance'),
  };
  return { ...base, people, intakeId: await drillIntake(api) };
}

/** The person's server-side scope, as the routes load it. */
export async function callerOf(world: DrillWorld, person: FakePerson) {
  const access = await loadCallerAccess(world.api.writer, person.personId);
  return { personId: person.personId, tenantIds: access.tenantIds };
}

/** A write of `person` on `tenantId` with a fresh Idempotency-Key. */
export async function writeOf(world: DrillWorld, person: FakePerson, tenantId: string) {
  return { caller: await callerOf(world, person), tenantId, idempotency: idem() };
}

/** Runs `work` as the person in their own server-side scope on app_api. */
export async function asPerson<T>(
  world: DrillWorld,
  person: FakePerson,
  work: (tx: ContextTransaction) => Promise<T>,
): Promise<T> {
  const caller = await callerOf(world, person);
  return withTransactionContext(
    world.api.writer,
    { tenantIds: caller.tenantIds, personId: person.personId, scopeAll: false },
    work,
  );
}

/** The tenant's lifecycle status, read as the tenancy owner (core.tenants is RLS-forced). */
export async function statusOf(world: DrillWorld, tenantId: string): Promise<string> {
  const result = await asOwnerRole(world.db, 'fn_core_tenancy', (client) =>
    client.query<{ status: string }>(`SELECT status FROM core.tenants WHERE id = $1`, [tenantId]),
  );
  return result.rows[0]!.status;
}

/** Requests a lifecycle step as `by`; returns the change. */
export async function setStatus(
  world: DrillWorld,
  by: FakePerson,
  tenantId: string,
  status: string,
): Promise<string> {
  const rows = await asPerson(world, by, (tx) =>
    tx.execute<{ id: string }>(
      sql`SELECT core.set_tenant_status(${tenantId}::uuid, ${status}, 'setup_step',
                                        'Example reason text')::text AS id`,
    ),
  );
  return rows.rows[0]!.id;
}

/** Approves a lifecycle change as `by` (the second person). */
export async function approveChange(
  world: DrillWorld,
  by: FakePerson,
  changeId: string,
): Promise<void> {
  await asPerson(world, by, (tx) =>
    tx.execute(sql`SELECT core.approve_tenant_status_change(${changeId}::uuid)`),
  );
}

/** One lifecycle step, with director B as the second person where FMS-08 needs one. */
export async function moveTo(
  world: DrillWorld,
  tenantId: string,
  from: TenantStatus,
  to: TenantStatus,
): Promise<void> {
  const changeId = await setStatus(world, world.people.directorA, tenantId, to);
  if (transitionRule(from, to)?.approval === 'two_person') {
    await approveChange(world, world.people.directorB, changeId);
  }
}

/** A registered student enrolled through `tenantId`, with their person link. */
export async function enrolStudent(
  world: DrillWorld,
  tenantId: string,
  label: string,
): Promise<FakePerson> {
  const student = await registerFakePerson(world.api, world.keyStore, fakeEmail(label));
  await makeTestStudent(world.db, {
    personId: student.personId,
    tenantId,
    intakeId: world.intakeId,
    programVersionId: FIXTURE_PROGRAM_VERSION,
  });
  await withTransactionContext(
    world.worker.writer,
    { tenantIds: [tenantId], personId: null, scopeAll: false },
    (tx) => tx.execute(sql`SELECT core.link_student(${student.personId}::uuid)`),
  );
  return student;
}

/** The live franchise of a drill: a centre, its staff and two students. */
export interface DrillFranchise {
  readonly franchise: string;
  readonly centre: string;
  readonly staff: readonly FakePerson[];
  readonly officer: FakePerson;
  readonly students: readonly FakePerson[];
}

/** An active franchise with a centre, an admin, a centre manager, a finance officer and two students. */
export async function liveFranchise(world: DrillWorld): Promise<DrillFranchise> {
  const franchise = await createNetworkTenant(world.db, 'franchise', HQ_TENANT_ID, 'Example Drill');
  const centre = await createNetworkTenant(world.db, 'centre', franchise, 'Example Drill Centre');
  await lifecycleReadyFor(world.db, franchise);
  await moveTo(world, franchise, 'approved', 'contracted');
  await moveTo(world, franchise, 'contracted', 'onboarding');
  await moveTo(world, franchise, 'onboarding', 'active');
  const officer = await member(world, franchise, 'finance_officer', 'drill-officer');
  const staff = [
    await member(world, franchise, 'franchise_admin', 'drill-admin'),
    await member(world, centre, 'centre_manager', 'drill-centre-manager'),
    officer,
  ];
  const students = [
    await enrolStudent(world, franchise, 'drill-student-a'),
    await enrolStudent(world, centre, 'drill-student-b'),
  ];
  return { franchise, centre, staff, officer, students };
}
