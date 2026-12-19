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
import { connect, createTestClients } from '../../db/testing/test-database.js';
import { LocalKeyStore } from '../../key-store/testing/local-key-store.js';
import { DatabaseIdentityStore } from '../database-identity-store.js';
import { FakeKeycloak } from '../testing/fake-keycloak.js';
import { purgeExpiredSessionRevocations } from '../session-retention.js';
import { IdentityJobBusyError, IdentityJobLock, IdentityJobStore } from './identity-job-store.js';
import { MfaEnrolmentJob } from './mfa-enrolment-job.js';
import { OffboardingJob } from './offboarding-job.js';

// The identity jobs against the real database (Milestone 0 task 12; threat
// model IDN-4, TOP-5; reviews S2, D3): jobs carry IDs only and the worker
// re-reads everything. After a first MFA-role grant the grantee's old
// sessions, old tokens and self-enrolled factors are gone and only the
// enrolment link adds a factor; offboarding runs from a request row written
// in the asking administrator's own transaction, as that administrator,
// whose permission is checked again when the job runs (task 14, R2-S3). Keycloak is the fake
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

  it('does not enrol again when a second MFA role adds nothing to the level (R2-S3)', async () => {
    const person = await member(franchiseA);
    const keycloak = new FakeKeycloak().addUser(person.subject);
    await jobs(keycloak).mfa.run({
      tenantId: franchiseA,
      grantId: await grant(franchiseA, person, 'counsellor'),
    });
    keycloak.calls.length = 0;

    const second = await grant(franchiseA, person, 'finance_officer');
    const result = await jobs(keycloak).mfa.run({ tenantId: franchiseA, grantId: second });

    expect(result).toEqual({ outcome: 'not_needed' });
    expect(keycloak.calls).toEqual([]);
  });

  /** core.request_offboarding() in the asking person's own API transaction. */
  async function requestOffboarding(
    context: TransactionContext,
    personId: string,
  ): Promise<string> {
    return withTransactionContext(api.writer, context, async (tx) => {
      const result = await tx.execute<{ id: string }>(
        sql`SELECT core.request_offboarding(${personId}::uuid, 'contract_ended')::text AS id`,
      );
      return result.rows[0]!.id;
    });
  }

  it('offboarding from a request disables the user, locks the account, ends memberships and sessions', async () => {
    const leaver = await member(franchiseA);
    const keycloak = new FakeKeycloak().addUser(leaver.subject);
    keycloak.startPasswordSignIn(leaver.subject).complete();
    const requestId = await requestOffboarding(
      staffContext(admins[0]!.personId, [franchiseA]),
      leaver.personId,
    );

    const result = await jobs(keycloak).offboarding.run({ requestId });

    expect(result).toEqual({ sessionsEnded: 1 });
    expect(keycloak.sessionCount(leaver.subject)).toBe(0);
    expect(keycloak.isEnabled(leaver.subject)).toBe(false);
    const store = new DatabaseIdentityStore(api.writer);
    expect(
      await store.findPersonAccount({ issuer: FAKE_ISSUER, subject: leaver.subject }),
    ).toMatchObject({ status: 'locked' });
    expect((await loadCallerAccess(api.writer, leaver.personId)).memberships).toEqual([]);
    expect(await new IdentityJobStore(worker.writer).offboardingRequest(requestId)).toMatchObject({
      actorPersonId: admins[0]!.personId,
      status: 'consumed',
    });
    // A retry (the Keycloak step failed) repeats only the Keycloak step.
    keycloak.calls.length = 0;
    expect(await jobs(keycloak).offboarding.run({ requestId })).toEqual({ sessionsEnded: 1 });
    expect(keycloak.calls.map((call) => call.split(' ')[0])).toEqual([
      'disableUser',
      'endAllSessions',
    ]);
  });

  it('refuses offboarding when the administrator lost the permission before the job ran (S2)', async () => {
    const { admin, grantId } = await franchiseAdmin(franchiseA);
    const leaver = await member(franchiseA);
    const keycloak = new FakeKeycloak().addUser(leaver.subject);
    const requestId = await requestOffboarding(
      staffContext(admin.personId, [franchiseA]),
      leaver.personId,
    );
    await withTransactionContext(api.writer, await operatorContext(), (tx) =>
      tx.execute(
        sql`SELECT * FROM core.revoke_role_grant(${franchiseA}::uuid, ${grantId}::uuid,
                                                 'left_the_role')`,
      ),
    );

    const failure = await failureOf(jobs(keycloak).offboarding.run({ requestId }));

    expect(failure.message).toContain('core.person_out_of_scope');
    expect(keycloak.calls).toEqual([]);
    // Rolled back with the refusal: the request was not consumed.
    expect(await new IdentityJobStore(worker.writer).offboardingRequest(requestId)).toMatchObject({
      status: 'pending',
    });
  });

  it('refuses a request by someone without the permission when it is asked for (R2-S3)', async () => {
    const leaver = await member(franchiseA);
    const outsider = await member(franchiseA);

    const failure = await failureOf(
      requestOffboarding(staffContext(outsider.personId, [franchiseA]), leaver.personId),
    );

    expect(failure.message).toContain('core.person_out_of_scope');
  });

  it('refuses a franchise admin offboarding staff of another franchise, writing nothing (TEN-01, review D3)', async () => {
    const elsewhere = await member(franchiseB);

    const failure = await failureOf(
      requestOffboarding(staffContext(admins[0]!.personId, [franchiseA]), elsewhere.personId),
    );

    expect(failure.message).toContain('core.person_out_of_scope');
    const requests = await asOwnerRole(DB, 'fn_core_identity', (client) =>
      client.query('SELECT 1 FROM core.offboarding_requests WHERE person_id = $1', [
        elsewhere.personId,
      ]),
    );
    expect(requests.rowCount).toBe(0);
    const relay = await connect('app_outbox_relay', DB);
    try {
      const events = await relay.query(
        `SELECT 1 FROM core.outbox
          WHERE event_type = 'core.offboarding.requested' AND payload->>'person_id' = $1`,
        [elsewhere.personId],
      );
      expect(events.rowCount).toBe(0);
    } finally {
      await relay.end();
    }
    expect((await loadCallerAccess(api.writer, elsewhere.personId)).memberships).toHaveLength(1);
  });

  it('lets HQ offboard through its inherited permission, without an all-tenant context (S2)', async () => {
    const leaver = await member(franchiseB);
    const keycloak = new FakeKeycloak().addUser(leaver.subject);
    const requestId = await requestOffboarding(await operatorContext(), leaver.personId);

    await jobs(keycloak).offboarding.run({ requestId });

    expect(keycloak.isEnabled(leaver.subject)).toBe(false);
  });

  it('refuses to offboard a person who also works for another tenant', async () => {
    const shared = await member(franchiseA);
    await joinTenant(api, await operatorContext(), api, keyStore, shared, franchiseB);

    const failure = await failureOf(
      requestOffboarding(staffContext(admins[0]!.personId, [franchiseA]), shared.personId),
    );

    expect(failure.message).toContain('core.offboard_other_tenants');
    expect((await loadCallerAccess(api.writer, shared.personId)).tenantIds).toEqual(
      [franchiseA, franchiseB].sort(),
    );
  });

  /** The `core.offboarding.requested` outbox events of a request, read as the relay. */
  async function requestEvents(requestId: string): Promise<number> {
    const relay = await connect('app_outbox_relay', DB);
    try {
      const events = await relay.query(
        `SELECT 1 FROM core.outbox
          WHERE event_type = 'core.offboarding.requested' AND aggregate_id = $1`,
        [requestId],
      );
      return events.rowCount ?? 0;
    } finally {
      await relay.end();
    }
  }

  it('publishes a stuck pending request again only after the retry window (review R2-S2)', async () => {
    const leaver = await member(franchiseA);
    const context = staffContext(admins[0]!.personId, [franchiseA]);
    const requestId = await requestOffboarding(context, leaver.personId);

    // Asked again inside the window: the same request, no second event.
    expect(await requestOffboarding(context, leaver.personId)).toBe(requestId);
    expect(await requestEvents(requestId)).toBe(1);

    // The job used up its retries before its database step (pending).
    await asOwnerRole(DB, 'fn_core_identity', (client) =>
      client.query(
        `UPDATE core.offboarding_requests SET published_at = now() - interval '11 minutes'
          WHERE id = $1`,
        [requestId],
      ),
    );
    expect(await requestOffboarding(context, leaver.personId)).toBe(requestId);
    expect(await requestEvents(requestId)).toBe(2);
    expect(await requestOffboarding(context, leaver.personId)).toBe(requestId);
    expect(await requestEvents(requestId)).toBe(2);
  });

  it('finishes a consumed offboarding by hand, on locked accounts only, with an audit event (R2-S1, R2-S3)', async () => {
    const leaver = await member(franchiseA);
    const requestId = await requestOffboarding(
      staffContext(admins[0]!.personId, [franchiseA]),
      leaver.personId,
    );
    await new IdentityJobStore(worker.writer).runOffboardingRequest(requestId, admins[0]!.personId);
    const keycloak = new FakeKeycloak().addUser(leaver.subject);

    expect(await jobs(keycloak).offboarding.finishKeycloakStep(requestId)).toEqual({
      sessionsEnded: 1,
    });

    expect(keycloak.isEnabled(leaver.subject)).toBe(false);
    const sealer = await connect('app_audit_sealer', DB);
    try {
      const audit = await sealer.query(
        `SELECT outcome, actor_type, reason_code FROM audit.events
          WHERE action = 'core.offboarding.finished' AND target_id = $1 AND tenant_id = $2`,
        [requestId, HQ_TENANT_ID],
      );
      expect(audit.rows).toEqual([
        { outcome: 'success', actor_type: 'system', reason_code: 'owner_command' },
      ]);
    } finally {
      await sealer.end();
    }
    // An account unlocked since (another way back in) is never touched again.
    await asOwnerRole(DB, 'fn_core_identity', (client) =>
      client.query(`UPDATE core.accounts SET status = 'active' WHERE person_id = $1`, [
        leaver.personId,
      ]),
    );
    expect(await new IdentityJobStore(worker.writer).offboardedIdentities(requestId)).toEqual([]);
  });

  it('refuses to finish an offboarding after the person was rehired (R2-S1)', async () => {
    const leaver = await member(franchiseA);
    const requestId = await requestOffboarding(
      staffContext(admins[0]!.personId, [franchiseA]),
      leaver.personId,
    );
    await new IdentityJobStore(worker.writer).runOffboardingRequest(requestId, admins[0]!.personId);
    await joinTenant(api, await operatorContext(), api, keyStore, leaver, franchiseB);
    const keycloak = new FakeKeycloak().addUser(leaver.subject);

    const failure = await failureOf(jobs(keycloak).offboarding.finishKeycloakStep(requestId));

    expect(failure.message).toContain('core.offboarding_rehired');
    expect(keycloak.calls).toEqual([]);
  });

  it('the worker cannot offboard by naming an administrator without a request (R2-S3)', async () => {
    const leaver = await member(franchiseA);

    const failure = await failureOf(
      withTransactionContext(
        worker.writer,
        { tenantIds: [], personId: admins[0]!.personId, scopeAll: false },
        (tx) =>
          tx.execute(
            sql`SELECT * FROM core.offboard_person(${leaver.personId}::uuid, 'contract_ended')`,
          ),
      ),
    );

    expect(failure.message).toContain('core.offboarding_without_request');
    expect((await loadCallerAccess(api.writer, leaver.personId)).memberships).toHaveLength(1);
  });

  it('a request runs only as the administrator who asked (R2-S3)', async () => {
    const leaver = await member(franchiseA);
    const requestId = await requestOffboarding(
      staffContext(admins[0]!.personId, [franchiseA]),
      leaver.personId,
    );

    const failure = await failureOf(
      new IdentityJobStore(worker.writer).runOffboardingRequest(requestId, admins[1]!.personId),
    );

    expect(failure.message).toContain('core.request_actor_mismatch');
  });

  it('runs one identity job per person at a time (R2-N3)', async () => {
    const person = await member(franchiseA);
    const lock = new IdentityJobLock(worker.writerPool);
    let release: () => void = () => undefined;
    const holding = lock.run(
      person.personId,
      () => new Promise<void>((resolve) => (release = resolve)),
    );
    await new Promise((resolve) => setTimeout(resolve, 50));

    const second = await lock
      .run(person.personId, () => Promise.resolve('ran'))
      .catch((error: unknown) => error);
    const other = await lock.run((await member(franchiseA)).personId, () => Promise.resolve('ran'));
    release();
    await holding;

    expect(second).toBeInstanceOf(IdentityJobBusyError);
    expect(other).toBe('ran');
    expect(await lock.run(person.personId, () => Promise.resolve('ran'))).toBe('ran');
  });

  it('purges only the denylist rows whose session can no longer be alive (IDN-4)', async () => {
    const migrator = await connect('app_migrator', DB);
    try {
      await migrator.query(
        `INSERT INTO core.session_revocations (idp_issuer, session_id, revoked_at, expires_at)
         VALUES ($1, 'example-expired', now() - interval '12 hours', now() - interval '1 hour'),
                ($1, 'example-live', now(), now() + interval '11 hours')`,
        [FAKE_ISSUER],
      );

      const purged = await purgeExpiredSessionRevocations(worker.writerPool);

      expect(purged).toBeGreaterThanOrEqual(1);
      const left = await migrator.query<{ session_id: string }>(
        `SELECT session_id FROM core.session_revocations
          WHERE session_id IN ('example-expired', 'example-live') ORDER BY session_id`,
      );
      expect(left.rows.map((row) => row.session_id)).toEqual(['example-live']);
    } finally {
      await migrator.end();
    }
  });
});
