import { FakeKeycloak } from '../testing/fake-keycloak.js';
import type { IdentityJobStore, OffboardingRequestRow } from './identity-job-store.js';
import {
  OffboardingIncompleteError,
  OffboardingJob,
  OffboardingRequestMissingError,
  OffboardingRequestPendingError,
} from './offboarding-job.js';

// Offboarding (SEC-01, OPS-05; threat model IDN-4, TOP-5; reviews S2, N3,
// N4, R2-S3): the job carries only the request id; the database step runs
// once, as the administrator named in the request row (memberships ended,
// account locked, tokens cut off), then the Keycloak user is disabled and
// every session ends. A Keycloak failure is retried with the database step
// already done (the request is consumed).

const ISSUER = 'http://localhost:8180/realms/ivu';
const SUBJECT = '00000000-0000-4000-8000-00000000d001';
const IDENTITY = { issuer: ISSUER, subject: SUBJECT };
const ACTOR = '01900000-0000-7000-8000-0000000000d2';
const REQUEST = { requestId: '01900000-0000-7000-8000-0000000000d3' };

function fakeStore(
  order: string[],
  options: {
    identities?: (typeof IDENTITY)[];
    request?: OffboardingRequestRow | null;
    identitiesError?: unknown;
  } = {},
): IdentityJobStore & { actors: string[]; finished: boolean[] } {
  const identities = options.identities ?? [IDENTITY];
  let request: OffboardingRequestRow | undefined =
    options.request === null
      ? undefined
      : (options.request ?? {
          personId: '01900000-0000-7000-8000-0000000000d1',
          actorPersonId: ACTOR,
          status: 'pending',
        });
  const store = {
    actors: [] as string[],
    finished: [] as boolean[],
    recordOffboardingFinished: (_id: string, succeeded: boolean) => {
      store.finished.push(succeeded);
      return Promise.resolve();
    },
    offboardingRequest: () => Promise.resolve(request),
    runOffboardingRequest: (_id: string, actor: string) => {
      order.push('database');
      store.actors.push(actor);
      if (request !== undefined) request = { ...request, status: 'consumed' };
      return Promise.resolve(identities);
    },
    offboardedIdentities: () => {
      order.push('identities');
      return options.identitiesError === undefined
        ? Promise.resolve(identities)
        : Promise.reject(options.identitiesError);
    },
  };
  return store as unknown as IdentityJobStore & { actors: string[]; finished: boolean[] };
}

describe('offboarding job (OPS-05, IDN-4, R2-S3)', () => {
  it('ends access in the database as the actor of the request, then disables the user and ends sessions', async () => {
    const order: string[] = [];
    const keycloak = new FakeKeycloak().addUser(SUBJECT);
    keycloak.startPasswordSignIn(SUBJECT).complete();
    keycloak.beforeCall = (method) => order.push(method);
    const store = fakeStore(order);

    const result = await new OffboardingJob(store, keycloak, ISSUER).run(REQUEST);

    expect(result).toEqual({ sessionsEnded: 1 });
    expect(store.actors).toEqual([ACTOR]);
    expect(order).toEqual(['database', 'disableUser', 'endAllSessions']);
    expect(keycloak.sessionCount(SUBJECT)).toBe(0);
    expect(keycloak.startPasswordSignIn(SUBJECT).complete()).toBe('refused');
  });

  it('leaves identities of another issuer alone (N4)', async () => {
    const keycloak = new FakeKeycloak().addUser(SUBJECT);

    const result = await new OffboardingJob(
      fakeStore([], {
        identities: [{ issuer: 'https://other.example.com/realms/x', subject: SUBJECT }],
      }),
      keycloak,
      ISSUER,
    ).run(REQUEST);

    expect(result).toEqual({ sessionsEnded: 0 });
    expect(keycloak.calls).toEqual([]);
  });

  it('after a Keycloak failure, the retry repeats only the Keycloak step', async () => {
    const order: string[] = [];
    const keycloak = new FakeKeycloak().addUser(SUBJECT);
    const failing = Object.create(keycloak) as FakeKeycloak;
    failing.endAllSessions = () => Promise.reject(new Error('fake outage'));
    const store = fakeStore(order);

    const error = await new OffboardingJob(store, failing, ISSUER)
      .run(REQUEST)
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(OffboardingIncompleteError);
    keycloak.calls.length = 0;

    await new OffboardingJob(store, keycloak, ISSUER).run(REQUEST);

    expect(order).toEqual(['database', 'identities']);
    expect(keycloak.calls).toEqual([`disableUser ${SUBJECT}`, `endAllSessions ${SUBJECT}`]);
  });

  it('refuses a request id that names no request', async () => {
    const keycloak = new FakeKeycloak().addUser(SUBJECT);

    const error = await new OffboardingJob(fakeStore([], { request: null }), keycloak, ISSUER)
      .run(REQUEST)
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(OffboardingRequestMissingError);
    expect(keycloak.calls).toEqual([]);
  });
});

describe('finishing a consumed offboarding by hand (task 14 review S1)', () => {
  it('repeats only the Keycloak step of a consumed request', async () => {
    const order: string[] = [];
    const keycloak = new FakeKeycloak().addUser(SUBJECT);
    const store = fakeStore(order, {
      request: {
        personId: '01900000-0000-7000-8000-0000000000d1',
        actorPersonId: ACTOR,
        status: 'consumed',
      },
    });

    const result = await new OffboardingJob(store, keycloak, ISSUER).finishKeycloakStep(
      REQUEST.requestId,
    );

    expect(result).toEqual({ sessionsEnded: 1 });
    expect(order).toEqual(['identities']);
    expect(keycloak.isEnabled(SUBJECT)).toBe(false);
    // One audit event, success (R2-S3).
    expect(store.finished).toEqual([true]);
  });

  it('records a failed finish too, and still fails (R2-S3)', async () => {
    const keycloak = new FakeKeycloak().addUser(SUBJECT);
    const failing = Object.create(keycloak) as FakeKeycloak;
    failing.disableUser = () => Promise.reject(new Error('fake outage'));
    const store = fakeStore([], {
      request: {
        personId: '01900000-0000-7000-8000-0000000000d1',
        actorPersonId: ACTOR,
        status: 'consumed',
      },
    });

    const error = await new OffboardingJob(store, failing, ISSUER)
      .finishKeycloakStep(REQUEST.requestId)
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(OffboardingIncompleteError);
    expect(store.finished).toEqual([false]);
  });

  it('refuses a pending request: its database step belongs to the job', async () => {
    const order: string[] = [];
    const keycloak = new FakeKeycloak().addUser(SUBJECT);

    const error = await new OffboardingJob(fakeStore(order), keycloak, ISSUER)
      .finishKeycloakStep(REQUEST.requestId)
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(OffboardingRequestPendingError);
    expect(order).toEqual([]);
    expect(keycloak.calls).toEqual([]);
  });
});

describe('a consumed offboarding that fails again (review R3-S1)', () => {
  const consumed: OffboardingRequestRow = {
    personId: '01900000-0000-7000-8000-0000000000d1',
    actorPersonId: ACTOR,
    status: 'consumed',
  };

  it('is incomplete, never pending, when the database read fails', async () => {
    const keycloak = new FakeKeycloak().addUser(SUBJECT);
    const store = fakeStore([], {
      request: consumed,
      identitiesError: new Error('example outage'),
    });

    const error = await new OffboardingJob(store, keycloak, ISSUER)
      .run(REQUEST)
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(OffboardingIncompleteError);
  });

  it('passes a refusal by the database on as it is (a rehire is not a failure to retry)', async () => {
    const keycloak = new FakeKeycloak().addUser(SUBJECT);
    const refusal = Object.assign(new Error('core.offboarding_rehired: works again'), {
      code: '42501',
    });
    const store = fakeStore([], { request: consumed, identitiesError: refusal });

    const error = await new OffboardingJob(store, keycloak, ISSUER)
      .run(REQUEST)
      .catch((caught: unknown) => caught);

    expect(error).toBe(refusal);
    expect(keycloak.calls).toEqual([]);
  });
});
