import type pg from 'pg';
import type { AlertSink } from '../alerts/alerts.js';
import type { ContextDatabase } from '../db/context/transaction-context.js';
import type { ConsumerQueue, EventSubscription } from '../jobs/domain-event-consumer.js';
import type { ScheduledTask } from '../jobs/maintenance-scheduler.js';
import type {
  ExhaustedAlertCode,
  TenantJobHandler,
  TenantSourceRow,
} from '../jobs/tenant-job-worker.js';

// Tenant jobs that a business module brings to the worker process (ADR-009;
// Milestone 1 task 7). platform/ never imports modules/, so the app shell
// (src/worker.ts) builds each module's job set and hands it to
// WorkerModule.forRoot(); the worker gives every set its own tenant job
// queue (tenant-fair, threat model API-7, VK-2), adds its subscriptions to
// the domain-event consumer, runs its handlers as app_worker and schedules
// its maintenance tasks. Handlers follow the TenantJobWorker rules: re-read
// the source row under RLS in the job's tenant, work that opens its own
// transactions in afterCommit.

/** What the worker gives a module to build its jobs with. */
export interface ModuleJobContext {
  /** The app_worker writer: tenant jobs and module transactions (D17). */
  readonly db: ContextDatabase;
  /** The app_worker pool, for scheduled tasks that call definer functions. */
  readonly pool: pg.Pool;
  readonly alert: AlertSink;
}

/** A module's built jobs. */
export interface ModuleJobs {
  readonly handlers: readonly TenantJobHandler<TenantSourceRow>[];
  /** The events that start this module's jobs, queued on `queue`. */
  subscriptions(queue: ConsumerQueue): readonly EventSubscription[];
  /** Scheduled maintenance of the module (names unique across the worker). */
  readonly scheduledTasks?: readonly ScheduledTask[];
  /** Alert code per job name for a job whose retries are all used up. */
  readonly exhaustedAlertCodes?: Readonly<Record<string, ExhaustedAlertCode>>;
}

/** One module's job set, on its own tenant job queue. */
export interface ModuleJobSet {
  /** The queue name, a short lower-case code unique in the worker. */
  readonly queueName: string;
  /** Attempts of each job (the first run and its retries); default 5. */
  readonly attempts?: number;
  /** Jobs processed at the same time by one worker instance; default 4. */
  readonly concurrency?: number;
  build(context: ModuleJobContext): ModuleJobs;
}
