import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type pg from 'pg';
import type { OperationalAlert } from '../alerts/alerts.js';
import { newTenantId } from '../audit/testing/audit-fixtures.js';
import type { DatabaseClients } from '../db/index.js';
import { connect, createTestClients } from '../db/testing/test-database.js';
import type { OutboxEnvelope } from '../outbox/relay/event-publisher.js';
import {
  DomainEventConsumer,
  type ConsumerQueue,
  type EventSource,
  type ReceivedMessage,
} from './domain-event-consumer.js';
import { REBASE_ROUND, TenantJobQueue, TenantQueueFullError } from './tenant-job-queue.js';
import { TenantJobWorker, type TenantJobHandler } from './tenant-job-worker.js';
import { valkeyInfo } from './testing/valkey-container.js';
import { bullConnection } from './valkey-connection.js';

// Tenant jobs on BullMQ against real Valkey (as the `worker` ACL user) and
// real PostgreSQL (threat model API-7, VK-2, OBX-4; Milestone 0 task 10).
// scratch_jobs holds a fixture source table that app_worker reads under RLS.

const DB = 'scratch_jobs';
const JOB = 'fixture-handle';

async function waitFor(check: () => boolean | Promise<boolean>, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error('timed out waiting for the condition');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

class FakeEventSource implements EventSource {
  readonly pending: ReceivedMessage[] = [];
  readonly acknowledged: string[] = [];
  readonly requeued: { handle: string; delaySeconds: number; deferrals: number }[] = [];
  receives = 0;
  failRequeue = false;

  deliver(body: string, deferrals = 0): void {
    this.pending.push({ handle: randomUUID(), body, deferrals });
  }

  readonly receiveSizes: number[] = [];
  readonly hidden: { handles: string[]; seconds: number }[] = [];

  async receive(maxMessages = 10): Promise<readonly ReceivedMessage[]> {
    this.receives += 1;
    this.receiveSizes.push(maxMessages);
    return this.pending.splice(0, maxMessages);
  }

  failHide = false;

  async hide(handles: readonly string[], seconds: number): Promise<void> {
    if (this.failHide) throw new Error('fake hide failed');
    this.hidden.push({ handles: [...handles], seconds });
  }

  async acknowledge(handles: readonly string[]): Promise<void> {
    this.acknowledged.push(...handles);
  }

  async requeue(message: ReceivedMessage, delaySeconds: number, deferrals: number): Promise<void> {
    if (this.failRequeue) throw new Error('fake send failed');
    this.requeued.push({ handle: message.handle, delaySeconds, deferrals });
  }
}

/**
 * A fake SQS queue with visibility timeouts and receive counts on an injected
 * clock, to prove the P5-1 bound on receives during a backend outage.
 */
class VisibilityFakeSource implements EventSource {
  readonly messages = new Map<string, { body: string; visibleAt: number; receiveCount: number }>();
  readonly receiveSizes: number[] = [];
  readonly acknowledged: string[] = [];

  constructor(private readonly now: () => number) {}

  deliver(body: string): void {
    this.messages.set(randomUUID(), { body, visibleAt: 0, receiveCount: 0 });
  }

  async receive(maxMessages = 10): Promise<readonly ReceivedMessage[]> {
    this.receiveSizes.push(maxMessages);
    const out: ReceivedMessage[] = [];
    for (const [handle, message] of this.messages) {
      if (out.length >= maxMessages) break;
      if (message.visibleAt > this.now()) continue;
      message.receiveCount += 1;
      message.visibleAt = this.now() + 60_000;
      out.push({ handle, body: message.body, deferrals: 0 });
    }
    return out;
  }

  async hide(handles: readonly string[], seconds: number): Promise<void> {
    for (const handle of handles) {
      const message = this.messages.get(handle);
      if (message !== undefined) message.visibleAt = this.now() + seconds * 1000;
    }
  }

  async acknowledge(handles: readonly string[]): Promise<void> {
    this.acknowledged.push(...handles);
    for (const handle of handles) this.messages.delete(handle);
  }

  async requeue(): Promise<void> {
    throw new Error('not used here');
  }
}

function envelope(tenantId: string, aggregateId: string): OutboxEnvelope {
  return {
    id: randomUUID(),
    tenantId,
    eventType: 'core.tenant.created',
    schemaVersion: 1,
    aggregateType: 'core.tenant',
    aggregateId,
    actorType: 'system',
    actorId: null,
    correlationId: null,
    payload: { tenant_id: aggregateId, parent_tenant_id: tenantId, tenant_type: 'country' },
    occurredAt: new Date().toISOString(),
  };
}

describe('tenant jobs on BullMQ (API-7, VK-2, OBX-4)', () => {
  let worker: DatabaseClients;
  let migrator: pg.Client;
  const connection = () => bullConnection(valkeyInfo());
  const handled: { tenantId: string; sourceId: string }[] = [];
  const closers: (() => Promise<void>)[] = [];
  /** Called after each handled job; tests use it to keep jobs arriving. */
  let afterHandle: (job: { tenantId: string; sourceId: string }) => Promise<void> = async () =>
    undefined;

  const handler: TenantJobHandler = {
    jobName: JOB,
    async load(tx, sourceId) {
      const result = await tx.execute<{ tenant_id: string }>(
        sql`SELECT tenant_id::text FROM core.fixture_job_sources WHERE id = ${sourceId}::uuid`,
      );
      const row = result.rows[0];
      return row === undefined ? null : { tenantId: row.tenant_id };
    },
    async handle(_tx, _row, job) {
      handled.push({ tenantId: job.tenantId, sourceId: job.sourceId });
      await afterHandle(job);
    },
  };

  function queue(options: ConstructorParameters<typeof TenantJobQueue>[2] = {}): TenantJobQueue {
    const created = new TenantJobQueue(`test-${randomUUID().slice(0, 8)}`, connection(), options);
    closers.push(() => created.close());
    return created;
  }

  function start(target: TenantJobQueue, alerts: OperationalAlert[] = []): TenantJobWorker {
    const created = new TenantJobWorker(target, connection(), worker.writer, [handler], {
      concurrency: 1,
      alert: (alert) => alerts.push(alert),
    });
    closers.push(() => created.close());
    void created.run();
    return created;
  }

  async function source(tenantId: string): Promise<string> {
    const id = randomUUID();
    await migrator.query('INSERT INTO core.fixture_job_sources (tenant_id, id) VALUES ($1, $2)', [
      tenantId,
      id,
    ]);
    return id;
  }

  beforeAll(async () => {
    migrator = await connect('app_migrator', DB);
    // A tenant-owned fixture table (template rules: RLS, FORCE, per-command
    // policy for app_worker in its tenant scope). The owner inserts the
    // fixtures through its own test-only policy.
    await migrator.query(`
      CREATE TABLE core.fixture_job_sources (tenant_id uuid NOT NULL, id uuid NOT NULL,
                                             PRIMARY KEY (tenant_id, id));
      ALTER TABLE core.fixture_job_sources ENABLE ROW LEVEL SECURITY;
      ALTER TABLE core.fixture_job_sources FORCE ROW LEVEL SECURITY;
      CREATE POLICY fixture_select ON core.fixture_job_sources FOR SELECT TO app_worker
        USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
      CREATE POLICY fixture_owner_insert ON core.fixture_job_sources FOR INSERT TO app_migrator
        WITH CHECK (true);
      GRANT SELECT ON core.fixture_job_sources TO app_worker;`);
    worker = createTestClients('app_worker', DB);
  });

  afterEach(async () => {
    for (const close of closers.splice(0)) await close();
    handled.length = 0;
    afterHandle = async () => undefined;
  });

  afterAll(async () => {
    await worker.close();
    await migrator.end();
  });

  it('runs a job on its source row, read under RLS in the job tenant only', async () => {
    const tenant = newTenantId();
    const id = await source(tenant);
    const target = queue();
    start(target);

    await target.add(JOB, { tenantId: tenant, sourceId: id });

    await waitFor(() => handled.length === 1);
    expect(handled).toEqual([{ tenantId: tenant, sourceId: id }]);
  });

  it('refuses, without retry, a job whose tenant does not match its source row (VK-2, OBX-6)', async () => {
    const owner = newTenantId();
    const forged = newTenantId();
    const id = await source(owner);
    const target = queue();
    const alerts: OperationalAlert[] = [];
    start(target, alerts);

    const added = await target.add(JOB, { tenantId: forged, sourceId: id });

    await waitFor(async () => (await target.queue.getJobState(added.jobId)) === 'failed');
    const job = await target.queue.getJob(added.jobId);
    expect(job?.failedReason).toBe('job-tenant-mismatch');
    expect(job?.attemptsMade).toBe(1);
    expect(handled).toEqual([]);
    expect(alerts.map((alert) => alert.code)).toEqual(['job-tenant-mismatch']);
    await waitFor(async () => (await target.pendingCount(forged)) === 0);
  });

  it('raises one alert, name and source id only, when a job uses up its retries (task 14 review D2)', async () => {
    const tenant = newTenantId();
    const id = await source(tenant);
    const target = queue({ attempts: 2 });
    const alerts: OperationalAlert[] = [];
    afterHandle = async () => {
      throw new Error('example outage');
    };
    start(target, alerts);

    const added = await target.add(JOB, { tenantId: tenant, sourceId: id });

    await waitFor(async () => (await target.queue.getJobState(added.jobId)) === 'failed', 20_000);
    await waitFor(async () => alerts.length > 0);
    expect(alerts).toEqual([
      {
        source: 'jobs',
        code: 'job-exhausted',
        subject: `${target.name}/${JOB}/${id}`,
        message: 'a job failed after all its retries (Error)',
      },
    ]);
  });

  it('refuses a job that carries anything but IDs (VK-2)', async () => {
    const tenant = newTenantId();
    const id = await source(tenant);
    const target = queue();
    const alerts: OperationalAlert[] = [];
    start(target, alerts);

    const job = await target.queue.add(JOB, {
      tenantId: tenant,
      sourceId: id,
      correlationId: randomUUID(),
      scopeAll: true,
    } as never);

    await waitFor(async () => (await target.queue.getJobState(job.id!)) === 'failed');
    expect(handled).toEqual([]);
    expect(alerts.map((alert) => alert.code)).toEqual(['job-data-invalid']);
  });

  it('serves tenants fairly: a flood from one tenant does not starve another (API-7)', async () => {
    const flooder = newTenantId();
    const quiet = newTenantId();
    const floodSource = await source(flooder);
    const quietSource = await source(quiet);
    const target = queue();
    for (let index = 0; index < 40; index += 1) {
      await target.add(JOB, { tenantId: flooder, sourceId: floodSource });
    }
    for (let index = 0; index < 4; index += 1) {
      await target.add(JOB, { tenantId: quiet, sourceId: quietSource });
    }

    start(target);
    await waitFor(() => handled.length === 44, 30_000);

    // Round-robin by rank: the quiet tenant's 4 jobs all run within the
    // first 8 jobs, although they were queued after 40 others.
    const positions = handled
      .map((job, index) => (job.tenantId === quiet ? index : -1))
      .filter((index) => index >= 0);
    expect(positions).toHaveLength(4);
    expect(Math.max(...positions)).toBeLessThan(8);
    await waitFor(async () => (await target.pendingCount(flooder)) === 0);
  });

  it('stays fair under continuous arrivals: a tenant feeding one job at a time cannot starve a backlog (API-7, S3)', async () => {
    const backlog = newTenantId();
    const feeder = newTenantId();
    const backlogSource = await source(backlog);
    const feederSource = await source(feeder);
    const target = queue();
    for (let index = 0; index < 10; index += 1) {
      await target.add(JOB, { tenantId: backlog, sourceId: backlogSource });
    }
    await target.add(JOB, { tenantId: feeder, sourceId: feederSource });
    // Each handled feeder job queues the next one, so the feeder always has
    // exactly one fresh job waiting (30 in all).
    let fed = 1;
    afterHandle = async (job) => {
      if (job.tenantId === feeder && fed < 30) {
        fed += 1;
        await target.add(JOB, { tenantId: feeder, sourceId: feederSource });
      }
    };

    start(target);
    await waitFor(() => handled.filter((job) => job.tenantId === backlog).length === 10, 30_000);

    // One job per tenant per round: the backlog is done within about two
    // jobs per backlog job, not after every feeder job.
    const last = handled.map((job) => job.tenantId).lastIndexOf(backlog);
    expect(last).toBeLessThan(22);
  });

  it('repairs drifted fairness counters from BullMQ and restarts the rounds (R2-D1)', async () => {
    const tenant = newTenantId();
    const target = queue();
    const first = await target.add(JOB, { tenantId: tenant, sourceId: randomUUID() });
    const second = await target.add(JOB, { tenantId: tenant, sourceId: randomUUID() });
    expect([first.priority, second.priority]).toEqual([1, 2]);
    // Jobs lost without a release (a crash): the counters still count them.
    for (const added of [first, second]) await (await target.queue.getJob(added.jobId))!.remove();
    expect((await target.add(JOB, { tenantId: tenant, sourceId: randomUUID() })).priority).toBe(3);
    const third = (await target.queue.getJobs(['prioritized']))[0]!;
    await third.remove();

    // Stale reservations go only when older than a minute (R3-3).
    expect(await target.reconcile()).toEqual({ pending: 0, reset: true, rebased: false });
    expect(await target.pendingCount(tenant)).toBe(3);
    await target.reconcile(undefined, Date.now() + 120_000);
    expect(await target.pendingCount(tenant)).toBe(0);
    expect((await target.add(JOB, { tenantId: tenant, sourceId: randomUUID() })).priority).toBe(1);
  });

  it('rebases waiting jobs and alerts when the round passes half of the priority range (R2-D1)', async () => {
    const tenant = newTenantId();
    const target = queue();
    const alerts: OperationalAlert[] = [];
    const early = await target.add(JOB, { tenantId: tenant, sourceId: randomUUID() });
    const client = await target.queue.getBackend().client;
    await client.set(`bull:${target.name}:ivu-fair:round`, REBASE_ROUND + 5);
    const late = await target.add(JOB, { tenantId: tenant, sourceId: randomUUID() });
    expect(late.priority).toBe(REBASE_ROUND + 6);

    const result = await target.reconcile((alert) => alerts.push(alert));

    expect(result).toEqual({ pending: 2, reset: false, rebased: true });
    expect(alerts.map((alert) => alert.code)).toEqual(['fairness-round-high']);
    expect((await target.queue.getJob(early.jobId))!.priority).toBe(1);
    expect((await target.queue.getJob(late.jobId))!.priority).toBe(2);
    // New jobs continue from the rebased rounds.
    expect(
      (await target.add(JOB, { tenantId: newTenantId(), sourceId: randomUUID() })).priority,
    ).toBe(2);
  });

  it('rebases delayed jobs too, and a job from before a rebase never moves the round (R3-2)', async () => {
    const tenant = newTenantId();
    const target = queue();
    const client = await target.queue.getBackend().client;
    const roundKey = `bull:${target.name}:ivu-fair:round`;
    await client.set(roundKey, REBASE_ROUND + 5);
    const delayed = await target.queue.add(
      JOB,
      { tenantId: tenant, sourceId: randomUUID(), correlationId: randomUUID() },
      { delay: 60_000, priority: REBASE_ROUND + 10 },
    );

    await target.reconcile();

    expect((await target.queue.getJob(delayed.id!))!.priority).toBe(6);
    expect(await client.get(roundKey)).toBe('1');
    // A worker that picked up the job with its old priority does not jump the round.
    await target.started(REBASE_ROUND + 10);
    expect(await client.get(roundKey)).toBe('1');
    await target.started(3);
    expect(await client.get(roundKey)).toBe('3');
  });

  it('does not reset the rounds when a job arrives between the count and the reset (R3-3)', async () => {
    const tenant = newTenantId();
    const target = queue();
    const client = await target.queue.getBackend().client;
    const roundKey = `bull:${target.name}:ivu-fair:round`;
    await target.add(JOB, { tenantId: tenant, sourceId: randomUUID() });
    await client.set(roundKey, 7);
    // Simulate the race: BullMQ's counts said "empty", but the job exists
    // when the reset script runs.
    const counts = target.queue.getJobCounts.bind(target.queue);
    target.queue.getJobCounts = (async () => ({ waiting: 0 })) as typeof target.queue.getJobCounts;
    try {
      expect(await target.reconcile()).toEqual({ pending: 0, reset: false, rebased: false });
    } finally {
      target.queue.getJobCounts = counts;
    }
    expect(await client.get(roundKey)).toBe('7');
    expect(await target.pendingCount(tenant)).toBe(1);
  });

  it('moves a job far ahead of every tenant back to the next round on each reconcile (R4-S2)', async () => {
    const target = queue();
    const stale = await target.queue.add(
      JOB,
      { tenantId: newTenantId(), sourceId: randomUUID(), correlationId: randomUUID() },
      { priority: 500_000 },
    );
    await target.add(JOB, { tenantId: newTenantId(), sourceId: randomUUID() });

    expect(await target.reconcile()).toEqual({ pending: 2, reset: false, rebased: false });

    expect((await target.queue.getJob(stale.id!))!.priority).toBe(1);
    const left = (await target.queue.getJobs(['prioritized', 'delayed'])).filter(
      (job) => (job.priority ?? 0) > 10_001,
    );
    expect(left).toEqual([]);
  });

  it('sweeps with one descending page when nothing is ahead, and caps drifted last rounds (R5-D2, R5-N1, R5-N2)', async () => {
    const tenant = newTenantId();
    const target = queue({ maxPendingPerTenant: 5 });
    for (let index = 0; index < 3; index += 1) {
      await target.add(JOB, { tenantId: tenant, sourceId: randomUUID() });
    }
    const client = await target.queue.getBackend().client;
    await client.hset(`bull:${target.name}:ivu-fair:last`, { [tenant]: 900_000 });
    const calls: { types: unknown; asc: unknown }[] = [];
    const getJobs = target.queue.getJobs.bind(target.queue);
    target.queue.getJobs = ((types, start, end, asc) => {
      calls.push({ types, asc });
      return getJobs(types, start, end, asc);
    }) as typeof target.queue.getJobs;
    try {
      expect(await target.reconcile()).toEqual({ pending: 3, reset: false, rebased: false });
    } finally {
      target.queue.getJobs = getJobs;
    }

    // Prioritized jobs: one page, read from the highest priority down, so a
    // switch back to ascending order (which a start can shift) fails here.
    const prioritized = calls.filter((call) => JSON.stringify(call.types) === '["prioritized"]');
    expect(prioritized).toEqual([{ types: ['prioritized'], asc: false }]);
    expect(calls.every((call) => call.asc === false)).toBe(true);
    // The drifted last round is capped at round + max pending (0 + 5).
    expect(await client.hget(`bull:${target.name}:ivu-fair:last`, tenant)).toBe('5');
  });

  it('refuses more pending jobs per tenant than the cap, without affecting other tenants (API-7)', async () => {
    const flooder = newTenantId();
    const other = newTenantId();
    const target = queue({ maxPendingPerTenant: 3 });
    const sourceId = randomUUID();

    for (let index = 0; index < 3; index += 1) {
      await target.add(JOB, { tenantId: flooder, sourceId });
    }
    await expect(target.add(JOB, { tenantId: flooder, sourceId })).rejects.toBeInstanceOf(
      TenantQueueFullError,
    );
    await expect(target.add(JOB, { tenantId: other, sourceId })).resolves.toMatchObject({
      duplicate: false,
      priority: 1,
    });
  });

  it('handles each message on its own: a full tenant defers only its own event (S4, SF-3)', async () => {
    const full = newTenantId();
    const normal = newTenantId();
    const target = queue({ maxPendingPerTenant: 1 });
    await target.add(JOB, { tenantId: full, sourceId: randomUUID() });
    const events = new FakeEventSource();
    const alerts: OperationalAlert[] = [];
    const consumer = new DomainEventConsumer(
      events,
      target,
      [
        {
          consumer: 'fixture-consumer',
          eventTypes: ['core.tenant.created'],
          jobName: JOB,
          sourceId: (event) => event.aggregateId,
        },
      ],
      { alert: (alert) => alerts.push(alert) },
    );
    events.deliver(JSON.stringify(envelope(full, randomUUID())));
    events.deliver(JSON.stringify(envelope(normal, randomUUID())));
    // An event already sent again twice waits longer (30 s doubling, at most 900 s).
    events.deliver(JSON.stringify(envelope(full, randomUUID())), 2);
    events.deliver(JSON.stringify(envelope(full, randomUUID())), 9);
    const [fullMessage, normalMessage, twice, many] = events.pending.map(
      (message) => message.handle,
    );

    const result = await consumer.pollOnce();

    expect(result).toEqual({
      received: 4,
      enqueued: 1,
      duplicates: 0,
      rejected: 0,
      requeued: 3,
      paused: false,
    });
    // The full tenant's events are sent again with a delay and the originals
    // deleted, so their receive count never reaches the dead-letter limit.
    expect(events.acknowledged).toEqual([normalMessage]);
    expect(events.requeued).toEqual([
      { handle: fullMessage, delaySeconds: 30, deferrals: 1 },
      { handle: twice, delaySeconds: 120, deferrals: 3 },
      { handle: many, delaySeconds: 900, deferrals: 10 },
    ]);
    expect(alerts.map((alert) => [alert.code, alert.subject])).toEqual([
      ['tenant-queue-full', full],
      ['tenant-queue-full', full],
      ['tenant-queue-full', full],
    ]);
    expect(await target.pendingCount(normal)).toBe(1);
  });

  it("alerts when re-sending a full tenant's event fails, and leaves the original (R3-7)", async () => {
    const full = newTenantId();
    const target = queue({ maxPendingPerTenant: 1 });
    await target.add(JOB, { tenantId: full, sourceId: randomUUID() });
    const events = new FakeEventSource();
    events.failRequeue = true;
    const alerts: OperationalAlert[] = [];
    const consumer = new DomainEventConsumer(
      events,
      target,
      [
        {
          consumer: 'fixture-consumer',
          eventTypes: ['core.tenant.created'],
          jobName: JOB,
          sourceId: (event) => event.aggregateId,
        },
      ],
      { alert: (alert) => alerts.push(alert) },
    );
    events.deliver(JSON.stringify(envelope(full, randomUUID())));

    const result = await consumer.pollOnce();

    expect(result).toMatchObject({ received: 1, requeued: 0, paused: false });
    expect(events.acknowledged).toEqual([]);
    expect(alerts.map((alert) => alert.code)).toEqual([
      'tenant-queue-full',
      'event-requeue-failed',
    ]);
  });

  it('receives nothing while the queue backend is down, with a growing pause (R2-D2, R3-1)', async () => {
    const target = queue();
    await target.close();
    const events = new FakeEventSource();
    const alerts: OperationalAlert[] = [];
    let now = Date.now();
    const consumer = new DomainEventConsumer(
      events,
      target,
      [
        {
          consumer: 'fixture-consumer',
          eventTypes: ['core.tenant.created'],
          jobName: JOB,
          sourceId: (event) => event.aggregateId,
        },
      ],
      { alert: (alert) => alerts.push(alert), now: () => new Date(now) },
    );
    events.deliver(JSON.stringify(envelope(newTenantId(), randomUUID())));

    // Poll every 10 s for 12 minutes, longer than 5 visibility timeouts.
    for (let elapsed = 0; elapsed <= 720_000; elapsed += 10_000) {
      expect((await consumer.pollOnce()).paused).toBe(true);
      now += 10_000;
    }

    expect(events.receives).toBe(0);
    expect(events.pending).toHaveLength(1);
    expect(alerts.map((alert) => /pauses for (\d+) s/.exec(alert.message)?.[1])).toEqual([
      '30',
      '60',
      '120',
      '240',
      '300',
    ]);
  });

  it('pauses on any backend error that is not a problem of one message, and on a slow add (R4-S1, R4-N2, R4-SN2)', async () => {
    const events = new FakeEventSource();
    const alerts: OperationalAlert[] = [];
    let now = Date.now();
    let failure: 'oom' | 'hang' | 'none' = 'oom';
    // A queue whose writes fail like a full Valkey (a ReplyError with OOM),
    // or never answer, while the ping still succeeds.
    const flaky: ConsumerQueue = {
      ping: async () => undefined,
      add: async (_name, ids) => {
        if (failure === 'oom') {
          const error = new Error('OOM command not allowed when used memory > maxmemory');
          error.name = 'ReplyError';
          throw error;
        }
        if (failure === 'hang') return new Promise(() => undefined);
        return { jobId: ids.sourceId, duplicate: false, priority: 1 };
      },
    };
    const consumer = new DomainEventConsumer(
      events,
      flaky,
      [
        {
          consumer: 'fixture-consumer',
          eventTypes: ['core.tenant.created'],
          jobName: JOB,
          sourceId: (event) => event.aggregateId,
        },
      ],
      {
        alert: (alert) => alerts.push(alert),
        now: () => new Date(now),
        // Injected, so the hanging add fails at once (no real clock, R5-N4).
        queueTimeoutMs: 5,
      },
    );
    const deliverTwo = () => {
      events.deliver(JSON.stringify(envelope(newTenantId(), randomUUID())));
      events.deliver(JSON.stringify(envelope(newTenantId(), randomUUID())));
    };

    deliverTwo();
    const [failed, rest] = events.pending.map((message) => message.handle);
    expect(await consumer.pollOnce()).toMatchObject({ received: 2, enqueued: 0, paused: true });
    expect(events.acknowledged).toEqual([]);
    // The rest of the failing batch stays hidden for the pause, the failed
    // message twice as long (P5-1).
    expect(events.hidden).toEqual([
      { handles: [failed], seconds: 60 },
      { handles: [rest], seconds: 30 },
    ]);

    // A successful ping alone does not reset the pause: it grows (SN2).
    // After a pause the poll is a one-message probe (P5-1).
    now += 30_000;
    failure = 'hang';
    deliverTwo();
    expect(await consumer.pollOnce()).toMatchObject({ received: 1, paused: true });

    now += 60_000;
    failure = 'none';
    expect(await consumer.pollOnce()).toMatchObject({ received: 1, enqueued: 1, paused: false });
    // The probe succeeded: full batches again.
    deliverTwo();
    expect(await consumer.pollOnce()).toMatchObject({ received: 2, enqueued: 2, paused: false });
    now += 1_000;
    failure = 'oom';
    deliverTwo();
    await consumer.pollOnce();

    expect(events.receiveSizes).toEqual([10, 1, 1, 10, 10]);
    expect(alerts.map((alert) => alert.code)).not.toContain('event-handling-failed');
    expect(alerts.map((alert) => /pauses for (\d+) s/.exec(alert.message)?.[1])).toEqual([
      '30',
      '60',
      // After a clean batch the pause starts again at 30 s.
      '30',
    ]);
  });

  it('stays in probe mode until a probe proves the backend, and alerts when hiding fails (R6-S1, R6-N3)', async () => {
    const events = new FakeEventSource();
    events.failHide = true;
    const alerts: OperationalAlert[] = [];
    let now = Date.parse('2026-12-19T00:00:00Z');
    let failing = true;
    const writesFail: ConsumerQueue = {
      ping: async () => undefined,
      add: async (_name, ids) => {
        if (failing) throw new Error('READONLY You cannot write against a read only replica.');
        return { jobId: ids.sourceId, duplicate: false, priority: 1 };
      },
    };
    const consumer = new DomainEventConsumer(
      events,
      writesFail,
      [
        {
          consumer: 'fixture-consumer',
          eventTypes: ['core.tenant.created'],
          jobName: JOB,
          sourceId: (event) => event.aggregateId,
        },
      ],
      { alert: (alert) => alerts.push(alert), now: () => new Date(now) },
    );
    events.deliver(JSON.stringify(envelope(newTenantId(), randomUUID())));
    await consumer.pollOnce();
    expect(alerts.map((alert) => alert.code)).toEqual([
      'event-consumer-paused',
      'event-hide-failed',
    ]);

    // Writes work again, but the probes prove nothing: an event no
    // subscription takes, then an invalid envelope.
    failing = false;
    const unsubscribed = {
      ...envelope(newTenantId(), randomUUID()),
      eventType: 'core.tenant.reparented',
    };
    unsubscribed.payload = {
      tenant_id: unsubscribed.aggregateId,
      old_parent_tenant_id: randomUUID(),
      new_parent_tenant_id: randomUUID(),
    };
    now += 30_000;
    events.deliver(JSON.stringify(unsubscribed));
    expect(await consumer.pollOnce()).toMatchObject({ received: 1, paused: false });
    now += 1_000;
    events.deliver('{"not": "an event"}');
    expect(await consumer.pollOnce()).toMatchObject({ received: 1, rejected: 1, paused: false });
    // A probe that queues a job proves the backend: full batches again.
    now += 1_000;
    events.deliver(JSON.stringify(envelope(newTenantId(), randomUUID())));
    expect(await consumer.pollOnce()).toMatchObject({ enqueued: 1, paused: false });
    now += 1_000;
    await consumer.pollOnce();

    expect(events.receiveSizes).toEqual([10, 1, 1, 1, 10]);
  });

  it('spends at most one receive per failing cycle while pings pass but writes fail, then resumes full batches (P5-1)', async () => {
    let now = Date.parse('2026-12-19T00:00:00Z');
    const events = new VisibilityFakeSource(() => now);
    let failing = true;
    const writesFail: ConsumerQueue = {
      ping: async () => undefined,
      add: async (_name, ids) => {
        if (failing) return new Promise(() => undefined);
        return { jobId: ids.sourceId, duplicate: false, priority: 1 };
      },
    };
    const consumer = new DomainEventConsumer(
      events,
      writesFail,
      [
        {
          consumer: 'fixture-consumer',
          eventTypes: ['core.tenant.created'],
          jobName: JOB,
          sourceId: (event) => event.aggregateId,
        },
      ],
      { alert: () => undefined, now: () => new Date(now), queueTimeoutMs: 5 },
    );
    for (let index = 0; index < 10; index += 1) {
      events.deliver(JSON.stringify(envelope(newTenantId(), randomUUID())));
    }

    // Poll every 10 s for 12 minutes while every write times out.
    let receivedWhileFailing = 0;
    for (let elapsed = 0; elapsed <= 720_000; elapsed += 10_000) {
      receivedWhileFailing += (await consumer.pollOnce()).received;
      now += 10_000;
    }

    // The first full batch, then one probe message per failing cycle.
    expect(events.receiveSizes[0]).toBe(10);
    expect(events.receiveSizes.slice(1).every((size) => size === 1)).toBe(true);
    expect(receivedWhileFailing).toBe(10 + events.receiveSizes.length - 1);
    const counts = [...events.messages.values()].map((message) => message.receiveCount);
    // No message comes near the dead-letter limit of 5 in 12 minutes here.
    expect(Math.max(...counts)).toBeLessThanOrEqual(3);

    // Recovery: the probe passes, then full batches resume.
    failing = false;
    now += 300_000;
    expect(await consumer.pollOnce()).toMatchObject({ received: 1, paused: false });
    now += 1_000;
    const full = await consumer.pollOnce();
    expect(full.paused).toBe(false);
    expect(events.receiveSizes.slice(-2)).toEqual([1, 10]);
    // The last probe message stays hidden for twice the last pause; once
    // that has passed, every event has been queued and acknowledged.
    now += 600_000;
    await consumer.pollOnce();
    expect(events.messages.size).toBe(0);
    expect(events.acknowledged).toHaveLength(10);
  });

  it('leaves only a message it cannot queue and acknowledges the rest of the batch (R3-1)', async () => {
    const target = queue();
    const bad = newTenantId();
    const good = newTenantId();
    const events = new FakeEventSource();
    const alerts: OperationalAlert[] = [];
    const consumer = new DomainEventConsumer(
      events,
      target,
      [
        {
          consumer: 'fixture-consumer',
          eventTypes: ['core.tenant.created'],
          jobName: JOB,
          // A source id the queue refuses: a problem with this event only.
          sourceId: (event) => (event.tenantId === bad ? 'not-a-uuid' : event.aggregateId),
        },
      ],
      { alert: (alert) => alerts.push(alert) },
    );
    events.deliver(JSON.stringify(envelope(bad, randomUUID())));
    events.deliver(JSON.stringify(envelope(good, randomUUID())));
    const [, goodMessage] = events.pending.map((message) => message.handle);

    const result = await consumer.pollOnce();

    expect(result).toEqual({
      received: 2,
      enqueued: 1,
      duplicates: 0,
      rejected: 1,
      requeued: 0,
      paused: false,
    });
    expect(events.acknowledged).toEqual([goodMessage]);
    expect(alerts.map((alert) => alert.code)).toEqual(['event-handling-failed']);
  });

  it('runs a handler once per event even when the bus delivers it again (OBX-4)', async () => {
    const tenant = newTenantId();
    const id = await source(tenant);
    const target = queue();
    start(target);
    const events = new FakeEventSource();
    const alerts: OperationalAlert[] = [];
    const consumer = new DomainEventConsumer(
      events,
      target,
      [
        {
          consumer: 'fixture-consumer',
          eventTypes: ['core.tenant.created'],
          jobName: JOB,
          sourceId: (event) => event.aggregateId,
        },
      ],
      { alert: (alert) => alerts.push(alert) },
    );
    const event: OutboxEnvelope = {
      id: randomUUID(),
      tenantId: tenant,
      eventType: 'core.tenant.created',
      schemaVersion: 1,
      aggregateType: 'core.tenant',
      aggregateId: id,
      actorType: 'system',
      actorId: null,
      correlationId: null,
      payload: { tenant_id: id, parent_tenant_id: tenant, tenant_type: 'country' },
      occurredAt: new Date().toISOString(),
    };

    events.deliver(JSON.stringify(event));
    events.deliver(JSON.stringify(event));
    events.deliver('{"name": "not an event"}');
    const first = await consumer.pollOnce();
    await waitFor(() => handled.length === 1);
    events.deliver(JSON.stringify(event));
    const again = await consumer.pollOnce();

    expect(first).toEqual({
      received: 3,
      enqueued: 1,
      duplicates: 1,
      rejected: 1,
      requeued: 0,
      paused: false,
    });
    expect(again).toEqual({
      received: 1,
      enqueued: 0,
      duplicates: 1,
      rejected: 0,
      requeued: 0,
      paused: false,
    });
    // Give a wrongly queued second job the chance to run before checking.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(handled).toEqual([{ tenantId: tenant, sourceId: id }]);
    // The invalid message is not acknowledged: SQS sends it to the dead-letter queue.
    expect(events.acknowledged).toHaveLength(3);
    expect(alerts.map((alert) => alert.code)).toEqual(['event-rejected']);
  });
});
