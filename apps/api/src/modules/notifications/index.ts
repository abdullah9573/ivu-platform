// Public entry point of the notifications module (data model 2.15;
// Milestone 1 task 7): email deliveries planned once per outbox event and
// recipient, rendered and addressed at send time, sent through the
// EmailSender port (Amazon SES, or the local mail sink in development),
// plus in-app notices and preferences for the person (Milestone 1 task 59).
// Other code imports it only through this file (ADR-009).
export { NotificationsModule } from './notifications.module.js';
export {
  notificationJobSet,
  notificationSubscriptions,
  workerNotificationJobs,
  NOTIFICATION_JOB_ATTEMPTS,
  NOTIFICATION_TRIGGERS,
  NOTIFICATIONS_QUEUE,
} from './notification-jobs.js';
export type { NotificationJobOptions } from './notification-jobs.js';
export { createEmailSender } from './email/infrastructure/email-sender-factory.js';
export type { EmailSenderConfig } from './email/infrastructure/email-sender-factory.js';
export { EmailSendError } from './email/domain/email-sender.js';
export type {
  EmailMessage,
  EmailProviderCode,
  EmailSender,
  EmailSendErrorCode,
  EmailSendResult,
} from './email/domain/email-sender.js';
export type {
  NotificationRecipient,
  NotificationSource,
  NotificationTrigger,
  SendTimeData,
} from './deliveries/domain/notification-trigger.js';
