import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import type { OperationalAlert } from '../alerts/alerts.js';
import { newTenantId, writeEvents } from '../audit/testing/audit-fixtures.js';
import { InMemoryAuditAnchor } from '../audit/testing/in-memory-anchor.js';
import { createLocalFakeSigner } from '../audit/testing/local-fake-signer.js';
import type { DatabaseClients } from '../db/index.js';
import { connect, createTestClients } from '../db/testing/test-database.js';
import { valkeyInfo } from '../jobs/testing/valkey-container.js';
import { MaintenanceScheduler } from '../jobs/maintenance-scheduler.js';
import { bullConnection } from '../jobs/valkey-connection.js';
import { InMemoryEventPublisher } from '../outbox/testing/in-memory-event-publisher.js';
import { commitFixtureEvent } from '../outbox/testing/outbox-fixtures.js';
import { maintainOutbox } from '../db/migrations/maintenance.js';
import { WorkerRuntime } from './worker-runtime.js';

// The worker's scheduled work against real PostgreSQL and Valkey
// (Milestone 0 task 10; threat model PG-7, PG-11, OBX-3; SEC-07): the
// schedules are registered in BullMQ and run from the queue, and the
// scheduled checks raise alerts. scratch_worker is used only by this file.

const DB = 'scratch_worker';

async function waitFor(check: () => boolean | Promise<boolean>, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error('timed out waiting for the condition');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

describe('worker schedules and alerts (task 10; PG-7, PG-11, SEC-07)', () => {
  let worker: DatabaseClients;
  let relay: DatabaseClients;
  let sealer: DatabaseClients;
  let migrator: pg.Client;
  let alerts: OperationalAlert[];
  let publisher: InMemoryEventPublisher;
  let clock: number;
  let runtime: WorkerRuntime;

  beforeAll(async () => {
    worker = createTestClients('app_worker', DB);
    relay = createTestClients('app_outbox_relay', DB);
    sealer = createTestClients('app_audit_sealer', DB);
    migrator = await connect('app_migrator', DB);
  });

  // One key and one anchor for the whole file: every runtime here seals the
  // same streams, as one worker deployment would.
  const { signer, verifier } = createLocalFakeSigner({ environment: 'test' });
  const anchor = new InMemoryAuditAnchor({ environment: 'test' });

  beforeEach(() => {
    alerts = [];
    publisher = new InMemoryEventPublisher();
    clock = Date.now();
    runtime = new WorkerRuntime({
      connection: bullConnection(valkeyInfo()),
      workerPool: worker.writerPool,
      relayPool: relay.writerPool,
      publisher,
      audit: {
        sealerPool: sealer.writerPool,
        clusterCode: 'cell-test',
        signer,
        signatures: verifier,
        anchor,
      },
      alert: (alert) => alerts.push(alert),
      queueName: `maintenance-${randomUUID().slice(0, 8)}`,
      schedule: { outboxRelayMs: 200 },
      now: () => new Date(clock),
    });
  });

  afterEach(async () => {
    await runtime.close();
  });

  afterAll(async () => {
    await worker.close();
    await relay.close();
    await sealer.close();
    await migrator.end();
  });

  it('registers one BullMQ schedule per task and runs the outbox relay from it', async () => {
    await runtime.start();
    const tenant = newTenantId();
    const aggregate = await commitFixtureEvent(worker, tenant);

    await waitFor(() => publisher.delivered.some((event) => event.aggregateId === aggregate));

    const schedulers = await runtime.scheduler.queue.getJobSchedulers();
    expect(schedulers.map((scheduler) => scheduler.key).sort()).toEqual([
      'audit-check-unsealed',
      'audit-seal',
      'audit-verify-all',
      'idempotency-purge',
      'long-transaction-check',
      'outbox-relay',
      'partition-grant-check',
      'partitions-ahead-check',
      'privileged-removal-expiry',
      'session-denylist-purge',
    ]);
  });

  it('raises an alert for a grant planted on a child partition (PG-7)', async () => {
    await runtime.scheduler.runTask('partition-grant-check');
    expect(alerts).toEqual([]);

    const { rows } = await migrator.query<{ child: string }>(
      `SELECT inhrelid::regclass::text AS child FROM pg_catalog.pg_inherits
        WHERE inhparent = 'core.outbox'::regclass ORDER BY 1 LIMIT 1`,
    );
    const child = rows[0]!.child;
    await migrator.query(`GRANT SELECT ON ${child} TO app_api`);
    try {
      await runtime.scheduler.runTask('partition-grant-check');
    } finally {
      await migrator.query(`REVOKE SELECT ON ${child} FROM app_api`);
    }

    expect(alerts).toEqual([
      {
        source: 'database',
        code: 'partition-grant',
        subject: child,
        message: 'app_api has SELECT on a child partition',
      },
    ]);
  });

  it('alerts when old outbox partitions are not dropped, and stops once maintenance runs (R2-D3)', async () => {
    // The scratch copy was migrated without maintenance: its oldest
    // partitions are far past the keep period.
    await runtime.scheduler.runTask('partitions-ahead-check');
    expect(alerts.map((alert) => alert.code)).toContain('outbox-partitions-not-dropped');

    const result = await maintainOutbox(migrator);
    expect(result).toMatchObject({ ran: true, skipped: 0, lockBusy: false });
    expect(result.dropped).toBeGreaterThan(0);
    alerts.length = 0;
    await runtime.scheduler.runTask('partitions-ahead-check');
    expect(alerts).toEqual([]);
  });

  it('raises an alert for a transaction open longer than 5 minutes (PG-11), without pg_monitor', async () => {
    const holder = await connect('app_worker', DB);
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT pg_catalog.pg_current_xact_id()');

      await runtime.scheduler.runTask('long-transaction-check');
      clock += 4 * 60_000;
      await runtime.scheduler.runTask('long-transaction-check');
      expect(alerts).toEqual([]);

      clock += 61_000;
      await runtime.scheduler.runTask('long-transaction-check');
      expect(alerts.map((alert) => [alert.source, alert.code])).toEqual([
        ['database', 'long-transaction'],
      ]);
      // Not repeated on every check while the same transaction stays open.
      clock += 60_000;
      await runtime.scheduler.runTask('long-transaction-check');
      expect(alerts).toHaveLength(1);
    } finally {
      await holder.query('ROLLBACK');
      await holder.end();
    }
    clock += 10 * 60_000;
    await runtime.scheduler.runTask('long-transaction-check');
    expect(alerts).toHaveLength(1);
  });

  it('seals the audit log and verifies the chain as scheduled tasks (SEC-07)', async () => {
    const tenant = newTenantId();
    await writeEvents(worker, tenant, 3);

    await runtime.scheduler.runTask('audit-seal');
    await runtime.scheduler.runTask('audit-check-unsealed');
    await runtime.scheduler.runTask('audit-verify-all');

    const { rows } = await sealer.writerPool.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM audit.chain_entries WHERE tenant_id = $1::uuid',
      [tenant],
    );
    expect(rows[0]!.n).toBe(3);
    const { rows: runs } = await sealer.writerPool.query<{ scope: string; result: string }>(
      `SELECT scope, result FROM audit.verifications ORDER BY created_at DESC LIMIT 2`,
    );
    expect(runs.map((run) => run.result)).toEqual(['pass', 'pass']);
    expect(alerts.filter((alert) => alert.source === 'audit')).toEqual([]);
  });

  it('never removes a schedule it does not know (S8, N-2)', async () => {
    const queueName = `maintenance-${randomUUID().slice(0, 8)}`;
    const other = new MaintenanceScheduler(
      bullConnection(valkeyInfo()),
      [{ name: 'newer-task', everyMs: 60_000, run: async () => undefined }],
      { queueName, alert: (alert) => alerts.push(alert) },
    );
    const mine = new MaintenanceScheduler(
      bullConnection(valkeyInfo()),
      [{ name: 'older-task', everyMs: 60_000, run: async () => undefined }],
      { queueName, alert: (alert) => alerts.push(alert) },
    );
    try {
      await other.start();
      await mine.start();
      const keys = (await mine.queue.getJobSchedulers()).map((scheduler) => scheduler.key).sort();
      expect(keys).toEqual(['newer-task', 'older-task']);
    } finally {
      await mine.close();
      await other.close();
    }
  });

  it('reports a failing task as an alert and keeps the schedule', async () => {
    const failing = new MaintenanceScheduler(
      bullConnection(valkeyInfo()),
      [
        {
          name: 'always-fails',
          everyMs: 60_000,
          run: async () => {
            throw new TypeError('example failure');
          },
        },
      ],
      {
        queueName: `maintenance-${randomUUID().slice(0, 8)}`,
        alert: (alert) => alerts.push(alert),
      },
    );
    try {
      await expect(failing.runTask('always-fails')).rejects.toThrow('scheduled-task-failed');
      await expect(failing.runTask('no-such-task')).rejects.toThrow('scheduled-task-unknown');
    } finally {
      await failing.close();
    }
    expect(alerts).toEqual([
      {
        source: 'jobs',
        code: 'scheduled-task-failed',
        subject: 'always-fails',
        message: 'the run failed (TypeError)',
      },
      {
        source: 'jobs',
        code: 'scheduled-task-unknown',
        subject: 'no-such-task',
        message: 'a scheduled job has no task in this instance',
      },
    ]);
  });
});
