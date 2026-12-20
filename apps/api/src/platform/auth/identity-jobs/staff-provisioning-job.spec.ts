import { personKeyId } from '../../key-store/key-store.js';
import { LocalKeyStore } from '../../key-store/testing/local-key-store.js';
import { FakeKeycloak } from '../testing/fake-keycloak.js';
import type {
  AccountSessionTarget,
  IdentityJobStore,
  StaffProvisioningTarget,
} from './identity-job-store.js';
import {
  MAX_SESSION_ROUNDS,
  STAFF_PROVISIONING_PRINCIPAL,
  SignOutJob,
  StaffProvisioningJob,
} from './staff-provisioning-job.js';

// Keycloak provisioning of administrator-created staff and the sign-out job
// (Milestone 1 task 3; decision log 2026-12-19, task 12 review Q3; threat
// model IDN-3, IDN-4): the Keycloak user is created for that exact person
// id, found again only by that id, never matched or linked by email; the
// setup link goes out while no password is set. The database side is tested
// in identity-jobs.int.spec.ts; here the store is a stand-in so each
// Keycloak step can be checked in order.

const ISSUER = 'http://localhost:8180/realms/ivu';
const TENANT = '01900000-0000-7000-8000-0000000000b1';
const MEMBERSHIP = '01900000-0000-7000-8000-0000000000c1';
const PERSON = '01900000-0000-7000-8000-0000000000a1';

class StoreStandIn {
  target: StaffProvisioningTarget | undefined;
  readonly accounts: { subject: string; issuer: string }[] = [];
  readonly refusals: string[] = [];
  session: AccountSessionTarget | undefined;

  staffProvisioningTarget(): Promise<StaffProvisioningTarget | undefined> {
    const target = this.target;
    if (target === undefined) return Promise.resolve(undefined);
    const subject = this.accounts[0]?.subject;
    return Promise.resolve({
      ...target,
      accountSubject: subject,
      sealed: subject === undefined ? target.sealed : undefined,
    });
  }

  recordProvisionedAccount(
    _tenant: string,
    _membership: string,
    issuer: string,
    subject: string,
  ): Promise<string> {
    if (!this.accounts.some((account) => account.subject === subject)) {
      this.accounts.push({ subject, issuer });
    }
    return Promise.resolve('01900000-0000-7000-8000-0000000000d1');
  }

  recordStaffProvisioningRefused(_tenant: string, _membership: string, reason: string) {
    this.refusals.push(reason);
    return Promise.resolve();
  }

  accountSessionTarget(): Promise<AccountSessionTarget | undefined> {
    return Promise.resolve(this.session);
  }
}

async function setup(email = 'new.staff@example.com') {
  const keyStore = new LocalKeyStore({ nodeEnv: 'test' });
  const dekId = await keyStore.createDataKey();
  const seal = async (value: string) =>
    Buffer.from((await keyStore.encrypt(personKeyId(dekId), Buffer.from(value))).bytes);
  const store = new StoreStandIn();
  store.target = {
    personId: PERSON,
    eligible: true,
    accountSubject: undefined,
    hasOtherAccount: false,
    sealed: {
      dekId,
      givenName: await seal('Example'),
      familyName: await seal('Staff'),
      email: await seal(email),
    },
  };
  const keycloak = new FakeKeycloak();
  const job = new StaffProvisioningJob(
    store as unknown as IdentityJobStore,
    keycloak,
    keyStore,
    ISSUER,
  );
  return { keyStore, store, keycloak, job };
}

describe('staff provisioning job (Milestone 1 task 3, Q3)', () => {
  it('creates the Keycloak user for that exact person id, records it and sends the setup link', async () => {
    const { store, keycloak, job, keyStore } = await setup();

    const result = await job.run({ tenantId: TENANT, membershipId: MEMBERSHIP });

    expect(result).toMatchObject({ outcome: 'provisioned', setupLinkSent: true });
    const [subject] = keycloak.subjects();
    // Never verified on create: only the person's own setup link verifies it (R3-5).
    expect(keycloak.profile(subject!)).toEqual({
      email: 'new.staff@example.com',
      personId: PERSON,
      emailVerified: false,
    });
    expect(store.accounts).toEqual([{ subject, issuer: ISSUER }]);
    expect(keycloak.calls).toEqual([
      `findStaffUser ${PERSON}`,
      `createStaffUser ${PERSON}`,
      `hasPassword ${subject}`,
      `sendAccountSetupLink ${subject} 3600`,
    ]);
    // The decrypts are metered under the job's own principal.
    expect(keyStore.meter.countFor(STAFF_PROVISIONING_PRINCIPAL)).toBe(3);
    expect(keycloak.useSetupLink(subject!)).toBe(true);
    expect(keycloak.profile(subject!).emailVerified).toBe(true);
  });

  it('never links to a user that already holds the email: refused, audited, nothing recorded', async () => {
    const { store, keycloak, job } = await setup('taken@example.com');
    // An applicant who registered with the same address (another person).
    keycloak.addUser('01900000-0000-7000-8000-00000000f001', {
      email: 'taken@example.com',
      personId: '01900000-0000-7000-8000-00000000f0a1',
    });

    const result = await job.run({ tenantId: TENANT, membershipId: MEMBERSHIP });

    expect(result).toEqual({ outcome: 'refused', reason: 'email_in_use' });
    expect(store.accounts).toEqual([]);
    expect(store.refusals).toEqual(['email_in_use']);
    expect(keycloak.calls.some((call) => call.startsWith('sendAccountSetupLink'))).toBe(false);
  });

  it('refuses a name Keycloak refuses, audited and without a retry (review N1)', async () => {
    const { store, keycloak, job, keyStore } = await setup();
    const dekId = store.target!.sealed!.dekId;
    store.target = {
      ...store.target!,
      sealed: {
        ...store.target!.sealed!,
        givenName: Buffer.from(
          (await keyStore.encrypt(personKeyId(dekId), Buffer.from('Exa<mple'))).bytes,
        ),
      },
    };

    const result = await job.run({ tenantId: TENANT, membershipId: MEMBERSHIP });

    expect(result).toEqual({ outcome: 'refused', reason: 'profile_invalid' });
    expect(store.refusals).toEqual(['profile_invalid']);
    expect(store.accounts).toEqual([]);
    expect(keycloak.subjects()).toEqual([]);
  });

  it('finds the user it created on a retry by the person id only, never creating a second one', async () => {
    const { store, keycloak, job } = await setup();
    // A first run created the user and then failed before recording it.
    await keycloak.createStaffUser({
      personId: PERSON,
      email: 'new.staff@example.com',
      givenName: 'Example',
      familyName: 'Staff',
    });
    keycloak.calls.length = 0;

    await job.run({ tenantId: TENANT, membershipId: MEMBERSHIP });

    expect(keycloak.subjects()).toHaveLength(1);
    expect(store.accounts.map((account) => account.subject)).toEqual(keycloak.subjects());
    expect(keycloak.calls.some((call) => call.startsWith('createStaffUser'))).toBe(false);
  });

  it('sends no further link once the person has set their password (a redelivered event)', async () => {
    const { keycloak, job } = await setup();
    await job.run({ tenantId: TENANT, membershipId: MEMBERSHIP });
    keycloak.useSetupLink(keycloak.subjects()[0]!);
    keycloak.calls.length = 0;

    const again = await job.run({ tenantId: TENANT, membershipId: MEMBERSHIP });

    expect(again).toMatchObject({ outcome: 'provisioned', setupLinkSent: false });
    expect(keycloak.calls.some((call) => call.startsWith('sendAccountSetupLink'))).toBe(false);
  });

  it('leaves memberships alone that are not administrator-created or no longer live', async () => {
    const { store, keycloak, job } = await setup();
    store.target = { ...store.target!, eligible: false, sealed: undefined };

    expect(await job.run({ tenantId: TENANT, membershipId: MEMBERSHIP })).toEqual({
      outcome: 'not_applicable',
    });
    store.target = undefined;
    expect(await job.run({ tenantId: TENANT, membershipId: MEMBERSHIP })).toEqual({
      outcome: 'not_applicable',
    });
    expect(keycloak.calls).toEqual([]);
  });

  it('never provisions a person who already has another identity', async () => {
    const { store, keycloak, job } = await setup();
    store.target = { ...store.target!, hasOtherAccount: true, sealed: undefined };

    expect(await job.run({ tenantId: TENANT, membershipId: MEMBERSHIP })).toEqual({
      outcome: 'not_applicable',
    });
    expect(keycloak.calls).toEqual([]);
  });
});

describe('sign-out job (Milestone 1 task 3, security review B1, IDN-4)', () => {
  const SUBJECT = '01900000-0000-7000-8000-00000000e001';
  const MINUTE = 60_000;

  function signOut(cutOffAt: number | undefined, issuer = ISSUER) {
    const store = new StoreStandIn();
    store.session = {
      personId: PERSON,
      issuer,
      subject: SUBJECT,
      tokensRevokedBefore: cutOffAt === undefined ? undefined : new Date(cutOffAt),
    };
    const keycloak = new FakeKeycloak().addUser(SUBJECT);
    const job = new SignOutJob(store as unknown as IdentityJobStore, keycloak, ISSUER);
    return { keycloak, job, store };
  }

  it('ends the sessions started before the cut-off even when it runs 30 minutes late, and keeps newer ones', async () => {
    const { keycloak, job } = signOut(10 * MINUTE);
    keycloak.now = 5 * MINUTE;
    const old = keycloak.startPasswordSignIn(SUBJECT).complete();
    // The person signs in again after the sign-out.
    keycloak.now = 12 * MINUTE;
    const newer = keycloak.startPasswordSignIn(SUBJECT).complete();
    // The job runs half an hour after the cut-off.
    keycloak.now = 40 * MINUTE;

    expect(await job.run({ accountId: MEMBERSHIP })).toEqual({
      outcome: 'ended',
      sessionsEnded: 1,
      sessionsKept: 1,
    });
    expect(keycloak.sessionIds(SUBJECT)).toEqual([newer]);
    expect(keycloak.sessionIds(SUBJECT)).not.toContain(old);
  });

  it('ends a session that started exactly at the cut-off', async () => {
    const { keycloak, job } = signOut(10 * MINUTE);
    keycloak.now = 10 * MINUTE;
    keycloak.startPasswordSignIn(SUBJECT).complete();

    await job.run({ accountId: MEMBERSHIP });

    expect(keycloak.sessionCount(SUBJECT)).toBe(0);
  });

  it('ends a session started within 5 s after the cut-off (clock skew) but not one after that (R2-N1)', async () => {
    const { keycloak, job } = signOut(10 * MINUTE);
    keycloak.now = 10 * MINUTE + 4_000;
    const skewed = keycloak.startPasswordSignIn(SUBJECT).complete();
    keycloak.now = 10 * MINUTE + 6_000;
    const later = keycloak.startPasswordSignIn(SUBJECT).complete();

    await job.run({ accountId: MEMBERSHIP });

    expect(keycloak.sessionIds(SUBJECT)).toEqual([later]);
    expect(keycloak.sessionIds(SUBJECT)).not.toContain(skewed);
  });

  it('lists again until no old session is left, should a session list be capped (R2-N1)', async () => {
    const { keycloak, job } = signOut(10 * MINUTE);
    keycloak.now = 5 * MINUTE;
    for (let index = 0; index < 3; index += 1) keycloak.startPasswordSignIn(SUBJECT).complete();
    // A Keycloak that answers at most two sessions per list.
    const listSessions = keycloak.listSessions.bind(keycloak);
    keycloak.listSessions = async (subject) => (await listSessions(subject)).slice(0, 2);

    expect(await job.run({ accountId: MEMBERSHIP })).toEqual({
      outcome: 'ended',
      sessionsEnded: 3,
      sessionsKept: 0,
    });
    expect(keycloak.sessionCount(SUBJECT)).toBe(0);
  });

  it('reports incomplete when every list pass still finds old sessions (review R3-2)', async () => {
    const { keycloak, job } = signOut(10 * MINUTE);
    keycloak.now = 5 * MINUTE;
    keycloak.startPasswordSignIn(SUBJECT).complete();
    // A Keycloak whose old sessions keep coming back.
    const endSession = keycloak.endSession.bind(keycloak);
    keycloak.endSession = async (sessionId) => {
      await endSession(sessionId);
      keycloak.now = 5 * MINUTE;
      keycloak.startPasswordSignIn(SUBJECT).complete();
    };

    expect(await job.run({ accountId: MEMBERSHIP })).toEqual({
      outcome: 'incomplete',
      sessionsEnded: MAX_SESSION_ROUNDS,
    });
  });

  it('reports a skip for an account without a cut-off, another issuer or an unknown account', async () => {
    const none = signOut(undefined);
    none.keycloak.startPasswordSignIn(SUBJECT).complete();
    expect(await none.job.run({ accountId: MEMBERSHIP })).toEqual({
      outcome: 'skipped',
      reason: 'no_cutoff',
    });
    expect(none.keycloak.sessionCount(SUBJECT)).toBe(1);

    const other = signOut(10 * MINUTE, 'http://idp.example.com/realms/other');
    expect(await other.job.run({ accountId: MEMBERSHIP })).toEqual({
      outcome: 'skipped',
      reason: 'other_issuer',
    });

    const unknown = signOut(10 * MINUTE);
    unknown.store.session = undefined;
    expect(await unknown.job.run({ accountId: MEMBERSHIP })).toEqual({
      outcome: 'skipped',
      reason: 'account_unknown',
    });
  });
});
