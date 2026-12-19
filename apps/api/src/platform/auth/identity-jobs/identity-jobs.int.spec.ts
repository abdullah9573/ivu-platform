import { sql } from 'drizzle-orm';
import { loadCallerAccess } from '../../authz/caller-access.js';
import type { DatabaseClients } from '../../db/clients.js';
import {
  withTransactionContext,
  type TransactionContext,
} from '../../db/context/transaction-context.js';
import { HQ_TENANT_ID } from '../../db/hq-tenant.js';
import {
  bootstrapGrant,
  createNetworkTenant,
  failureOf,
  fakeEmail,
  FAKE_ISSUER,
  joinTenant,
  registerFakePerson,
  seedOperator,
  seedTestCountry,
  staffContext,
  type FakePerson,
  type SeededOperator,
} from '../../db/testing/identity-fixtures.js';
import { createTestClients } from '../../db/testing/test-database.js';
import { LocalKeyStore } from '../../key-store/testing/local-key-store.js';
import { DatabaseIdentityStore } from '../database-identity-store.js';
import { FakeKeycloak } from '../testing/fake-keycloak.js';
import { IdentityJobStore } from './identity-job-store.js';
import { MfaEnrolmentJob } from './mfa-enrolment-job.js';
import { OffboardingJob } from './offboarding-job.js';

// The identity jobs against the real database (Milestone 0 task 12; threat
// model IDN-4, TOP-5; reviews S2, D3): jobs carry IDs only and the worker
// re-reads everything. After a first MFA-role grant the grantee's old
// sessions, old tokens and self-enrolled factors are gone and only the
// enrolment link adds a factor; offboarding runs as the administrator who
// asked, whose permission is checked when the job runs. Keycloak is the fake
// realm model; the HTTP adapter is tested in keycloak-identity-admin.spec.ts.

const DB = 'scratch_identity_jobs';

type Member = FakePerson & { subject: string; membershipId: string };

describe('identity jobs (IDN-4, TOP-5, S2)', () => {
  const keyStore = new LocalKeyStore({ nodeEnv: 'test' });
  let api: DatabaseClients;
  let hq: DatabaseClients;
  let worker: DatabaseClients;
  let franchiseA: string;
  let franchiseB: string;
  let seeded: SeededOperator;
  let admins: Member[];

  /**
   * The HQ staff administrator's real context: tenants from their grants
   * (loadCallerAccess), on the app_api pool. Never all-tenant scope: the
   * role does not allow it (review R3-5).
   */
  async function operatorContext(): Promise<TransactionContext> {
    const access = await loadCallerAccess(api.writer, seeded.operator.personId);
    return staffContext(seeded.operator.personId, access.tenantIds);
  }

  async function member(tenantId: string): Promise<Member> {
    const person = await registerFakePerson(api, keyStore, fakeEmail('member'));
    const membershipId = await joinTenant(
      api,
      await operatorContext(),
      api,
      keyStore,
      person,
      tenantId,
    );
    return { ...person, membershipId };
  }

  async function franchiseAdmin(tenantId: string): Promise<{ admin: Member; grantId: string }> {
    const admin = await member(tenantId);
    const grantId = await bootstrapGrant(DB, {
      tenantId,
      membershipId: admin.membershipId,
      roleCode: 'franchise_admin',
      requestedBy: seeded.runbookA.personId,
      approvedBy: seeded.runbookB.personId,
    });
    return { admin, grantId };
  }

  /** Requests and approves a role through the real functions; returns the grant id. */
  async function grant(tenantId: string, grantee: Member, roleCode: string): Promise<string> {
    const requested = await withTransactionContext(
      api.writer,
      staffContext(admins[0]!.personId, [tenantId]),
      async (tx) => {
        const result = await tx.execute<{ id: string }>(
          sql`SELECT core.request_role_grant(${tenantId}::uuid, ${grantee.membershipId}::uuid,
                                             ${roleCode}, NULL, NULL, 'standard', NULL, NULL,
                                             NULL, NULL)::text AS id`,
        );
        return result.rows[0]!.id;
      },
    );
    await withTransactionContext(api.writer, staffContext(admins[1]!.personId, [tenantId]), (tx) =>
      tx.execute(sql`SELECT * FROM core.approve_role_grant(${tenantId}::uuid, ${requested}::uuid)`),
    );
    return requested;
  }

  function jobs(keycloak: FakeKeycloak) {
    const store = new IdentityJobStore(worker.writer);
    return {
      mfa: new MfaEnrolmentJob(store, keycloak, FAKE_ISSUER),
      offboarding: new OffboardingJob(store, keycloak, FAKE_ISSUER),
    };
  }

  beforeAll(async () => {
    await seedTestCountry(DB);
    api = createTestClients('app_api', DB);
    hq = createTestClients('app_api_hq', DB);
    worker = createTestClients('app_worker', DB);
    franchiseA = await createNetworkTenant(DB, 'franchise', HQ_TENANT_ID, 'Example Franchise A');
    franchiseB = await createNetworkTenant(DB, 'franchise', HQ_TENANT_ID, 'Example Franchise B');
    seeded = await seedOperator(DB, api, keyStore);
    admins = [(await franchiseAdmin(franchiseA)).admin, (await franchiseAdmin(franchiseA)).admin];
  });

  afterAll(async () => {
    await Promise.all([api.close(), hq.close(), worker.close()]);
  });

  it('after a first MFA-role grant, old sessions, old tokens and self-enrolled factors are gone', async () => {
    const person = await member(franchiseA);
    const keycloak = new FakeKeycloak().addUser(person.subject);
    // As an applicant the person signed in with a password and added a
    // one-time code themselves (allowed without an MFA role, 2026-12-18).
    const oldSession = keycloak.startPasswordSignIn(person.subject).complete();
    keycloak.selfEnrol(person.subject, oldSession);
    const store = new DatabaseIdentityStore(api.writer);
    const session = {
      issuer: FAKE_ISSUER,
      subject: person.subject,
      sessionId: 'fake-old',
      issuedAt: new Date(Date.now() - 1_000),
    };
    expect(await store.isSessionRevoked(session)).toBe(false);

    const grantId = await grant(franchiseA, person, 'counsellor');
    const result = await jobs(keycloak).mfa.run({ tenantId: franchiseA, grantId });

    expect(result).toEqual({ outcome: 'enrolment_sent', level: 'mfa', accounts: 1 });
    expect(keycloak.calls.map((call) => call.split(' ')[0])).toEqual([
      'addLoginPolicyRole',
      'endAllSessions',
      'listSecondFactors',
      'deleteCredential',
      'endAllSessions',
      'listSecondFactors',
      'sendEnrolmentLink',
    ]);
    expect(keycloak.sessionCount(person.subject)).toBe(0);
    expect(keycloak.credentials(person.subject)).toEqual([]);
    expect(await store.isSessionRevoked(session)).toBe(true);
    expect(
      await store.findPersonAccount({ issuer: FAKE_ISSUER, subject: person.subject }),
    ).toMatchObject({ requiredAuthenticationLevel: 'mfa' });
    expect(keycloak.startPasswordSignIn(person.subject).complete()).toBe('refused');
    expect(keycloak.useEnrolmentLink(person.subject)).toBe(true);
  });

  it('does nothing for a grant revoked before the job ran (the grant is the authority, D3)', async () => {
    const person = await member(franchiseA);
    const keycloak = new FakeKeycloak().addUser(person.subject);
    const grantId = await grant(franchiseA, person, 'counsellor');
    await withTransactionContext(
      api.writer,
      staffContext(admins[1]!.personId, [franchiseA]),
      (tx) =>
        tx.execute(
          sql`SELECT * FROM core.revoke_role_grant(${franchiseA}::uuid, ${grantId}::uuid,
                                                 'no_longer_needed')`,
        ),
    );

    const result = await jobs(keycloak).mfa.run({ tenantId: franchiseA, grantId });

    expect(result).toEqual({ outcome: 'not_needed' });
    expect(keycloak.calls).toEqual([]);
  });

  it('runs for a current grant even after its approver lost their role (D3)', async () => {
    const { admin: approver, grantId: approverGrant } = await franchiseAdmin(franchiseA);
    const person = await member(franchiseA);
    const keycloak = new FakeKeycloak().addUser(person.subject);
    const requested = await withTransactionContext(
      api.writer,
      staffContext(admins[0]!.personId, [franchiseA]),
      async (tx) =>
        (
          await tx.execute<{ id: string }>(
            sql`SELECT core.request_role_grant(${franchiseA}::uuid, ${person.membershipId}::uuid,
                                               'counsellor', NULL, NULL, 'standard', NULL, NULL,
                                               NULL, NULL)::text AS id`,
          )
        ).rows[0]!.id,
    );
    await withTransactionContext(api.writer, staffContext(approver.personId, [franchiseA]), (tx) =>
      tx.execute(
        sql`SELECT * FROM core.approve_role_grant(${franchiseA}::uuid, ${requested}::uuid)`,
      ),
    );
    await withTransactionContext(api.writer, await operatorContext(), (tx) =>
      tx.execute(
        sql`SELECT * FROM core.revoke_role_grant(${franchiseA}::uuid, ${approverGrant}::uuid,
                                                 'left_the_role')`,
      ),
    );

    const result = await jobs(keycloak).mfa.run({ tenantId: franchiseA, grantId: requested });

    expect(result).toMatchObject({ outcome: 'enrolment_sent' });
  });

  it('offboarding disables the user, locks the account, ends memberships and sessions', async () => {
    const leaver = await member(franchiseA);
    const keycloak = new FakeKeycloak().addUser(leaver.subject);
    keycloak.startPasswordSignIn(leaver.subject).complete();
    const request = {
      actorPersonId: admins[0]!.personId,
      personId: leaver.personId,
      reasonCode: 'contract_ended',
    };

    const result = await jobs(keycloak).offboarding.run(request);

    expect(result).toEqual({ sessionsEnded: 1 });
    expect(keycloak.sessionCount(leaver.subject)).toBe(0);
    expect(keycloak.isEnabled(leaver.subject)).toBe(false);
    const store = new DatabaseIdentityStore(api.writer);
    expect(
      await store.findPersonAccount({ issuer: FAKE_ISSUER, subject: leaver.subject }),
    ).toMatchObject({ status: 'locked' });
    expect((await loadCallerAccess(api.writer, leaver.personId)).memberships).toEqual([]);
    // A second run without the checkpoint finds nothing left to offboard.
    const again = await failureOf(jobs(keycloak).offboarding.run(request));
    expect(again.message).toContain('core.person_out_of_scope');
  });

  it('refuses offboarding when the administrator lost the permission before the job ran (S2)', async () => {
    const { admin, grantId } = await franchiseAdmin(franchiseA);
    const leaver = await member(franchiseA);
    const keycloak = new FakeKeycloak().addUser(leaver.subject);
    await withTransactionContext(api.writer, await operatorContext(), (tx) =>
      tx.execute(
        sql`SELECT * FROM core.revoke_role_grant(${franchiseA}::uuid, ${grantId}::uuid,
                                                 'left_the_role')`,
      ),
    );

    const failure = await failureOf(
      jobs(keycloak).offboarding.run({
        actorPersonId: admin.personId,
        personId: leaver.personId,
        reasonCode: 'contract_ended',
      }),
    );

    expect(failure.message).toContain('core.person_out_of_scope');
    expect(keycloak.calls).toEqual([]);
  });

  it('lets HQ offboard through its inherited permission, without an all-tenant context (S2)', async () => {
    const leaver = await member(franchiseB);
    const keycloak = new FakeKeycloak().addUser(leaver.subject);

    await jobs(keycloak).offboarding.run({
      actorPersonId: seeded.operator.personId,
      personId: leaver.personId,
      reasonCode: 'contract_ended',
    });

    expect(keycloak.isEnabled(leaver.subject)).toBe(false);
  });

  it('refuses to offboard a person who also works for another tenant', async () => {
    const shared = await member(franchiseA);
    await joinTenant(api, await operatorContext(), api, keyStore, shared, franchiseB);
    const keycloak = new FakeKeycloak().addUser(shared.subject);

    const failure = await failureOf(
      jobs(keycloak).offboarding.run({
        actorPersonId: admins[0]!.personId,
        personId: shared.personId,
        reasonCode: 'contract_ended',
      }),
    );

    expect(failure.message).toContain('core.offboard_other_tenants');
    expect(keycloak.calls).toEqual([]);
    expect((await loadCallerAccess(api.writer, shared.personId)).tenantIds).toEqual(
      [franchiseA, franchiseB].sort(),
    );
  });
});
