import { UnrecoverableError, Worker, type Job, type RedisOptions } from 'bullmq';
import * as z from 'zod';
import { loggingAlertSink, type AlertSink, type OperationalAlert } from '../alerts/alerts.js';
import { runWithCorrelationId } from '../context/correlation-context.js';
import { databaseRole } from '../db/database-role.js';
import {
  withTransactionContext,
  type ContextDatabase,
  type ContextTransaction,
} from '../db/index.js';
import type { TenantJobData, TenantJobQueue } from './tenant-job-queue.js';
import { BULL_PREFIX } from './valkey-connection.js';

// The worker side of tenant jobs (database design D17; threat model VK-2,
// PG-4, OBX-6; Milestone 0 task 10). For every job, as app_worker:
//
// 1. the job data must be exactly { tenantId, sourceId, correlationId }, all
//    UUIDs; anything else is refused (jobs carry IDs only);
// 2. one transaction is opened whose tenant scope is ONLY the job's tenant
//    (never scope_all, never empty: D17);
// 3. the handler re-reads the source row by id under RLS; a row that is not
//    visible in that scope, or whose tenant differs from the job's, refuses
//    the job without retry and raises an alert (`job-tenant-mismatch`). So a
//    forged or stale job can never make the worker act on another tenant's
//    data: what the worker does is decided by the row, not by the job;
// 4. only then the handler acts, in the same transaction;
// 5. a handler whose work opens its own transactions does it in
//    afterCommit(), after the job's transaction has ended (task 13 R3-S1).

const jobDataSchema = z.strictObject({
  tenantId: z.uuid(),
  sourceId: z.uuid(),
  correlationId: z.uuid(),
});

/** A source row as the handler loaded it: it must name its own tenant. */
export interface TenantSourceRow {
  readonly tenantId: string;
}

/** Handles one job name. */
export interface TenantJobHandler<Row extends TenantSourceRow = TenantSourceRow> {
  /** The BullMQ job name it handles. */
  readonly jobName: string;
  /**
   * Reads the source row by id in `tx`, whose RLS scope is the job's tenant
   * only. Returns null when the row is not visible.
   */
  load(tx: ContextTransaction, sourceId: string): Promise<Row | null>;
  /** Acts on the verified row, in the same transaction. */
  handle(tx: ContextTransaction, row: Row, job: TenantJobData): Promise<void>;
  /**
   * Optional work after the job's transaction has committed and returned
   * its pool connection, for a handler whose work opens transactions of its
   * own (task 13 review R3-S1): it never runs while the job still holds a
   * connection, so concurrent jobs cannot exhaust the pool. It acts only on
   * the row verified above; a failure fails the job (retried).
   */
  afterCommit?(row: Row, job: TenantJobData): Promise<void>;
}

export interface TenantJobWorkerOptions {
  /** Jobs processed at the same time by this instance. Default 4. */
  readonly concurrency?: number;
  readonly alert?: AlertSink;
  /**
   * Alert code per job name for a job whose retries are all used up
   * (task 14 review D2, S1); other job names use `job-exhausted`.
   */
  readonly exhaustedAlertCodes?: Readonly<Record<string, ExhaustedAlertCode>>;
}

/**
 * The alert code of an exhausted job: fixed, or chosen from the last error
 * (an offboarding that failed before or after its database step, R2-S2).
 */
export type ExhaustedAlertCode = string | ((error: unknown) => string);

/** The job fields the exhaustion check reads. */
export interface FinishedJob {
  readonly name: string;
  readonly data: unknown;
  readonly attemptsMade: number;
  readonly opts: { readonly attempts?: number };
}

/**
 * The alert for a job that failed for the last time after using all its
 * retries, or undefined (a job that will be retried, or one refused on
 * purpose with UnrecoverableError, which has its own alert). Job name and
 * source id only (task 14 review D2, S1).
 */
export function exhaustedJobAlert(
  queueName: string,
  job: FinishedJob,
  error: unknown,
  codes: Readonly<Record<string, ExhaustedAlertCode>> = {},
): OperationalAlert | undefined {
  if (error instanceof UnrecoverableError) return undefined;
  if (job.attemptsMade < (job.opts.attempts ?? 1)) return undefined;
  const parsed = jobDataSchema.safeParse(job.data);
  const source = parsed.success ? parsed.data.sourceId : 'invalid-data';
  const code = codes[job.name] ?? 'job-exhausted';
  return {
    source: 'jobs',
    code: typeof code === 'function' ? code(error) : code,
    subject: `${queueName}/${job.name}/${source}`,
    message: `a job failed after all its retries (${error instanceof Error ? error.name : 'unknown error'})`,
  };
}

/** Codes of refused jobs; refused jobs are never retried. */
export type RefusedJobCode = 'job-data-invalid' | 'job-handler-unknown' | 'job-tenant-mismatch';

/** Processes a TenantJobQueue with re-validation under RLS. */
export class TenantJobWorker {
  readonly worker: Worker<TenantJobData>;
  private readonly handlers: ReadonlyMap<string, TenantJobHandler<TenantSourceRow>>;
  private readonly alert: AlertSink;

  constructor(
    private readonly queue: TenantJobQueue,
    connection: RedisOptions,
    private readonly db: ContextDatabase,
    handlers: readonly TenantJobHandler<TenantSourceRow>[],
    options: TenantJobWorkerOptions = {},
  ) {
    // Tenant jobs run on the worker's own login (D17), never on a role with
    // wider policies such as the relay or the HQ pool.
    if (databaseRole(db) !== 'app_worker') {
      throw new Error('tenant jobs run only on the app_worker database clients (D17)');
    }
    this.handlers = new Map(handlers.map((handler) => [handler.jobName, handler]));
    this.alert = options.alert ?? loggingAlertSink();
    this.worker = new Worker<TenantJobData>(queue.name, (job) => this.process(job), {
      connection,
      prefix: BULL_PREFIX,
      concurrency: Math.max(1, Math.trunc(options.concurrency ?? 4)),
      autorun: false,
    });
    this.worker.on('completed', (job) => {
      void this.release(job);
    });
    const exhaustedCodes = options.exhaustedAlertCodes ?? {};
    this.worker.on('failed', (job, error) => {
      if (job !== undefined) {
        const alert = exhaustedJobAlert(queue.name, job, error, exhaustedCodes);
        if (alert !== undefined) this.alert(alert);
      }
      // A job that will be retried stays pending for fairness.
      if (
        job !== undefined &&
        (error instanceof UnrecoverableError || job.attemptsMade >= (job.opts.attempts ?? 1))
      ) {
        void this.release(job);
      }
    });
  }

  /** Starts processing (resolves when the worker stops). */
  run(): Promise<void> {
    return this.worker.run();
  }

  async close(): Promise<void> {
    await this.worker.close();
  }

  private async release(job: Job<TenantJobData>): Promise<void> {
    const parsed = jobDataSchema.safeParse(job.data);
    if (parsed.success && job.id !== undefined) {
      await this.queue.release(parsed.data.tenantId, job.id).catch(() => {
        // reconcile() repairs the count later (R2-D1); say that it drifted.
        this.alert({
          source: 'jobs',
          code: 'fairness-release-failed',
          subject: this.queue.name,
          message: 'a finished job was not removed from its tenant count',
        });
      });
    }
  }

  private refuse(code: RefusedJobCode, job: Job, message: string): never {
    this.alert({ source: 'jobs', code, subject: `${this.queue.name}/${job.id ?? '?'}`, message });
    throw new UnrecoverableError(code);
  }

  private async process(job: Job<TenantJobData>): Promise<void> {
    const parsed = jobDataSchema.safeParse(job.data);
    if (!parsed.success) {
      return this.refuse(
        'job-data-invalid',
        job,
        'job data must be exactly the tenant, source and correlation IDs',
      );
    }
    const data = parsed.data;
    // The round of this job is now being served (fairness, tenant-job-queue.ts).
    await this.queue.started(job.priority ?? job.opts.priority ?? 0);
    const handler = this.handlers.get(job.name);
    if (handler === undefined) {
      return this.refuse('job-handler-unknown', job, `no handler for job name ${job.name}`);
    }
    await runWithCorrelationId(data.correlationId, async () => {
      const row = await withTransactionContext(
        this.db,
        { tenantIds: [data.tenantId], personId: null, scopeAll: false },
        async (tx) => {
          const loaded = await handler.load(tx, data.sourceId);
          if (loaded === null || loaded.tenantId !== data.tenantId) {
            this.refuse(
              'job-tenant-mismatch',
              job,
              'the source row is not visible in the job tenant; the job is refused',
            );
          }
          await handler.handle(tx, loaded, data);
          return loaded;
        },
      );
      // After the commit: the job's connection is back in the pool (R3-S1).
      await handler.afterCommit?.(row, data);
    });
  }
}
