// Public entry point of platform/jobs (BullMQ on Valkey; threat model API-7,
// VK-2, OBX-4): tenant-fair queues, the worker that re-reads every source
// row under RLS, the domain-event consumer and the maintenance scheduler.
export { bullConnection, BULL_PREFIX } from './valkey-connection.js';
export type { ValkeySettings } from './valkey-connection.js';
export {
  TenantJobQueue,
  TenantJobInputError,
  TenantQueueFullError,
  REBASE_ROUND,
  PING_TIMEOUT_MS,
} from './tenant-job-queue.js';
export type {
  AddedTenantJob,
  ReconcileResult,
  TenantJobData,
  TenantJobQueueOptions,
} from './tenant-job-queue.js';
export { TenantJobWorker, exhaustedJobAlert } from './tenant-job-worker.js';
export type {
  ExhaustedAlertCode,
  FinishedJob,
  RefusedJobCode,
  TenantJobHandler,
  TenantJobWorkerOptions,
  TenantSourceRow,
} from './tenant-job-worker.js';
export {
  DomainEventConsumer,
  parseEnvelope,
  tenantFullDelaySeconds,
  MAX_DELAY_SECONDS,
  PAUSE_AFTER_FAILURE_MS,
  MAX_PAUSE_MS,
  TENANT_FULL_FIRST_DELAY_SECONDS,
} from './domain-event-consumer.js';
export type {
  ConsumeResult,
  ConsumerQueue,
  EventSource,
  EventSubscription,
  ReceivedMessage,
} from './domain-event-consumer.js';
export { SqsEventSource, alertOnDeadLetters } from './sqs-event-source.js';
export type { SqsSender } from './sqs-event-source.js';
export { MaintenanceScheduler } from './maintenance-scheduler.js';
export type { MaintenanceSchedulerOptions, ScheduledTask } from './maintenance-scheduler.js';
