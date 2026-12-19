import { Queue, UnrecoverableError, Worker, type RedisOptions } from 'bullmq';
import { loggingAlertSink, type AlertSink } from '../alerts/alerts.js';
import { runWithCorrelationId } from '../context/correlation-context.js';
import { BULL_PREFIX } from './valkey-connection.js';

// Scheduled maintenance in the worker (Milestone 0 task 10): the outbox
// relay, the audit sealer and verifier, the child-partition grant check, the
// long-transaction monitor and the idempotency purge. BullMQ job schedulers
// keep ONE schedule per task across all worker instances (each run is one
// job, taken by one instance), so adding instances never multiplies runs.
// The tasks themselves are safe to overlap (advisory locks, read-only
// checks). Job data is empty: a scheduled task takes no input from Valkey.

/** One scheduled task. Exactly one of `everyMs` and `cron` is set. */
export interface ScheduledTask {
  /** Scheduler and job name, a short lower-case code. */
  readonly name: string;
  /** Run every this many milliseconds. */
  readonly everyMs?: number;
  /** Or on this cron pattern (seconds first), in UTC. */
  readonly cron?: string;
  run(): Promise<void>;
}

const NAME = /^[a-z][a-z0-9-]{0,62}$/;

/**
 * Scheduler names removed from the code. Only these are deleted at start
 * (review S8, N-2): an instance never deletes a schedule it does not know,
 * because a newer instance in a rolling deploy may own it. Add a name here
 * when a task is retired; remove it a release later.
 */
export const RETIRED_TASKS: readonly string[] = [];

export interface MaintenanceSchedulerOptions {
  /** Default `ivu-maintenance`. */
  readonly queueName?: string;
  /** Tasks run at the same time by this instance. Default 4. */
  readonly concurrency?: number;
  readonly alert?: AlertSink;
}

/** Registers the schedules and runs the tasks. */
export class MaintenanceScheduler {
  readonly queue: Queue;
  private readonly worker: Worker;
  private readonly tasks: ReadonlyMap<string, ScheduledTask>;
  private readonly alert: AlertSink;

  constructor(
    connection: RedisOptions,
    tasks: readonly ScheduledTask[],
    options: MaintenanceSchedulerOptions = {},
  ) {
    for (const task of tasks) {
      if (!NAME.test(task.name)) throw new Error('task names are short lower-case codes');
      if ((task.everyMs === undefined) === (task.cron === undefined)) {
        throw new Error(`task ${task.name} needs exactly one of everyMs and cron`);
      }
    }
    this.tasks = new Map(tasks.map((task) => [task.name, task]));
    this.alert = options.alert ?? loggingAlertSink();
    const queueName = options.queueName ?? 'ivu-maintenance';
    this.queue = new Queue(queueName, { connection, prefix: BULL_PREFIX });
    this.worker = new Worker(queueName, (job) => this.runTask(job.name), {
      connection,
      prefix: BULL_PREFIX,
      concurrency: Math.max(1, Math.trunc(options.concurrency ?? 4)),
      autorun: false,
    });
  }

  /**
   * Creates or updates one job scheduler per task, removes only the
   * schedulers in RETIRED_TASKS, and starts processing.
   */
  async start(): Promise<void> {
    for (const task of this.tasks.values()) {
      await this.queue.upsertJobScheduler(
        task.name,
        task.everyMs !== undefined ? { every: task.everyMs } : { pattern: task.cron!, tz: 'UTC' },
        {
          name: task.name,
          data: {},
          // A job this instance does not know fails with a plain error and
          // is retried, so an instance that knows it can take it; a failed
          // run of a known task is not retried (the next run comes soon).
          opts: {
            removeOnComplete: 100,
            removeOnFail: 1_000,
            attempts: 3,
            backoff: { type: 'fixed', delay: 1_000 },
          },
        },
      );
    }
    for (const name of RETIRED_TASKS) {
      if (!this.tasks.has(name)) await this.queue.removeJobScheduler(name);
    }
    void this.worker.run();
  }

  async close(): Promise<void> {
    await this.worker.close();
    await this.queue.close();
  }

  /**
   * Runs one task now (also how scheduled jobs run). An unknown task throws,
   * so the job is retried and another instance can take it; a failing task
   * throws an UnrecoverableError, so it is not retried.
   */
  async runTask(name: string): Promise<void> {
    const task = this.tasks.get(name);
    if (task === undefined) {
      this.alert({
        source: 'jobs',
        code: 'scheduled-task-unknown',
        subject: name,
        message: 'a scheduled job has no task in this instance',
      });
      throw new Error('scheduled-task-unknown');
    }
    // A fresh correlation ID per run, so every log line of the run is linked.
    await runWithCorrelationId(undefined, async () => {
      try {
        await task.run();
      } catch (error) {
        this.alert({
          source: 'jobs',
          code: 'scheduled-task-failed',
          subject: name,
          message: `the run failed (${error instanceof Error ? error.name : 'unknown error'})`,
        });
        throw new UnrecoverableError('scheduled-task-failed');
      }
    });
  }
}
