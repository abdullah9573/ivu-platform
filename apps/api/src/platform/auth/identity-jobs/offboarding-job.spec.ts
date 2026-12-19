import { FakeKeycloak } from '../testing/fake-keycloak.js';
import type { IdentityJobStore } from './identity-job-store.js';
import { OffboardingIncompleteError, OffboardingJob } from './offboarding-job.js';

// Offboarding (SEC-01, OPS-05; threat model IDN-4, TOP-5; reviews S2, N3,
// N4): the database step first, as the administrator who asked (memberships
// ended, account locked, tokens cut off), then the Keycloak user is disabled
// and every session ends. A Keycloak failure keeps a checkpoint for the retry.

const ISSUER = 'http://localhost:8180/realms/ivu';
const SUBJECT = '00000000-0000-4000-8000-00000000d001';
const IDENTITY = { issuer: ISSUER, subject: SUBJECT };
const REQUEST = {
  actorPersonId: '01900000-0000-7000-8000-0000000000d2',
  personId: '01900000-0000-7000-8000-0000000000d1',
  reasonCode: 'contract_ended',
};

function fakeStore(
  order: string[],
  identities = [IDENTITY],
): IdentityJobStore & { actors: string[] } {
  const store = {
    actors: [] as string[],
    offboard: (actor: string) => {
      order.push('database');
      store.actors.push(actor);
      return Promise.resolve(identities);
    },
  };
  return store as unknown as IdentityJobStore & { actors: string[] };
}

describe('offboarding job (OPS-05, IDN-4)', () => {
  it('ends access in the database as the administrator, then disables the user and ends sessions', async () => {
    const order: string[] = [];
    const keycloak = new FakeKeycloak().addUser(SUBJECT);
    keycloak.startPasswordSignIn(SUBJECT).complete();
    keycloak.beforeCall = (method) => order.push(method);
    const store = fakeStore(order);

    const result = await new OffboardingJob(store, keycloak, ISSUER).run(REQUEST);

    expect(result).toEqual({ sessionsEnded: 1 });
    expect(store.actors).toEqual([REQUEST.actorPersonId]);
    expect(order).toEqual(['database', 'disableUser', 'endAllSessions']);
    expect(keycloak.sessionCount(SUBJECT)).toBe(0);
    expect(keycloak.startPasswordSignIn(SUBJECT).complete()).toBe('refused');
  });

  it('leaves identities of another issuer alone (N4)', async () => {
    const keycloak = new FakeKeycloak().addUser(SUBJECT);

    const result = await new OffboardingJob(
      fakeStore([], [{ issuer: 'https://other.example.com/realms/x', subject: SUBJECT }]),
      keycloak,
      ISSUER,
    ).run(REQUEST);

    expect(result).toEqual({ sessionsEnded: 0 });
    expect(keycloak.calls).toEqual([]);
  });

  it('keeps a checkpoint when Keycloak fails, and the retry only ends the Keycloak access', async () => {
    const order: string[] = [];
    const keycloak = new FakeKeycloak().addUser(SUBJECT);
    const failing = Object.create(keycloak) as FakeKeycloak;
    failing.endAllSessions = () => Promise.reject(new Error('fake outage'));

    const error = await new OffboardingJob(fakeStore(order), failing, ISSUER)
      .run(REQUEST)
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(OffboardingIncompleteError);
    const checkpoint = (error as OffboardingIncompleteError).checkpoint;
    keycloak.calls.length = 0;

    await new OffboardingJob(fakeStore(order), keycloak, ISSUER).run({ ...REQUEST, checkpoint });

    expect(checkpoint).toEqual([IDENTITY]);
    expect(order).toEqual(['database']);
    expect(keycloak.calls).toEqual([`disableUser ${SUBJECT}`, `endAllSessions ${SUBJECT}`]);
  });
});
