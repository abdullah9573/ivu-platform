import {
  APPLICANT_NOTICE_KINDS,
  RENEWAL_NOTICE_KINDS,
  ConfigError,
  type ContextDatabase,
  type OutboxEnvelope,
  type TenantJobQueue,
} from '../../platform/index.js';
import {
  NOTIFICATION_JOB_ATTEMPTS,
  NOTIFICATION_TRIGGERS,
  NOTIFICATIONS_QUEUE,
  notificationJobSet,
  notificationSubscriptions,
  workerNotificationJobs,
} from './notification-jobs.js';
import { InMemoryEmailSender } from './email/testing/in-memory-email-sender.js';
import { LocalKeyStore } from '../../platform/key-store/testing/local-key-store.js';

// The notifications job set in the worker (Milestone 1 task 7; module-jobs.ts):
// one tenant-fair queue, one job per trigger event (job id
// `<job name>--<event id>`), and the delivery-key purge.

const EVENT: OutboxEnvelope = {
  id: '01900000-0000-7000-8000-0000000000e1',
  tenantId: '01900000-0000-7000-8000-0000000000a1',
  eventType: 'core.role_grant.approved',
  schemaVersion: 1,
  aggregateType: 'core.role_grant',
  aggregateId: '01900000-0000-7000-8000-0000000000b1',
  actorType: 'person',
  actorId: '01900000-0000-7000-8000-0000000000c1',
  correlationId: null,
  payload: {},
  occurredAt: '2026-12-20T00:00:00.000Z',
};

describe('notification job set (M1-7)', () => {
  const set = notificationJobSet({
    sender: new InMemoryEmailSender(),
    keyStore: new LocalKeyStore({ nodeEnv: 'test' }),
    fromAddress: 'notifications@example.com',
  });
  const jobs = set.build({
    db: {} as ContextDatabase,
    pool: { query: () => Promise.resolve({ rows: [{ purged: 0 }] }) } as never,
    alert: () => undefined,
  });

  it('runs on its own queue with ten attempts', () => {
    expect(set.queueName).toBe(NOTIFICATIONS_QUEUE);
    expect(set.attempts).toBe(NOTIFICATION_JOB_ATTEMPTS);
  });

  it('queues one job per approved grant event, keyed by the event id', () => {
    const queue = {} as TenantJobQueue;
    const [subscription] = jobs.subscriptions(queue);

    expect(subscription).toMatchObject({
      consumer: 'notifications.role-granted',
      eventTypes: ['core.role_grant.approved'],
      jobName: 'notifications.role-granted',
      queue,
    });
    expect(subscription!.sourceId(EVENT)).toBe(EVENT.aggregateId);
  });

  it('has one handler per trigger, an exhausted-retries alert and the daily sweeps', async () => {
    expect(jobs.handlers.map((handler) => handler.jobName)).toEqual(
      NOTIFICATION_TRIGGERS.map((trigger) => trigger.jobName),
    );
    expect(jobs.exhaustedAlertCodes).toEqual({
      'notifications.role-granted': 'notifications-email-failed',
      'notifications.privileged-removal-requested': 'notifications-email-failed',
      'notifications.break-glass-review-due': 'notifications-email-failed',
      'notifications.bulk-export-requested': 'notifications-email-failed',
      'notifications.safeguarding-case-assigned': 'notifications-email-failed',
      // Milestone 1 task 27: one per applicant notice kind.
      ...Object.fromEntries(
        APPLICANT_NOTICE_KINDS.map((kind) => [
          `notifications.admissions-${kind.replaceAll('_', '-')}`,
          'notifications-email-failed',
        ]),
      ),
      // Milestone 1 task 28: one per enrollment-alert audience.
      'notifications.sis-enrollment-on-hold-franchise': 'notifications-email-failed',
      'notifications.sis-enrollment-on-hold-hq': 'notifications-email-failed',
      // Milestone 1 task 28c.
      'notifications.sis-enrollment-window-closing-hq': 'notifications-email-failed',
      // Milestone 1 task 50: one per renewal notice kind.
      ...Object.fromEntries(
        RENEWAL_NOTICE_KINDS.map((kind) => [
          `notifications.franchise-${kind.replaceAll('_', '-')}`,
          'notifications-email-failed',
        ]),
      ),
      // Milestone 1 task 30: the completed-transfer notice.
      'notifications.sis-transfer-completed': 'notifications-email-failed',
      // Milestone 2 task 6: the refund notice.
      'notifications.finance-refund-succeeded': 'notifications-email-failed',
      // Milestone 2 task 3: the staff invitation.
      'notifications.invitation-created': 'notifications-email-failed',
    });
    expect(jobs.scheduledTasks?.map((task) => [task.name, task.cron])).toEqual([
      ['notifications-delivery-key-purge', '0 30 2 * * *'],
      // Milestone 2 task 3: ended invitations' addresses.
      ['notifications-invitation-address-sweep', '0 45 2 * * *'],
    ]);
    await expect(jobs.scheduledTasks![0]!.run()).resolves.toBeUndefined();
  });
});

describe('the privileged-removal alert trigger (Milestone 1 task 4)', () => {
  it('queues one job per alert event, keyed by the alert id', () => {
    const subscription = notificationSubscriptions({} as TenantJobQueue).find(
      (candidate) => candidate.consumer === 'notifications.privileged-removal-requested',
    );
    const alert = { ...EVENT, eventType: 'core.privileged_removal.alert' };

    expect(subscription?.eventTypes).toEqual(['core.privileged_removal.alert']);
    expect(subscription?.sourceId(alert)).toBe(alert.aggregateId);
  });
});

describe('the HQ access alert triggers (Milestone 1 task 57)', () => {
  it('queues one job per break-glass review alert and per bulk-export alert, keyed by the alert id', () => {
    const subscriptions = notificationSubscriptions({} as TenantJobQueue);
    for (const [consumer, eventType] of [
      ['notifications.break-glass-review-due', 'core.break_glass.review_due'],
      ['notifications.bulk-export-requested', 'core.data_export.bulk_requested'],
    ] as const) {
      const subscription = subscriptions.find((candidate) => candidate.consumer === consumer);
      const alert = { ...EVENT, eventType };

      expect(subscription?.eventTypes).toEqual([eventType]);
      expect(subscription?.sourceId(alert)).toBe(alert.aggregateId);
    }
  });
});

describe('the safeguarding case alert trigger (Milestone 1 task 45)', () => {
  it('queues one job per case alert, keyed by the alert id', () => {
    const subscription = notificationSubscriptions({} as TenantJobQueue).find(
      (candidate) => candidate.consumer === 'notifications.safeguarding-case-assigned',
    );
    const alert = { ...EVENT, eventType: 'services.safeguarding_case.assigned' };

    expect(subscription?.eventTypes).toEqual(['services.safeguarding_case.assigned']);
    expect(subscription?.sourceId(alert)).toBe(alert.aggregateId);
  });
});

describe('notification triggers as consumers (M1-7 review D3)', () => {
  it('gives two triggers on the same event two job ids', () => {
    const second = {
      ...NOTIFICATION_TRIGGERS[0]!,
      jobName: 'notifications.fixture-second',
    };
    const subscriptions = notificationSubscriptions({} as TenantJobQueue, [
      NOTIFICATION_TRIGGERS[0]!,
      second,
    ]);

    const jobIds = subscriptions.map((subscription) => `${subscription.consumer}--${EVENT.id}`);
    expect(new Set(jobIds).size).toBe(2);
    expect(jobIds[0]).toBe(`notifications.role-granted--${EVENT.id}`);
  });

  it('refuses a trigger whose job name is outside the module', () => {
    expect(() =>
      notificationSubscriptions({} as TenantJobQueue, [
        { ...NOTIFICATION_TRIGGERS[0]!, jobName: 'identity.other' },
      ]),
    ).toThrow('notifications.');
  });
});

describe('worker email jobs (M1-7 review S2/D4)', () => {
  const config = {
    AWS_REGION: 'us-east-1',
    EMAIL_LOCAL_SINK_URL: 'http://localhost:8025',
    EMAIL_FROM_ADDRESS: 'notifications@example.com',
  };

  it('refuses to start in production without the personal-data key store', () => {
    expect(() =>
      workerNotificationJobs(
        { ...config, NODE_ENV: 'production', EMAIL_PROVIDER: 'ses' },
        undefined,
        { warn: () => undefined },
      ),
    ).toThrow(ConfigError);
  });

  it('only warns in development and runs without email', () => {
    const warnings: string[] = [];
    const sets = workerNotificationJobs(
      { ...config, NODE_ENV: 'development', EMAIL_PROVIDER: 'local-sink' },
      undefined,
      { warn: (message: unknown) => warnings.push(String(message)) },
    );

    expect(sets).toEqual([]);
    expect(warnings).toHaveLength(1);
  });

  it('builds the notifications job set when the key store is there', () => {
    const sets = workerNotificationJobs(
      { ...config, NODE_ENV: 'test', EMAIL_PROVIDER: 'local-sink' },
      new LocalKeyStore({ nodeEnv: 'test' }),
      { warn: () => undefined },
    );

    expect(sets.map((set) => set.queueName)).toEqual([NOTIFICATIONS_QUEUE]);
  });
});
