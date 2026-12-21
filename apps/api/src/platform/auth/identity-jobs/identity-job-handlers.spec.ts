import { readFileSync } from 'node:fs';
import { Backoffs, UnrecoverableError } from 'bullmq';
import type { OperationalAlert } from '../../alerts/alerts.js';
import type { ContextTransaction } from '../../db/context/transaction-context.js';
import type { ConsumerQueue } from '../../jobs/domain-event-consumer.js';
import type { TenantJobData } from '../../jobs/tenant-job-queue.js';
import { exhaustedJobAlert } from '../../jobs/tenant-job-worker.js';
import {
  IDENTITY_JOB_ATTEMPTS,
  IDENTITY_JOB_EXHAUSTED_ALERTS,
  IDENTITY_JOB_RETRY_WINDOW_MS,
  OFFBOARDING_REPUBLISH_AFTER_MS,
  IDENTITY_JOBS,
  identityJobHandlers,
  identityJobSubscriptions,
  type IdentityJobRunners,
} from './identity-job-handlers.js';
import { IdentityJobBusyError } from './identity-job-store.js';
import { OffboardingIncompleteError, OffboardingRequestMissingError } from './offboarding-job.js';

// The identity jobs in the worker (task 14; decision log 2026-12-19, R2-S3,
// R2-N3): queued once per outbox event on their own queue, run after the
// job's transaction under the person's lock, and a database refusal of an
// offboarding is never retried.

const PERSON = '01900000-0000-7000-8000-0000000000a1';
const TENANT = '01900000-0000-7000-8000-0000000000b1';
const GRANT = '01900000-0000-7000-8000-0000000000c1';
const JOB: TenantJobData = { tenantId: TENANT, sourceId: GRANT, correlationId: GRANT };

function runners(
  overrides: Partial<IdentityJobRunners> = {},
): IdentityJobRunners & { locked: string[]; alerts: OperationalAlert[]; ran: string[] } {
  const locked: string[] = [];
  const alerts: OperationalAlert[] = [];
  const ran: string[] = [];
  return {
    locked,
    alerts,
    ran,
    mfaEnrolment: { run: () => (ran.push('mfa'), Promise.resolve({ outcome: 'not_needed' })) },
    loginPolicySync: { run: () => (ran.push('sync'), Promise.resolve({ level: 'mfa' })) },
    offboarding: {
      run: () => (ran.push('offboarding'), Promise.resolve({ sessionsEnded: 1 })),
      statusOf: () => Promise.resolve('pending' as const),
    },
    staffProvisioning: {
      run: () => (
        ran.push('provisioning'),
        Promise.resolve({ outcome: 'provisioned', subject: PERSON, setupLinkSent: true })
      ),
    },
    signOut: {
      run: () => (
        ran.push('sign-out'),
        Promise.resolve({ outcome: 'ended', sessionsEnded: 1, sessionsKept: 0 })
      ),
    },
    lock: {
      run: <T>(personId: string, work: () => Promise<T>) => (locked.push(personId), work()),
    },
    alert: (alert) => alerts.push(alert),
    ...overrides,
  };
}

function handler(name: string, given: IdentityJobRunners) {
  const found = identityJobHandlers(given).find((candidate) => candidate.jobName === name);
  if (found === undefined) throw new Error('no handler');
  return found as unknown as {
    afterCommit(row: object, job: TenantJobData): Promise<void>;
    load(tx: ContextTransaction, id: string): Promise<object | null>;
  };
}

describe('identity job handlers (task 14, R2-S3, R2-N3)', () => {
  it('queues one job per event and consumer on the identity queue', () => {
    const queue = {} as ConsumerQueue;
    const subscriptions = identityJobSubscriptions(queue);

    expect(
      subscriptions.map((subscription) => [subscription.eventTypes, subscription.jobName]),
    ).toEqual([
      [['core.role_grant.approved'], IDENTITY_JOBS.mfaEnrolment],
      [['core.role_grant.revoked'], IDENTITY_JOBS.loginPolicySync],
      [['core.offboarding.requested'], IDENTITY_JOBS.offboarding],
      [
        ['core.membership.created', 'core.staff.setup_link_requested'],
        IDENTITY_JOBS.staffProvisioning,
      ],
      [['core.account.tokens_revoked'], IDENTITY_JOBS.signOut],
      [['core.privileged_removal.expired_unanswered'], IDENTITY_JOBS.privilegedRemovalUnanswered],
    ]);
    expect(subscriptions.every((subscription) => subscription.queue === queue)).toBe(true);
    expect(new Set(subscriptions.map((subscription) => subscription.consumer))).toEqual(
      new Set(['identity-jobs']),
    );
  });

  it('runs each job under the person lock', async () => {
    const given = runners();
    const row = { tenantId: TENANT, grantId: GRANT, personId: PERSON };

    await handler(IDENTITY_JOBS.mfaEnrolment, given).afterCommit(row, JOB);
    await handler(IDENTITY_JOBS.loginPolicySync, given).afterCommit(row, JOB);
    await handler(IDENTITY_JOBS.offboarding, given).afterCommit(
      { tenantId: TENANT, requestId: GRANT, personId: PERSON },
      JOB,
    );

    await handler(IDENTITY_JOBS.staffProvisioning, given).afterCommit(
      { tenantId: TENANT, membershipId: GRANT, personId: PERSON },
      JOB,
    );
    await handler(IDENTITY_JOBS.signOut, given).afterCommit(
      { tenantId: TENANT, accountId: GRANT, personId: PERSON },
      JOB,
    );

    expect(given.locked).toEqual([PERSON, PERSON, PERSON, PERSON, PERSON]);
    expect(given.ran).toEqual(['mfa', 'sync', 'offboarding', 'provisioning', 'sign-out']);
  });

  it('alerts a provisioning refused because the identity provider has the email (task 3, Q3)', async () => {
    const given = runners({
      staffProvisioning: {
        run: () => Promise.resolve({ outcome: 'refused', reason: 'email_in_use' }),
      },
    });

    await handler(IDENTITY_JOBS.staffProvisioning, given).afterCommit(
      { tenantId: TENANT, membershipId: GRANT, personId: PERSON },
      JOB,
    );

    expect(given.alerts).toEqual([
      expect.objectContaining({ code: 'identity-staff-provisioning-refused', subject: GRANT }),
    ]);
    expect(JSON.stringify(given.alerts)).not.toContain('@');
  });

  it('alerts a sign-out that may have left old sessions (task 3 review R3-2)', async () => {
    const given = runners({
      signOut: { run: () => Promise.resolve({ outcome: 'incomplete', sessionsEnded: 10 }) },
    });

    await handler(IDENTITY_JOBS.signOut, given).afterCommit(
      { tenantId: TENANT, accountId: GRANT, personId: PERSON },
      JOB,
    );

    expect(given.alerts).toEqual([
      expect.objectContaining({ code: 'identity-sign-out-incomplete', subject: GRANT }),
    ]);
  });

  it('alerts a sign-out that ended nothing instead of passing silently (task 3 review B1)', async () => {
    const given = runners({
      signOut: { run: () => Promise.resolve({ outcome: 'skipped', reason: 'no_cutoff' }) },
    });

    await handler(IDENTITY_JOBS.signOut, given).afterCommit(
      { tenantId: TENANT, accountId: GRANT, personId: PERSON },
      JOB,
    );

    expect(given.alerts).toEqual([
      expect.objectContaining({ code: 'identity-sign-out-skipped', subject: GRANT }),
    ]);
  });

  it('alerts an unanswered suspected takeover that a new request expired (Milestone 1 task 4)', async () => {
    const given = runners();
    const job = handler(IDENTITY_JOBS.privilegedRemovalUnanswered, given);

    await job.afterCommit({ tenantId: TENANT, requestId: GRANT, unanswered: true }, JOB);
    await job.afterCommit({ tenantId: TENANT, requestId: PERSON, unanswered: false }, JOB);

    expect(given.alerts).toEqual([
      expect.objectContaining({
        source: 'identity',
        code: 'identity-privileged-removal-unanswered',
        subject: GRANT,
      }),
    ]);
  });

  it('names the exhausted provisioning and sign-out jobs with their own alerts (task 3)', () => {
    expect(IDENTITY_JOB_EXHAUSTED_ALERTS[IDENTITY_JOBS.staffProvisioning]).toBe(
      'identity-staff-provisioning-failed',
    );
    expect(IDENTITY_JOB_EXHAUSTED_ALERTS[IDENTITY_JOBS.signOut]).toBe(
      'identity-sign-out-incomplete',
    );
  });

  it('stops an offboarding the database refused, with an alert, instead of retrying', async () => {
    const refusal = Object.assign(new Error('refused'), { code: '42501' });
    const given = runners({
      offboarding: {
        run: () => Promise.reject(refusal),
        statusOf: () => Promise.resolve('pending' as const),
      },
    });

    const error = await handler(IDENTITY_JOBS.offboarding, given)
      .afterCommit({ tenantId: TENANT, requestId: GRANT, personId: PERSON }, JOB)
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(UnrecoverableError);
    expect(given.alerts.map((alert) => alert.code)).toEqual(['identity-offboarding-refused']);
  });

  it('names a rehire after the offboarding on its own and does not retry (review R3-N2)', async () => {
    const rehired = new Error('Failed query', {
      cause: Object.assign(new Error('core.offboarding_rehired: the person works again'), {
        code: '42501',
      }),
    });
    const given = runners({
      offboarding: {
        run: () => Promise.reject(rehired),
        statusOf: () => Promise.resolve('consumed' as const),
      },
    });

    const error = await handler(IDENTITY_JOBS.offboarding, given)
      .afterCommit({ tenantId: TENANT, requestId: GRANT, personId: PERSON }, JOB)
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(UnrecoverableError);
    expect(given.alerts.map((alert) => alert.code)).toEqual(['identity-offboarding-rehired']);
  });

  it.each([
    ['consumed', OffboardingIncompleteError],
    ['pending', IdentityJobBusyError],
  ] as const)(
    'reports a busy lock on a %s request as that state, so the last attempt alerts right (review R3-S1)',
    async (status, expected) => {
      const given = runners({
        lock: { run: () => Promise.reject(new IdentityJobBusyError()) },
        offboarding: {
          run: () => Promise.resolve({ sessionsEnded: 1 }),
          statusOf: () => Promise.resolve(status),
        },
      });

      const error = await handler(IDENTITY_JOBS.offboarding, given)
        .afterCommit({ tenantId: TENANT, requestId: GRANT, personId: PERSON }, JOB)
        .catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(expected);
      expect(given.alerts).toEqual([]);
    },
  );

  it('stops for a missing request too, but retries any other failure', async () => {
    const missing = runners({
      offboarding: {
        run: () => Promise.reject(new OffboardingRequestMissingError('gone')),
        statusOf: () => Promise.resolve('pending' as const),
      },
    });
    const outage = runners({
      offboarding: {
        run: () => Promise.reject(new Error('outage')),
        statusOf: () => Promise.resolve('pending' as const),
      },
    });
    const row = { tenantId: TENANT, requestId: GRANT, personId: PERSON };

    await expect(
      handler(IDENTITY_JOBS.offboarding, missing).afterCommit(row, JOB),
    ).rejects.toBeInstanceOf(UnrecoverableError);
    const retried = await handler(IDENTITY_JOBS.offboarding, outage)
      .afterCommit(row, JOB)
      .catch((caught: unknown) => caught);
    expect(retried).not.toBeInstanceOf(UnrecoverableError);
    expect(outage.alerts).toEqual([]);
  });
});

describe('identity jobs that use up their retries (task 14 review D2, S1)', () => {
  const data = { tenantId: TENANT, sourceId: GRANT, correlationId: GRANT };

  it.each([
    [IDENTITY_JOBS.offboarding, new Error('example outage'), 'identity-offboarding-pending'],
    [
      IDENTITY_JOBS.offboarding,
      new OffboardingIncompleteError({ cause: new Error('example outage') }),
      'identity-offboarding-incomplete',
    ],
    [IDENTITY_JOBS.mfaEnrolment, new Error('example outage'), 'identity-mfa-enrolment-failed'],
    [
      IDENTITY_JOBS.loginPolicySync,
      new Error('example outage'),
      'identity-login-policy-sync-failed',
    ],
  ])('raises an alert with the job name and source id only for %s', (name, error, code) => {
    const alert = exhaustedJobAlert(
      'identity-jobs',
      { name, data, attemptsMade: 10, opts: { attempts: 10 } },
      error,
      IDENTITY_JOB_EXHAUSTED_ALERTS,
    );

    expect(alert).toMatchObject({
      source: 'jobs',
      code,
      subject: `identity-jobs/${name}/${GRANT}`,
    });
  });

  it('waits about 8.5 minutes in all over its 9 retries, by BullMQ backoff (R2-DN1)', () => {
    const backoff = Backoffs.builtinStrategies.exponential!(1_000);
    let total = 0;
    for (let retry = 1; retry < IDENTITY_JOB_ATTEMPTS; retry += 1) {
      total += backoff(retry, 'exponential') as number;
    }

    expect(total).toBe(IDENTITY_JOB_RETRY_WINDOW_MS);
    // A stuck pending request is published again only after that window,
    // with room for the runs themselves (R2-S2), as the migration says.
    expect(OFFBOARDING_REPUBLISH_AFTER_MS).toBeGreaterThanOrEqual(
      IDENTITY_JOB_RETRY_WINDOW_MS + 60_000,
    );
    const migration = readFileSync(
      new URL(
        '../../../../db/migrations/core/20261219002800_identity_job_requests.pre.sql',
        import.meta.url,
      ),
      'utf8',
    );
    expect(migration).toContain(
      `r.published_at < pg_catalog.now() - interval '${OFFBOARDING_REPUBLISH_AFTER_MS / 60_000} minutes'`,
    );
  });

  it('stays quiet while retries remain, and for a job refused on purpose', () => {
    const job = { name: IDENTITY_JOBS.offboarding, data, attemptsMade: 3, opts: { attempts: 10 } };

    expect(
      exhaustedJobAlert('identity-jobs', job, new Error('x'), IDENTITY_JOB_EXHAUSTED_ALERTS),
    ).toBeUndefined();
    expect(
      exhaustedJobAlert(
        'identity-jobs',
        { ...job, attemptsMade: 10 },
        new UnrecoverableError('identity-offboarding-refused'),
        IDENTITY_JOB_EXHAUSTED_ALERTS,
      ),
    ).toBeUndefined();
  });
});
