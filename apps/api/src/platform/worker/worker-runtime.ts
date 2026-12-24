import type { RedisOptions } from 'bullmq';
import type pg from 'pg';
import { loggingAlertSink, type AlertSink } from '../alerts/alerts.js';
import type { AuditAnchor } from '../audit/anchoring/audit-anchor.js';
import { AuditSealer, type AuditAlert } from '../audit/sealing/sealer.js';
import { AuditVerifier } from '../audit/sealing/verifier.js';
import type { AuditSignatureVerifier, AuditSigner } from '../audit/signing/audit-signer.js';
import { expirePrivilegedRemovals } from '../auth/privileged-removal-expiry.js';
import { purgeExpiredSessionRevocations } from '../auth/session-retention.js';
import { purgeExpiredIdempotencyKeys } from '../idempotency/retention.js';
import { MaintenanceScheduler, type ScheduledTask } from '../jobs/maintenance-scheduler.js';
import type { DomainEventConsumer } from '../jobs/domain-event-consumer.js';
import type { TenantJobQueue } from '../jobs/tenant-job-queue.js';
import type { TenantJobWorker } from '../jobs/tenant-job-worker.js';
import type { AuthzTupleSync } from '../authz/sync/authz-tuple-sync.js';
import {
  alertOnChildPartitionGrants,
  alertOnPartitionShortfall,
  alertOnStaleOutboxPartitions,
} from '../monitoring/database-alerts.js';
import { HorizonMonitor } from '../monitoring/horizon-monitor.js';
import type { EventPublisher } from '../outbox/relay/event-publisher.js';
import { OutboxRelay } from '../outbox/relay/outbox-relay.js';

// What the worker process runs on a schedule (Milestone 0 task 10; database
// design D3, D10, D12, D13; threat model PG-7, PG-11, OBX-3, OBX-6, SEC-07).
// Each task runs on the login role its work needs (D17):
//
//   outbox-relay             app_outbox_relay  every second
//   audit-seal               app_audit_sealer  every 30 s   (D12: 30-60 s)
//   audit-check-unsealed     app_audit_sealer  every 5 min
//   audit-verify-all         app_audit_sealer  daily 03:00 UTC
//   partition-grant-check    app_worker        hourly       (PG-7)
//   partitions-ahead-check   app_worker        hourly       (D10; also old outbox
//                                                          partitions not dropped)
//   long-transaction-check   app_worker        every minute (PG-11)
//   idempotency-purge        app_worker        every 15 min (OBX-6)
//   session-denylist-purge   app_worker        every 15 min (IDN-4, task 14)
//   fairness-reconcile       Valkey only       every 5 min  (R2-D1; only with tenant queues)
//   authz-drift-check        app_worker        hourly       (D16; with the OpenFGA sync)
//   dead-letter-check        SQS only          every 5 min  (R2-D2; with the event consumer)
//   module tasks             as each declares  (module-jobs.ts; from Milestone 1 task 7 the
//                                              notifications delivery-key purge)
//
// With the event consumer (task 13) the runtime also polls the domain-events
// queue in its own loop and runs the tenant job workers (the OpenFGA tuple
// sync, and from task 14 the identity jobs: MFA enrolment, login-policy
// sync and offboarding).
//
// The audit tasks run only when a signer and an anchor are given: in
// development the worker module passes the local fake signer and the
// in-memory anchor (decision log 2026-12-19); elsewhere they wait for the
// KMS signer and the S3 Object Lock anchor (Milestone 1 task 13).

/** How often each task runs; tests shorten these. */
export interface WorkerSchedule {
  readonly outboxRelayMs: number;
  readonly auditSealMs: number;
  readonly auditCheckUnsealedMs: number;
  readonly auditVerifyAllCron: string;
  readonly partitionGrantCheckMs: number;
  readonly partitionsAheadCheckMs: number;
  readonly longTransactionCheckMs: number;
  readonly idempotencyPurgeMs: number;
  readonly sessionDenylistPurgeMs: number;
  /** The expiry sweep of removal requests of HQ privileged holders (Milestone 1 task 4). */
  readonly privilegedRemovalExpiryMs: number;
  readonly authzDriftCheckMs: number;
  readonly deadLetterCheckMs: number;
}

export const DEFAULT_WORKER_SCHEDULE: WorkerSchedule = {
  outboxRelayMs: 1_000,
  auditSealMs: 30_000,
  auditCheckUnsealedMs: 300_000,
  auditVerifyAllCron: '0 0 3 * * *',
  partitionGrantCheckMs: 3_600_000,
  partitionsAheadCheckMs: 3_600_000,
  longTransactionCheckMs: 60_000,
  idempotencyPurgeMs: 900_000,
  sessionDenylistPurgeMs: 900_000,
  privilegedRemovalExpiryMs: 300_000,
  authzDriftCheckMs: 3_600_000,
  deadLetterCheckMs: 300_000,
};

/** Audit sealing inputs; all four come together or not at all. */
export interface WorkerAuditDependencies {
  /** Pool logged in as app_audit_sealer. */
  readonly sealerPool: pg.Pool;
  readonly clusterCode: string;
  readonly signer: AuditSigner;
  readonly signatures: AuditSignatureVerifier;
  readonly anchor: AuditAnchor;
}

export interface WorkerRuntimeDependencies {
  readonly connection: RedisOptions;
  /** Pool logged in as app_worker. */
  readonly workerPool: pg.Pool;
  /** Pool logged in as app_outbox_relay. */
  readonly relayPool: pg.Pool;
  readonly publisher: EventPublisher;
  readonly audit?: WorkerAuditDependencies;
  readonly alert?: AlertSink;
  readonly schedule?: Partial<WorkerSchedule>;
  /** The long-transaction threshold; default 5 minutes (PG-11). */
  readonly longTransactionThresholdMs?: number;
  readonly queueName?: string;
  /** Tenant job queues whose fairness counters are reconciled every 5 minutes (R2-D1). */
  readonly tenantQueues?: readonly TenantJobQueue[];
  /** Injected clock for the monitors. */
  readonly now?: () => Date;
  /** The OpenFGA tuple sync: its hourly drift check is scheduled (D16, task 13). */
  readonly authzSync?: AuthzTupleSync;
  /** Domain events: the consumer loop, the tenant job workers and the dead-letter check. */
  readonly events?: WorkerEventDependencies;
  /**
   * Scheduled maintenance that business modules bring (module-jobs.ts,
   * Milestone 1 task 7), for example the delivery-key purge.
   */
  readonly moduleTasks?: readonly ScheduledTask[];
}

/** The event side of the worker (task 13). */
export interface WorkerEventDependencies {
  readonly consumer: Pick<DomainEventConsumer, 'pollOnce'>;
  readonly workers: readonly Pick<TenantJobWorker, 'run' | 'close'>[];
  /** Raises `events-dead-lettered` when the dead-letter queue holds messages. */
  readonly checkDeadLetters: () => Promise<void>;
}

/** The relay cursor name of the SNS relay of core.outbox. */
export const CORE_OUTBOX_RELAY_NAME = 'core-sns';

function auditAlert(alert: AlertSink): (event: AuditAlert) => void {
  return (event) => {
    const subject = event.tenantId ?? event.eventId;
    alert({
      source: 'audit',
      code: event.code,
      ...(subject === undefined ? {} : { subject }),
      message: event.message,
    });
  };
}

/** The purges of expired idempotency keys, session revocations and removal requests. */
function purgeTasks(
  deps: WorkerRuntimeDependencies,
  alert: AlertSink,
  schedule: typeof DEFAULT_WORKER_SCHEDULE,
): ScheduledTask[] {
  return [
    {
      name: 'idempotency-purge',
      everyMs: schedule.idempotencyPurgeMs,
      run: async () => {
        await purgeExpiredIdempotencyKeys(deps.workerPool);
      },
    },
    {
      name: 'session-denylist-purge',
      everyMs: schedule.sessionDenylistPurgeMs,
      run: async () => {
        await purgeExpiredSessionRevocations(deps.workerPool);
      },
    },
    {
      name: 'privileged-removal-expiry',
      everyMs: schedule.privilegedRemovalExpiryMs,
      run: async () => {
        await expirePrivilegedRemovals(deps.workerPool, alert);
      },
    },
  ];
}

/** The tasks every worker runs: the outbox relay and the database checks and purges. */
function coreTasks(
  deps: WorkerRuntimeDependencies,
  alert: AlertSink,
  schedule: typeof DEFAULT_WORKER_SCHEDULE,
  now: () => Date,
): ScheduledTask[] {
  const relay = new OutboxRelay(deps.relayPool, {
    relayName: CORE_OUTBOX_RELAY_NAME,
    publisher: deps.publisher,
    alert,
    now,
  });
  const horizon = new HorizonMonitor(deps.workerPool, {
    ...(deps.longTransactionThresholdMs === undefined
      ? {}
      : { thresholdMs: deps.longTransactionThresholdMs }),
    alert,
    now,
  });
  return [
    {
      name: 'outbox-relay',
      everyMs: schedule.outboxRelayMs,
      run: async () => {
        await relay.relayOnce();
      },
    },
    {
      name: 'partition-grant-check',
      everyMs: schedule.partitionGrantCheckMs,
      run: async () => {
        await alertOnChildPartitionGrants(deps.workerPool, alert);
      },
    },
    {
      name: 'partitions-ahead-check',
      everyMs: schedule.partitionsAheadCheckMs,
      run: async () => {
        await alertOnPartitionShortfall(deps.workerPool, alert, now());
        await alertOnStaleOutboxPartitions(deps.workerPool, alert, now());
      },
    },
    {
      name: 'long-transaction-check',
      everyMs: schedule.longTransactionCheckMs,
      run: async () => {
        await horizon.check();
      },
    },
    ...purgeTasks(deps, alert, schedule),
  ];
}

/** The tasks of the optional parts: queue fairness, the OpenFGA drift check, dead letters. */
function optionalTasks(
  deps: WorkerRuntimeDependencies,
  alert: AlertSink,
  schedule: typeof DEFAULT_WORKER_SCHEDULE,
): ScheduledTask[] {
  const tasks: ScheduledTask[] = [];
  // Every tenant job queue (the OpenFGA sync queue since task 13) is passed
  // in tenantQueues, so its fairness counters are reconciled (R2-D1, R3-4).
  if (deps.tenantQueues !== undefined && deps.tenantQueues.length > 0) {
    const queues = deps.tenantQueues;
    tasks.push({
      name: 'fairness-reconcile',
      everyMs: 300_000,
      run: async () => {
        for (const queue of queues) await queue.reconcile(alert);
      },
    });
  }
  if (deps.authzSync !== undefined) {
    const sync = deps.authzSync;
    tasks.push({
      name: 'authz-drift-check',
      everyMs: schedule.authzDriftCheckMs,
      run: async () => {
        // Records its own run and alerts on drift or failure (D16).
        await sync.checkDrift();
      },
    });
  }
  if (deps.events !== undefined) {
    const events = deps.events;
    tasks.push({
      name: 'dead-letter-check',
      everyMs: schedule.deadLetterCheckMs,
      run: async () => {
        await events.checkDeadLetters();
      },
    });
  }
  return tasks;
}

/** The audit seal and verification tasks, when the worker seals the audit log. */
function auditTasks(
  deps: WorkerRuntimeDependencies,
  alert: AlertSink,
  schedule: typeof DEFAULT_WORKER_SCHEDULE,
): ScheduledTask[] {
  const tasks: ScheduledTask[] = [];
  if (deps.audit !== undefined) {
    const sealer = new AuditSealer(deps.audit.sealerPool, {
      clusterCode: deps.audit.clusterCode,
      signer: deps.audit.signer,
      anchor: deps.audit.anchor,
      alert: auditAlert(alert),
    });
    const verifier = new AuditVerifier(deps.audit.sealerPool, {
      clusterCode: deps.audit.clusterCode,
      signatures: deps.audit.signatures,
      anchor: deps.audit.anchor,
      alert: auditAlert(alert),
    });
    tasks.push(
      {
        name: 'audit-seal',
        everyMs: schedule.auditSealMs,
        run: async () => {
          await sealer.sealOnce();
        },
      },
      {
        name: 'audit-check-unsealed',
        everyMs: schedule.auditCheckUnsealedMs,
        run: async () => {
          await verifier.checkUnsealed();
        },
      },
      {
        name: 'audit-verify-all',
        cron: schedule.auditVerifyAllCron,
        run: async () => {
          await verifier.verifyAll();
        },
      },
    );
  }
  return tasks;
}

/** The scheduled tasks for the given dependencies. */
export function buildWorkerTasks(deps: WorkerRuntimeDependencies): ScheduledTask[] {
  const alert = deps.alert ?? loggingAlertSink();
  const schedule = { ...DEFAULT_WORKER_SCHEDULE, ...deps.schedule };
  const now = deps.now ?? (() => new Date());
  return [
    ...coreTasks(deps, alert, schedule, now),
    ...optionalTasks(deps, alert, schedule),
    ...(deps.moduleTasks ?? []),
    ...auditTasks(deps, alert, schedule),
  ];
}

/** Pause of the event loop after an unexpected error. */
const EVENT_LOOP_ERROR_PAUSE_MS = 5_000;

/** The worker's scheduled work and event loop, started and stopped as one unit. */
export class WorkerRuntime {
  readonly scheduler: MaintenanceScheduler;
  readonly tasks: readonly ScheduledTask[];
  private readonly alert: AlertSink;
  private running = false;
  private eventLoop: Promise<void> | undefined;
  private wake: (() => void) | undefined;

  constructor(private readonly deps: WorkerRuntimeDependencies) {
    this.tasks = buildWorkerTasks(deps);
    this.alert = deps.alert ?? loggingAlertSink();
    this.scheduler = new MaintenanceScheduler(deps.connection, this.tasks, {
      ...(deps.queueName === undefined ? {} : { queueName: deps.queueName }),
      alert: this.alert,
    });
  }

  async start(): Promise<void> {
    await this.scheduler.start();
    const events = this.deps.events;
    if (events === undefined) return;
    this.running = true;
    for (const worker of events.workers) {
      void worker.run().catch((error: unknown) => {
        this.alert({
          source: 'jobs',
          code: 'job-worker-stopped',
          message: `a tenant job worker stopped (${error instanceof Error ? error.name : 'unknown error'})`,
        });
      });
    }
    this.eventLoop = this.pollEvents(events);
  }

  /**
   * Polls the domain-events queue until close(). The consumer long-polls
   * and pauses itself when the queue backend fails; an unexpected error is
   * alerted and the loop waits before the next poll.
   */
  private async pollEvents(events: WorkerEventDependencies): Promise<void> {
    while (this.running) {
      let pauseMs = 0;
      try {
        const result = await events.consumer.pollOnce();
        if (result.paused) pauseMs = 1_000;
      } catch (error) {
        this.alert({
          source: 'events',
          code: 'event-poll-failed',
          message: `polling domain events failed (${error instanceof Error ? error.name : 'unknown error'})`,
        });
        pauseMs = EVENT_LOOP_ERROR_PAUSE_MS;
      }
      if (pauseMs > 0 && this.running) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, pauseMs);
          this.wake = () => {
            clearTimeout(timer);
            resolve();
          };
        });
        this.wake = undefined;
      }
    }
  }

  async close(): Promise<void> {
    this.running = false;
    this.wake?.();
    await this.eventLoop;
    await Promise.all((this.deps.events?.workers ?? []).map((worker) => worker.close()));
    await this.scheduler.close();
  }
}
