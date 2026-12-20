import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { loadCallerAccess } from '../../authz/caller-access.js';
import type { DatabaseClients } from '../../db/clients.js';
import {
  withTransactionContext,
  type TransactionContext,
} from '../../db/context/transaction-context.js';
import { HQ_TENANT_ID } from '../../db/hq-tenant.js';
import {
  asOwnerRole,
  createFakeStaffPerson,
  createNetworkTenant,
  failureOf,
  fakeEmail,
  FAKE_ISSUER,
  joinTenant,
  registerFakePerson,
  seedOperator,
  seedTestCountry,
  selfContext,
  staffContext,
  type SeededOperator,
} from '../../db/testing/identity-fixtures.js';
import { connect, createTestClients } from '../../db/testing/test-database.js';
import { LocalKeyStore } from '../../key-store/testing/local-key-store.js';
import { DatabaseIdentityStore } from '../database-identity-store.js';
import { FakeKeycloak } from '../testing/fake-keycloak.js';
import { IdentityJobStore } from './identity-job-store.js';
import { SignOutJob, StaffProvisioningJob } from './staff-provisioning-job.js';

// Keycloak provisioning of administrator-created staff and the sign-out job
// against the real database (Milestone 1 task 3; decision log 2026-12-19,
// task 12 review Q3, S3; threat model IDN-3, IDN-4, OBX-6). The account is
// recorded for exactly the person the membership names and only for a live
// `new_person` membership; an email Keycloak already holds is refused and
// audited, never linked; the administrator-typed email stays unverified and
// cannot accept an invitation; a sign-out ends the Keycloak sessions only
// while the cut-off is recent. Keycloak is the fake realm model.

const DB = 'scratch_staff_provisioning';

describe('staff provisioning and sign-out jobs (task 3, Q3, IDN-4)', () => {
  const keyStore = new LocalKeyStore({ nodeEnv: 'test' });
  let api: DatabaseClients;
  let worker: DatabaseClients;
  let franchise: string;
  let seeded: SeededOperator;
  let store: IdentityJobStore;

  async function operatorContext(): Promise<TransactionContext> {
    const access = await loadCallerAccess(api.writer, seeded.operator.personId);
    return staffContext(seeded.operator.personId, access.tenantIds);
  }

  async function newStaff(email = fakeEmail('new-staff')) {
    return createFakeStaffPerson(api, await operatorContext(), keyStore, franchise, { email });
  }

  function provisioning(keycloak: FakeKeycloak) {
    return new StaffProvisioningJob(store, keycloak, keyStore, FAKE_ISSUER);
  }

  async function auditActions(personId: string): Promise<{ action: string; outcome: string }[]> {
    const sealer = await connect('app_audit_sealer', DB);
    try {
      const result = await sealer.query<{ action: string; outcome: string; reason_code: string }>(
        `SELECT action, outcome FROM audit.events
          WHERE subject_person_id = $1 AND action LIKE 'core.account.provision%'
          ORDER BY occurred_at, id`,
        [personId],
      );
      return result.rows;
    } finally {
      await sealer.end();
    }
  }

  beforeAll(async () => {
    await seedTestCountry(DB);
    api = createTestClients('app_api', DB);
    worker = createTestClients('app_worker', DB);
    franchise = await createNetworkTenant(DB, 'franchise', HQ_TENANT_ID, 'Example Franchise A');
    seeded = await seedOperator(DB, api, keyStore);
    store = new IdentityJobStore(worker.writer);
  });

  afterAll(async () => {
    await Promise.all([api.close(), worker.close()]);
  });

  it('creates the Keycloak user for that exact person id and records it as their account', async () => {
    const staff = await newStaff();
    const keycloak = new FakeKeycloak();

    const result = await provisioning(keycloak).run({
      tenantId: franchise,
      membershipId: staff.membershipId,
    });

    expect(result).toMatchObject({ outcome: 'provisioned', setupLinkSent: true });
    const [subject] = keycloak.subjects();
    expect(keycloak.profile(subject!)).toEqual({
      email: staff.email.toLowerCase(),
      personId: staff.personId,
      emailVerified: false,
    });
    // The sign-in guard now finds this exact person for that Keycloak user.
    const account = await new DatabaseIdentityStore(api.writer).findPersonAccount({
      issuer: FAKE_ISSUER,
      subject: subject!,
    });
    expect(account).toMatchObject({ personId: staff.personId, status: 'active' });
    expect(await auditActions(staff.personId)).toEqual([
      { action: 'core.account.provisioned', outcome: 'success' },
    ]);
  });

  it('never links an admin-created person to an existing account by email (Q3)', async () => {
    // An applicant registered with the same address before.
    const applicant = await registerFakePerson(api, keyStore, fakeEmail('shared'));
    const keycloak = new FakeKeycloak().addUser(applicant.subject, { email: applicant.email });
    const staff = await newStaff(applicant.email);

    const result = await provisioning(keycloak).run({
      tenantId: franchise,
      membershipId: staff.membershipId,
    });

    expect(result).toEqual({ outcome: 'refused', reason: 'email_in_use' });
    expect(keycloak.subjects()).toEqual([applicant.subject]);
    const identities = new DatabaseIdentityStore(api.writer);
    expect(
      await identities.findPersonAccount({ issuer: FAKE_ISSUER, subject: applicant.subject }),
    ).toMatchObject({ personId: applicant.personId });
    expect(await auditActions(staff.personId)).toEqual([
      { action: 'core.account.provisioning_refused', outcome: 'failure' },
    ]);
    // The worker cannot attach the applicant's identity to the new person either.
    const attach = await failureOf(
      store.recordProvisionedAccount(franchise, staff.membershipId, FAKE_ISSUER, applicant.subject),
    );
    expect(attach.code).toBe('23505');
  });

  it('keeps the administrator-typed email unverified: it cannot accept an invitation (S3)', async () => {
    const staff = await newStaff();
    const keycloak = new FakeKeycloak();
    await provisioning(keycloak).run({ tenantId: franchise, membershipId: staff.membershipId });
    const otherFranchise = await createNetworkTenant(
      DB,
      'franchise',
      HQ_TENANT_ID,
      'Example Franchise B',
    );

    const accepted = await joinTenant(
      api,
      await operatorContext(),
      api,
      keyStore,
      staff,
      otherFranchise,
    );

    expect(accepted).toBeNull();
  });

  it('records one identity per person: a second one is refused', async () => {
    const staff = await newStaff();
    await provisioning(new FakeKeycloak()).run({
      tenantId: franchise,
      membershipId: staff.membershipId,
    });

    const second = await failureOf(
      store.recordProvisionedAccount(franchise, staff.membershipId, FAKE_ISSUER, randomUUID()),
    );

    expect(second.code).toBe('42501');
    expect(second.message).toContain('core.account_exists');
  });

  it('leaves invitation memberships and ended memberships alone', async () => {
    const invited = await registerFakePerson(api, keyStore);
    const invitedMembership = await joinTenant(
      api,
      await operatorContext(),
      api,
      keyStore,
      invited,
      franchise,
    );
    const ended = await newStaff();
    await withTransactionContext(api.writer, await operatorContext(), (tx) =>
      tx.execute(
        sql`SELECT core.end_membership(${franchise}::uuid, ${ended.membershipId}::uuid,
                                       'contract_ended')`,
      ),
    );
    const keycloak = new FakeKeycloak();

    for (const membershipId of [invitedMembership, ended.membershipId]) {
      expect(await provisioning(keycloak).run({ tenantId: franchise, membershipId })).toEqual({
        outcome: 'not_applicable',
      });
    }
    expect(keycloak.calls).toEqual([]);
    const refused = await failureOf(
      store.recordProvisionedAccount(franchise, ended.membershipId, FAKE_ISSUER, randomUUID()),
    );
    expect(refused.message).toContain('core.provisioning_not_eligible');
  });

  it('gives the encrypted name and email only while the membership is eligible', async () => {
    const staff = await newStaff();

    const before = await store.staffProvisioningTarget(franchise, staff.membershipId, FAKE_ISSUER);
    await provisioning(new FakeKeycloak()).run({
      tenantId: franchise,
      membershipId: staff.membershipId,
    });
    const after = await store.staffProvisioningTarget(franchise, staff.membershipId, FAKE_ISSUER);

    expect(before?.sealed?.email).toBeInstanceOf(Buffer);
    expect(after?.sealed).toBeUndefined();
    expect(after?.accountSubject).toBeDefined();
  });

  it('lets only the worker run the provisioning and sign-out functions', async () => {
    const staff = await newStaff();
    for (const call of [
      sql`SELECT * FROM core.staff_provisioning_target(${franchise}::uuid,
            ${staff.membershipId}::uuid, ${FAKE_ISSUER})`,
      sql`SELECT core.record_provisioned_account(${franchise}::uuid, ${staff.membershipId}::uuid,
            ${FAKE_ISSUER}, ${randomUUID()})`,
      sql`SELECT * FROM core.account_session_target(${randomUUID()}::uuid)`,
    ]) {
      const refused = await failureOf(
        withTransactionContext(api.writer, await operatorContext(), (tx) => tx.execute(call)),
      );
      expect(refused.code).toBe('42501');
    }
  });

  it('ends the Keycloak sessions started before the cut-off, however late, and keeps newer ones (IDN-4, review B1)', async () => {
    const person = await registerFakePerson(api, keyStore);
    const keycloak = new FakeKeycloak().addUser(person.subject);
    // A session that started half an hour ago.
    keycloak.now = Date.now() - 30 * 60_000;
    const old = keycloak.startPasswordSignIn(person.subject).complete();
    const accountId = (
      await new DatabaseIdentityStore(api.writer).findPersonAccount({
        issuer: FAKE_ISSUER,
        subject: person.subject,
      })
    )?.accountId;
    const job = new SignOutJob(store, keycloak, FAKE_ISSUER);

    // No cut-off yet: a forged or replayed event ends nothing, and says so.
    expect(await job.run({ accountId: accountId! })).toEqual({
      outcome: 'skipped',
      reason: 'no_cutoff',
    });
    await withTransactionContext(api.writer, selfContext(person.personId), (tx) =>
      tx.execute(sql`SELECT core.revoke_account_tokens(${person.personId}::uuid)`),
    );
    // The person signs in again a minute after the sign-out; the job runs later.
    keycloak.now = Date.now() + 60_000;
    const newer = keycloak.startPasswordSignIn(person.subject).complete();

    expect(await job.run({ accountId: accountId! })).toEqual({
      outcome: 'ended',
      sessionsEnded: 1,
      sessionsKept: 1,
    });
    expect(keycloak.sessionIds(person.subject)).toEqual([newer]);
    expect(keycloak.sessionIds(person.subject)).not.toContain(old);
  });

  it('never moves a token cut-off backwards or clears it (review R2-N1)', async () => {
    const person = await registerFakePerson(api, keyStore);
    const accountId = (
      await new DatabaseIdentityStore(api.writer).findPersonAccount({
        issuer: FAKE_ISSUER,
        subject: person.subject,
      })
    )?.accountId;
    // A fixed cut-off an hour ahead, so no timing can make the next write later.
    const ahead = await asOwnerRole(DB, 'fn_core_identity', async (client) => {
      const result = await client.query<{ at: Date }>(
        `UPDATE core.accounts SET tokens_revoked_before = now() + interval '1 hour'
          WHERE id = $1 RETURNING tokens_revoked_before AS at`,
        [accountId],
      );
      return result.rows[0]!.at;
    });

    await withTransactionContext(api.writer, selfContext(person.personId), (tx) =>
      tx.execute(sql`SELECT core.revoke_account_tokens(${person.personId}::uuid)`),
    );
    await asOwnerRole(DB, 'fn_core_identity', (client) =>
      client.query(`UPDATE core.accounts SET tokens_revoked_before = NULL WHERE id = $1`, [
        accountId,
      ]),
    );

    const after = (await store.accountSessionTarget(accountId!))?.tokensRevokedBefore;
    expect(after?.getTime()).toBe(ahead.getTime());
  });
});
