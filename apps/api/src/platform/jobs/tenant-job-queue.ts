import { randomUUID } from 'node:crypto';
import { Queue, type Job, type RedisClient, type RedisOptions } from 'bullmq';
import type { AlertSink } from '../alerts/alerts.js';
import { getCorrelationId } from '../context/correlation-context.js';
import { createUuidV7 } from '../http/correlation-id.js';
import { BULL_PREFIX } from './valkey-connection.js';

// Tenant jobs on BullMQ with tenant fairness (threat model API-7, VK-2;
// TEN-08; Milestone 0 task 10).
//
// Jobs carry IDs only: the tenant, the source row and the correlation ID.
// The worker never acts on them as given; it re-reads the source row under
// RLS with the job's tenant as its only scope (tenant-job-worker.ts).
//
// Fairness without BullMQ Pro groups: rounds (virtual time, review S3).
// BullMQ runs lower priorities first and is FIFO within one priority, so a
// job's priority is the round it belongs to. The queue keeps the current
// round (the highest priority a worker has started) and each tenant's last
// assigned round; a new job gets max(current round, tenant's last round) + 1.
// So every tenant gets at most one job per round: a tenant that queued
// 10,000 jobs fills rounds far ahead, and a tenant arriving later, or one
// whose jobs keep arriving one at a time, is served in the next round
// instead of behind the backlog. A per-tenant cap refuses a tenant that
// floods the queue (API-7) instead of letting it fill Valkey (VK-5).
//
// The counters can drift (a crash between reserve and add, a lost release,
// an expired pending set), so they are not trusted to return to zero by
// themselves (review R2-D1): reconcile(), run on a schedule, re-syncs the
// total from BullMQ's own job counts, resets the rounds when BullMQ holds no
// pending job (atomically, re-checked inside one script; stale reservations
// are pruned by age, never deleted blindly), and when the round passes half
// of BullMQ's priority range (2^21 - 1) it alerts `fairness-round-high` and
// rebases every waiting and delayed job, the tenants' last rounds and the
// current round down to 1. A worker never moves the round to a priority from
// before a rebase (reviews R3-2, R3-3).

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const NAME = /^[a-z][a-z0-9_.-]{0,62}$/;
/** A job id: BullMQ refuses ':' and plain integers in custom ids. */
const JOB_ID = /^[a-z][a-z0-9_.-]{0,62}--[0-9a-f-]{36}$|^[0-9a-f-]{36}$/;
/** BullMQ's highest priority value (2^21 - 1). */
const MAX_PRIORITY = 2_097_151;
/** Above this round, reconcile() rebases (half of BullMQ's range, R2-D1). */
export const REBASE_ROUND = Math.floor(MAX_PRIORITY / 2);
/** How long ping() waits; the consumer bounds add() by the same time (R4-N2). */
export const PING_TIMEOUT_MS = 2_000;
/** Jobs read per page while rebasing (R3-2). */
const REBASE_PAGE = 1_000;
/** A reservation older than this before an empty queue is stale (R3-3). */
const STALE_RESERVATION_MS = 60_000;

/**
 * Reserves a pending slot and assigns the job's round atomically. Drops the
 * tenant's entries older than the finished-job retention (jobs lost in a
 * crash); refuses when the tenant is full (returns -1); restarts the rounds
 * when nothing is pending; returns the job's priority.
 * KEYS: pending set of the tenant, current round, last round per tenant
 * (hash), total pending. ARGV: now, keep ms, max pending, job id, tenant,
 * max priority.
 */
const RESERVE_SCRIPT = `
local stale = redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', tonumber(ARGV[1]) - tonumber(ARGV[2]))
if stale > 0 then redis.call('DECRBY', KEYS[4], stale) end
if redis.call('ZCARD', KEYS[1]) >= tonumber(ARGV[3]) then
  return -1
end
local total = tonumber(redis.call('GET', KEYS[4]) or '0')
if total <= 0 then
  redis.call('SET', KEYS[2], 0)
  redis.call('DEL', KEYS[3])
  redis.call('SET', KEYS[4], 0)
end
local round = tonumber(redis.call('GET', KEYS[2]) or '0')
local last = tonumber(redis.call('HGET', KEYS[3], ARGV[5]) or '0')
local priority = math.max(round, last) + 1
if priority > tonumber(ARGV[6]) then priority = tonumber(ARGV[6]) end
redis.call('HSET', KEYS[3], ARGV[5], priority)
if redis.call('ZADD', KEYS[1], ARGV[1], ARGV[4]) == 1 then
  redis.call('INCR', KEYS[4])
end
for i = 1, 4 do redis.call('PEXPIRE', KEYS[i], ARGV[2]) end
return priority`;
/** Forgets a finished job. KEYS: pending set, total pending. ARGV: job id. */
const RELEASE_SCRIPT = `
if redis.call('ZREM', KEYS[1], ARGV[1]) == 1 then
  if tonumber(redis.call('DECR', KEYS[2])) < 0 then redis.call('SET', KEYS[2], 0) end
end
return 0`;
/**
 * Resets the round, last-round and total keys, but only if BullMQ holds no
 * job at that moment (one atomic script, review R3-3): a job added after
 * reconcile() read the counts keeps its counters. KEYS: current round, last
 * rounds, total, then BullMQ's wait, prioritized, active, delayed and paused
 * keys. Returns 1 when it reset.
 */
const RESET_SCRIPT = `
local pending = redis.call('LLEN', KEYS[4]) + redis.call('ZCARD', KEYS[5])
  + redis.call('LLEN', KEYS[6]) + redis.call('ZCARD', KEYS[7]) + redis.call('LLEN', KEYS[8])
if pending > 0 then return 0 end
redis.call('DEL', KEYS[1], KEYS[2], KEYS[3])
return 1`;
/** Drops a tenant's pending entries reserved before ARGV[1]. KEYS: pending set. */
const PRUNE_SCRIPT = `
return redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', ARGV[1])`;
/** Sets the total pending. KEYS: total. ARGV: count, keep ms. */
const SYNC_TOTAL_SCRIPT = `
redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[2])
return 0`;
/**
 * Lowers the current round and every tenant's last round by `base` (not
 * below 0). KEYS: current round, last rounds. ARGV: base.
 */
const REBASE_SCRIPT = `
local base = tonumber(ARGV[1])
local round = tonumber(redis.call('GET', KEYS[1]) or '0')
redis.call('SET', KEYS[1], math.max(0, round - base))
local entries = redis.call('HGETALL', KEYS[2])
for i = 1, #entries, 2 do
  redis.call('HSET', KEYS[2], entries[i], math.max(0, tonumber(entries[i + 1]) - base))
end
return 0`;
/** Caps every tenant's last round at ARGV[1]. KEYS: last rounds (R5-N1). */
const CAP_LAST_SCRIPT = `
local cap = tonumber(ARGV[1])
local entries = redis.call('HGETALL', KEYS[1])
for i = 1, #entries, 2 do
  if tonumber(entries[i + 1]) > cap then redis.call('HSET', KEYS[1], entries[i], cap) end
end
return 0`;
/**
 * A worker started a job of this round. A priority further ahead than any
 * tenant can be (round + max pending + 1) is from before a rebase and is
 * ignored, so it never makes the round jump (review R3-2). A tenant's last
 * round can still drift past this bound (its pending set expired, a crash
 * between reserve and add), so a few of its jobs may not move the round:
 * that affects fairness only, never correctness, and the 5-minute
 * reconcile() sweep pulls such jobs back below the bound and caps every
 * tenant's last round at round + max pending (reviews R4-N1, R4-S2,
 * R5-N1). KEYS: current round. ARGV: priority, max pending.
 */
const START_SCRIPT = `
local round = tonumber(redis.call('GET', KEYS[1]) or '0')
local priority = tonumber(ARGV[1])
if priority > round and priority <= round + tonumber(ARGV[2]) + 1 then
  redis.call('SET', KEYS[1], priority)
end
return 0`;

/** What a tenant job carries: IDs only (VK-2). */
export interface TenantJobData {
  readonly tenantId: string;
  readonly sourceId: string;
  readonly correlationId: string;
}

export interface TenantJobQueueOptions {
  /** Most pending jobs per tenant; more are refused (API-7). Default 10,000. */
  readonly maxPendingPerTenant?: number;
  /**
   * How long finished jobs are kept, so a job added again with the same id
   * is ignored (consumer deduplication, OBX-4). Default 8 days, longer than
   * the 4-day SQS retention.
   */
  readonly keepFinishedMs?: number;
  /** Retries of a failing job (with exponential backoff). Default 5. */
  readonly attempts?: number;
}

/** What reconcile() found and did. */
export interface ReconcileResult {
  /** Jobs BullMQ holds as waiting, prioritized, active or delayed. */
  readonly pending: number;
  /** True when nothing was pending and the rounds started again. */
  readonly reset: boolean;
  /** True when the round was high and the waiting jobs were rebased. */
  readonly rebased: boolean;
}

/**
 * Thrown by add() when its own input is invalid (a job name, tenant, source
 * or job id): a problem of that one job, never of the backend (review R4-S1).
 */
export class TenantJobInputError extends Error {
  override readonly name = 'TenantJobInputError';
}

/** Thrown when a tenant already has the maximum number of pending jobs. */
export class TenantQueueFullError extends Error {
  override readonly name = 'TenantQueueFullError';

  constructor(readonly tenantId: string) {
    super('the tenant has too many pending jobs');
  }
}

/** The result of add(): the job id, and whether an existing job had that id. */
export interface AddedTenantJob {
  readonly jobId: string;
  readonly duplicate: boolean;
  readonly priority: number;
}

/** A BullMQ queue whose jobs belong to tenants and are served fairly. */
export class TenantJobQueue {
  readonly queue: Queue<TenantJobData>;
  private readonly maxPending: number;
  private readonly keepFinishedMs: number;
  private readonly attempts: number;
  private scriptsDefined = false;

  constructor(
    readonly name: string,
    connection: RedisOptions,
    options: TenantJobQueueOptions = {},
  ) {
    if (!NAME.test(name)) throw new Error('queue names are short lower-case codes');
    this.maxPending = Math.max(1, Math.trunc(options.maxPendingPerTenant ?? 10_000));
    this.keepFinishedMs = Math.max(1, Math.trunc(options.keepFinishedMs ?? 8 * 86_400_000));
    this.attempts = Math.max(1, Math.trunc(options.attempts ?? 5));
    this.queue = new Queue<TenantJobData>(name, { connection, prefix: BULL_PREFIX });
  }

  /** The Valkey key of one tenant's pending jobs (under the `bull:` prefix). */
  pendingKey(tenantId: string): string {
    return `${BULL_PREFIX}:${this.name}:ivu-fair:pending:${tenantId}`;
  }

  private fairKey(name: 'round' | 'last' | 'total'): string {
    return `${BULL_PREFIX}:${this.name}:ivu-fair:${name}`;
  }

  /**
   * Queues a job for a tenant. `jobId` makes the add idempotent: a second add
   * with the same id while the first is pending or kept as finished returns
   * `duplicate: true` and queues nothing.
   */
  async add(
    jobName: string,
    ids: { readonly tenantId: string; readonly sourceId: string },
    options: { readonly jobId?: string } = {},
  ): Promise<AddedTenantJob> {
    if (!NAME.test(jobName)) throw new TenantJobInputError('job names are short lower-case codes');
    if (!UUID.test(ids.tenantId) || !UUID.test(ids.sourceId)) {
      throw new TenantJobInputError('tenantId and sourceId must be lower-case UUIDs');
    }
    const jobId = options.jobId ?? randomUUID();
    if (!JOB_ID.test(jobId)) {
      throw new TenantJobInputError('jobId must be <consumer>--<uuid> or a UUID');
    }

    const existing = await this.queue.getJob(jobId);
    if (existing !== undefined && existing !== null) {
      return { jobId, duplicate: true, priority: existing.priority ?? 0 };
    }

    const client = await this.scriptClient();
    const now = Date.now();
    const priority = Number(
      await client.runCommand('ivuFairReserve', [
        this.pendingKey(ids.tenantId),
        this.fairKey('round'),
        this.fairKey('last'),
        this.fairKey('total'),
        now,
        this.keepFinishedMs,
        this.maxPending,
        jobId,
        ids.tenantId,
        MAX_PRIORITY,
      ]),
    );
    if (priority < 0) throw new TenantQueueFullError(ids.tenantId);

    const job = await this.queue.add(
      jobName,
      {
        tenantId: ids.tenantId,
        sourceId: ids.sourceId,
        correlationId: getCorrelationId() ?? createUuidV7(),
      },
      {
        jobId,
        priority,
        attempts: this.attempts,
        backoff: { type: 'exponential', delay: 1_000 },
        removeOnComplete: { age: Math.ceil(this.keepFinishedMs / 1000) },
        removeOnFail: { age: Math.ceil(this.keepFinishedMs / 1000) },
      },
    );
    // Another producer may have added the same id between getJob and add.
    return { jobId, duplicate: job.timestamp < now, priority };
  }

  /**
   * Checks that Valkey accepts a small write within `timeoutMs` (default
   * 2 s): a write, so a full (OOM), read-only or permission-refused server
   * fails too, not only an unreachable one (review R4-S1). BullMQ
   * connections retry forever, so a call on a down server would wait
   * instead of failing; the consumer pings before it receives (R3-1).
   */
  async ping(timeoutMs = PING_TIMEOUT_MS): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        const error = new Error('the queue backend did not answer in time');
        error.name = 'TimeoutError';
        reject(error);
      }, timeoutMs);
    });
    try {
      await Promise.race([
        (async () => {
          const client = await this.queue.getBackend().client;
          await client.set(`${BULL_PREFIX}:${this.name}:ivu-fair:ping`, Date.now(), { PX: 60_000 });
        })(),
        timeout,
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Forgets a job in its tenant's pending count (it finished or failed for good). */
  async release(tenantId: string, jobId: string): Promise<void> {
    const client = await this.scriptClient();
    await client.runCommand('ivuFairRelease', [
      this.pendingKey(tenantId),
      this.fairKey('total'),
      jobId,
    ]);
  }

  /** Moves the current round forward when a worker starts a job (fairness). */
  async started(priority: number): Promise<void> {
    const client = await this.scriptClient();
    await client.runCommand('ivuFairStart', [
      this.fairKey('round'),
      Math.trunc(priority),
      this.maxPending,
    ]);
  }

  /**
   * Self-heals the fairness counters from BullMQ's job counts (reviews R2-D1,
   * R3-2, R3-3). Run it on a schedule (every few minutes) for every tenant
   * queue. `now` is injectable for tests.
   */
  async reconcile(alert?: AlertSink, now: number = Date.now()): Promise<ReconcileResult> {
    const counts = await this.queue.getJobCounts('waiting', 'prioritized', 'active', 'delayed');
    const pending = Object.values(counts).reduce((sum, count) => sum + count, 0);
    const client = await this.scriptClient();
    if (pending === 0) {
      const reset =
        Number(
          await client.runCommand('ivuFairReset', [
            this.fairKey('round'),
            this.fairKey('last'),
            this.fairKey('total'),
            this.queue.toKey('wait'),
            this.queue.toKey('prioritized'),
            this.queue.toKey('active'),
            this.queue.toKey('delayed'),
            this.queue.toKey('paused'),
          ]),
        ) === 1;
      if (reset) {
        // Entries reserved a minute or more before an empty queue belong to
        // jobs that are gone (a job is added right after its reservation);
        // newer ones stay, so a job queued meanwhile keeps its slot.
        let cursor = '0';
        do {
          const [next, keys] = await client.scan(cursor, {
            MATCH: `${BULL_PREFIX}:${this.name}:ivu-fair:pending:*`,
            COUNT: 500,
          });
          for (const key of keys) {
            await client.runCommand('ivuFairPrune', [key, now - STALE_RESERVATION_MS]);
          }
          cursor = next;
        } while (cursor !== '0');
      }
      return { pending, reset, rebased: false };
    }
    await client.runCommand('ivuFairSyncTotal', [
      this.fairKey('total'),
      pending,
      this.keepFinishedMs,
    ]);
    const round = Number((await client.get(this.fairKey('round'))) ?? '0');
    if (round <= REBASE_ROUND) {
      // Every reconcile: a job far ahead of any tenant (from before a
      // rebase, or missed by one) moves to the next round (R4-S2).
      const leftover = await this.sweepAboveBound(round);
      if (leftover > 0) this.alertRebaseFailed(alert, leftover);
      return { pending, reset: false, rebased: false };
    }
    alert?.({
      source: 'jobs',
      code: 'fairness-round-high',
      subject: this.name,
      message: `the fairness round reached ${round}; waiting and delayed jobs are rebased`,
    });
    const base = round - 1;
    let failed = await this.rebaseJobs(base, 0);
    await client.runCommand('ivuFairRebase', [this.fairKey('round'), this.fairKey('last'), base]);
    // Jobs added while the first pass ran still carry the old rounds.
    failed += await this.rebaseJobs(base, base);
    // Read the round again: a worker may have started a job meanwhile (R5-SN1).
    const rebased = Number((await client.get(this.fairKey('round'))) ?? '0');
    failed += await this.sweepAboveBound(rebased);
    if (failed > 0) this.alertRebaseFailed(alert, failed);
    return { pending, reset: false, rebased: true };
  }

  private alertRebaseFailed(alert: AlertSink | undefined, count: number): void {
    alert?.({
      source: 'jobs',
      code: 'fairness-rebase-failed',
      subject: this.name,
      message: `${count} job(s) could not be rebased; they run after the others`,
    });
  }

  /**
   * Moves every prioritized or delayed job whose priority is above
   * round + max pending + 1 to round + 1. Returns the jobs it could not
   * change (R4-S2).
   */
  private async sweepAboveBound(round: number): Promise<number> {
    const bound = round + this.maxPending + 1;
    // Tenants' last rounds drift past the bound the same way (R5-N1).
    const client = await this.scriptClient();
    await client.runCommand('ivuFairCapLast', [this.fairKey('last'), round + this.maxPending]);
    const targets = await this.collectJobs(bound);
    let failed = 0;
    for (const target of targets) {
      try {
        const job = await this.queue.getJob(target.id);
        if (job === undefined || job === null) continue;
        await job.changePriority({ priority: Math.min(MAX_PRIORITY, round + 1) });
      } catch {
        failed += 1;
      }
    }
    return failed;
  }

  /**
   * The ids and live priorities of prioritized and delayed jobs with a
   * priority above `above`, read before anything changes (reviews R4-S2,
   * R5-D2, R5-S2):
   * - prioritized jobs are ordered by priority, so they are read in
   *   DESCENDING pages (workers take jobs from the low end, so a start
   *   during the read never shifts a page still to come), and the read
   *   stops at the first page that holds a priority at or below `above`;
   * - delayed jobs are ordered by due time, not priority, so they are read
   *   in full (there are few of them).
   */
  private async collectJobs(above: number): Promise<{ id: string; priority: number }[]> {
    const floor = Math.max(0, above);
    const targets: { id: string; priority: number }[] = [];
    const take = (jobs: readonly Job[]): boolean => {
      let reachedFloor = false;
      for (const job of jobs) {
        // job.priority is the live value; opts.priority is the one at add time.
        const priority = job.priority ?? job.opts.priority ?? 0;
        if (priority <= floor) {
          reachedFloor = true;
        } else if (job.id !== undefined) {
          targets.push({ id: job.id, priority });
        }
      }
      return reachedFloor;
    };
    for (let start = 0; ; start += REBASE_PAGE) {
      const page = await this.queue.getJobs(['prioritized'], start, start + REBASE_PAGE - 1, false);
      if (take(page) || page.length < REBASE_PAGE) break;
    }
    for (let start = 0; ; start += REBASE_PAGE) {
      const page = await this.queue.getJobs(['delayed'], start, start + REBASE_PAGE - 1, false);
      take(page);
      if (page.length < REBASE_PAGE) break;
    }
    return targets;
  }

  /**
   * Lowers by `base` the priority of every waiting and delayed job whose
   * priority is above `above`. The ids are read first (collectJobs), then
   * changed, so a changed job never moves into a later page. Returns the
   * number of jobs that could not be changed (each is tried on its own).
   */
  private async rebaseJobs(base: number, above: number): Promise<number> {
    const targets = await this.collectJobs(above);
    let failed = 0;
    for (const target of targets) {
      try {
        const job = await this.queue.getJob(target.id);
        if (job === undefined || job === null) continue;
        await job.changePriority({ priority: Math.max(1, target.priority - base) });
      } catch {
        failed += 1;
      }
    }
    return failed;
  }

  /** The number of pending jobs counted for a tenant (for tests and metrics). */
  async pendingCount(tenantId: string): Promise<number> {
    const client = await this.queue.getBackend().client;
    return client.zcard(this.pendingKey(tenantId));
  }

  private async scriptClient(): Promise<RedisClient> {
    const client = await this.queue.getBackend().client;
    if (!this.scriptsDefined) {
      client.defineCommand('ivuFairReserve', { numberOfKeys: 4, lua: RESERVE_SCRIPT });
      client.defineCommand('ivuFairRelease', { numberOfKeys: 2, lua: RELEASE_SCRIPT });
      client.defineCommand('ivuFairStart', { numberOfKeys: 1, lua: START_SCRIPT });
      client.defineCommand('ivuFairReset', { numberOfKeys: 8, lua: RESET_SCRIPT });
      client.defineCommand('ivuFairPrune', { numberOfKeys: 1, lua: PRUNE_SCRIPT });
      client.defineCommand('ivuFairCapLast', { numberOfKeys: 1, lua: CAP_LAST_SCRIPT });
      client.defineCommand('ivuFairSyncTotal', { numberOfKeys: 1, lua: SYNC_TOTAL_SCRIPT });
      client.defineCommand('ivuFairRebase', { numberOfKeys: 2, lua: REBASE_SCRIPT });
      this.scriptsDefined = true;
    }
    return client;
  }

  async close(): Promise<void> {
    await this.queue.close();
  }
}
