import type {
  ConsumerQueue,
  OutboxEnvelope,
  EventSubscription,
  ModuleJobSet,
  PersonalDataKeyStore,
  TenantJobHandler,
  TenantSourceRow,
} from '../../platform/index.js';
import type { Logger } from '@nestjs/common';
import { ConfigError, runRowKeySweep, type WorkerConfig } from '../../platform/index.js';
import { EmailDeliveryJob } from './deliveries/application/email-delivery-job.js';
import {
  createEmailSender,
  type EmailSenderConfig,
} from './email/infrastructure/email-sender-factory.js';
import type { NotificationTrigger } from './deliveries/domain/notification-trigger.js';
import { purgeExpiredDeliveryKeys } from './deliveries/infrastructure/delivery-key-retention.js';
import type { EmailSender } from './email/domain/email-sender.js';
import type { EmailTemplateContent } from './templates/domain/email-templates.js';
import { PRIVILEGED_REMOVAL_REQUESTED_TRIGGER } from './triggers/application/privileged-removal-requested.js';
import {
  BREAK_GLASS_REVIEW_DUE_TRIGGER,
  BULK_EXPORT_REQUESTED_TRIGGER,
} from './triggers/application/hq-access-alerts.js';
import { ROLE_GRANTED_TRIGGER } from './triggers/application/role-granted.js';
import { SAFEGUARDING_CASE_ASSIGNED_TRIGGER } from './triggers/application/safeguarding-case-assigned.js';
import { ENROLLMENT_ON_HOLD_TRIGGERS } from './triggers/application/enrollment-on-hold.js';
import { ENROLLMENT_WINDOW_CLOSING_TRIGGER } from './triggers/application/enrollment-window-closing.js';
import { ADMISSIONS_NOTICE_TRIGGERS } from './triggers/application/admissions-notices.js';
import { RENEWAL_NOTICE_TRIGGERS } from './triggers/application/renewal-notices.js';
import { TRANSFER_COMPLETED_TRIGGER } from './triggers/application/transfer-completed.js';
import { REFUND_SUCCEEDED_TRIGGER } from './triggers/application/refund-succeeded.js';
import { INVITATION_CREATED_TRIGGER } from './triggers/application/invitation-created.js';
import { INVITATION_EMAIL_KEY_SWEEP } from '../identity/index.js';

// The notifications module's jobs in the worker (Milestone 1 task 7;
// module-jobs.ts): one tenant job queue `notifications` (tenant-fair, API-7),
// one job per trigger and event (job id `<job name>--<event id>`, for example
// `notifications.role-granted--<event id>`: each trigger is its own consumer,
// so two triggers on one event get two jobs, and the consumer queues each
// once, OBX-4; the delivery key makes it exactly once beyond that), and the
// daily delivery-key purge.

/** The tenant job queue of the notification jobs. */
export const NOTIFICATIONS_QUEUE = 'notifications';

/**
 * Attempts of an email job: the first run and 9 retries, waiting
 * 1 + 2 + ... + 256 s (about 8.5 minutes) in all, like the identity jobs:
 * long enough for a short provider outage or throttling.
 */
export const NOTIFICATION_JOB_ATTEMPTS = 10;

/** Every trigger of this release. */
export const NOTIFICATION_TRIGGERS: readonly NotificationTrigger[] = [
  ROLE_GRANTED_TRIGGER,
  // Milestone 1 task 4: every security auditor hears of each requested
  // removal of an HQ privileged holder.
  PRIVILEGED_REMOVAL_REQUESTED_TRIGGER,
  // Milestone 1 task 57: every independent security auditor hears of each
  // ended break-glass grant and each bulk export request (TEN-05, Q-6).
  BREAK_GLASS_REVIEW_DUE_TRIGGER,
  BULK_EXPORT_REQUESTED_TRIGGER,
  // Milestone 1 task 45: the officer a safeguarding case is routed or
  // assigned to hears "new case, sign in" with its id (OPS-09).
  SAFEGUARDING_CASE_ASSIGNED_TRIGGER,
  // Milestone 1 task 27: the applicant hears of each offer, decision and
  // appeal transition (CMS-ADM-04).
  ...(ADMISSIONS_NOTICE_TRIGGERS as readonly NotificationTrigger[]),
  // Milestone 1 task 28: the handling franchise's counsellors and HQ's
  // admissions officers hear that an accepted applicant is not enrolled yet.
  ...(ENROLLMENT_ON_HOLD_TRIGGERS as readonly NotificationTrigger[]),
  // Milestone 1 task 28c: HQ admissions hears that a held applicant's
  // intake closes soon.
  ENROLLMENT_WINDOW_CLOSING_TRIGGER as NotificationTrigger,
  // Milestone 1 task 50: franchise owners and HQ hear of each renewal
  // reminder, HQ of a lapse and of an overdue remediation item (FMS-10).
  ...(RENEWAL_NOTICE_TRIGGERS as readonly NotificationTrigger[]),
  // Milestone 1 task 30: the student hears that their transfer is complete.
  TRANSFER_COMPLETED_TRIGGER as NotificationTrigger,
  // Milestone 2 task 6: the student hears that their refund is complete.
  REFUND_SUCCEEDED_TRIGGER as NotificationTrigger,
  // Milestone 2 task 3: the invitee gets the invitation with its one-time
  // code, made at send time (decision log 2026-12-20, review DN3).
  INVITATION_CREATED_TRIGGER as NotificationTrigger,
];

/** What the notification jobs need from the app shell. */
export interface NotificationJobOptions {
  readonly sender: EmailSender;
  readonly keyStore: PersonalDataKeyStore;
  readonly fromAddress: string;
  /** Tests pass fixture triggers and templates. */
  readonly triggers?: readonly NotificationTrigger[];
  readonly templates?: Readonly<Record<string, EmailTemplateContent>>;
}

/** The events that start notification jobs, queued on `queue`. */
export function notificationSubscriptions(
  queue: ConsumerQueue,
  triggers: readonly NotificationTrigger[] = NOTIFICATION_TRIGGERS,
): readonly EventSubscription[] {
  return triggers.map((trigger) => {
    // The consumer name is the trigger's job name, `notifications.<name>`,
    // unique per trigger (review D3).
    if (!trigger.jobName.startsWith('notifications.')) {
      throw new Error('a notification trigger job name starts with notifications.');
    }
    return {
      consumer: trigger.jobName,
      eventTypes: trigger.eventTypes,
      jobName: trigger.jobName,
      sourceId: (event: OutboxEnvelope) => trigger.sourceId(event),
      queue,
    };
  });
}

/**
 * The email jobs of the worker process (src/worker.ts). The sender comes from
 * the validated config (SES, or the local mail sink, refused outside
 * development and test); the jobs also need the personal-data key store to
 * decrypt each address at send time. This only guards a missing key store
 * (a wiring mistake): in production that is a ConfigError, elsewhere a
 * warning and no email (review S2/D4). With task 3's placeholder store in
 * production the jobs are built, and each send fails closed and retries
 * (`notifications.key_store_unavailable`) until the KMS store of task 14.
 */
export function workerNotificationJobs(
  config: EmailSenderConfig & Pick<WorkerConfig, 'EMAIL_FROM_ADDRESS'>,
  keyStore: PersonalDataKeyStore | undefined,
  logger: Pick<Logger, 'warn'>,
): ModuleJobSet[] {
  const sender = createEmailSender(config);
  if (keyStore === undefined) {
    if (config.NODE_ENV === 'production') {
      throw new ConfigError(
        ['EMAIL_PROVIDER'],
        '  - EMAIL_PROVIDER: email notifications cannot start without the personal-data key store',
      );
    }
    logger.warn(
      'email notifications are not running: this worker has no personal-data key store yet; their events are acknowledged without a message',
    );
    return [];
  }
  return [notificationJobSet({ sender, keyStore, fromAddress: config.EMAIL_FROM_ADDRESS })];
}

/** The notifications module's job set for WorkerModule.forRoot(). */
export function notificationJobSet(options: NotificationJobOptions): ModuleJobSet {
  const triggers = options.triggers ?? NOTIFICATION_TRIGGERS;
  return {
    queueName: NOTIFICATIONS_QUEUE,
    attempts: NOTIFICATION_JOB_ATTEMPTS,
    build: (context) => {
      const job = new EmailDeliveryJob({
        db: context.db,
        sender: options.sender,
        keyStore: options.keyStore,
        fromAddress: options.fromAddress,
        alert: context.alert,
        ...(options.templates === undefined ? {} : { templates: options.templates }),
      });
      const exhausted = Object.fromEntries(
        triggers.map((trigger) => [trigger.jobName, 'notifications-email-failed']),
      );
      return {
        handlers: triggers.map(
          (trigger) => job.handler(trigger) as TenantJobHandler<TenantSourceRow>,
        ),
        subscriptions: (queue) => notificationSubscriptions(queue, triggers),
        exhaustedAlertCodes: exhausted,
        scheduledTasks: [
          {
            name: 'notifications-delivery-key-purge',
            cron: '0 30 2 * * *',
            run: async () => {
              await purgeExpiredDeliveryKeys(context.pool);
            },
          },
          // Milestone 2 task 3: an ended invitation's encrypted address is
          // cleared and its key destroyed daily.
          {
            name: 'notifications-invitation-address-sweep',
            cron: '0 45 2 * * *',
            run: async () => {
              await runRowKeySweep(
                context.pool,
                options.keyStore,
                INVITATION_EMAIL_KEY_SWEEP,
                context.alert,
              );
            },
          },
        ],
      };
    },
  };
}
