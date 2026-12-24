import type pg from 'pg';

// Retention of idempotency keys (threat model OBX-6): rows expire 24 hours
// after they are written (the column default), and the worker deletes
// expired rows in batches through each module's purge function (core and,
// since Milestone 1 tasks 18, 19, 22, 23 and 59, finance, franchise, sis,
// admissions and notifications), definers whose owners see expired rows
// only. app_worker itself has no grant on the tables.

/** Rows deleted per call; a run repeats until a batch comes back short. */
export const IDEMPOTENCY_PURGE_BATCH = 1_000;
/** Upper bound on batches per run, so one run never holds the worker long. */
const MAX_BATCHES = 50;

/**
 * The purge function of each module's idempotency-key table (data model
 * 2.18): core's (task 10), finance's (Milestone 1 task 18), franchise's
 * (Milestone 1 task 19), admissions' (Milestone 1 task 23),
 * notifications' (Milestone 1 task 59) and sis's (Milestone 1 task 22), each a
 * definer whose owner sees expired rows only. Fixed names, never input.
 */
const PURGE_FUNCTIONS = [
  'core.purge_expired_idempotency_keys',
  'finance.purge_expired_idempotency_keys',
  'franchise.purge_expired_idempotency_keys',
  'admissions.purge_expired_idempotency_keys',
  'notifications.purge_expired_idempotency_keys',
  // Milestone 1 task 22.
  'sis.purge_expired_idempotency_keys',
  // Milestone 1 task 46.
  'privacy.purge_expired_idempotency_keys',
  // Milestone 1 task 45.
  'services.purge_expired_idempotency_keys',
] as const;

/**
 * Deletes expired idempotency keys of every module in batches as the pool's
 * login (app_worker) and returns how many were deleted.
 */
export async function purgeExpiredIdempotencyKeys(
  pool: Pick<pg.Pool, 'query'>,
  batchSize = IDEMPOTENCY_PURGE_BATCH,
): Promise<number> {
  let total = 0;
  for (const purge of PURGE_FUNCTIONS) {
    for (let batch = 0; batch < MAX_BATCHES; batch += 1) {
      const { rows } = await pool.query<{ purged: number }>(`SELECT ${purge}($1::int) AS purged`, [
        batchSize,
      ]);
      const purged = rows[0]?.purged ?? 0;
      total += purged;
      if (purged < batchSize) break;
    }
  }
  return total;
}
