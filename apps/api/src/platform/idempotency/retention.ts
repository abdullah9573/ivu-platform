import type pg from 'pg';

// Retention of idempotency keys (threat model OBX-6): rows expire 24 hours
// after they are written (the column default), and the worker deletes
// expired rows in batches through core.purge_expired_idempotency_keys(), a
// definer function whose owner sees expired rows only. app_worker itself
// has no grant on the table.

/** Rows deleted per call; a run repeats until a batch comes back short. */
export const IDEMPOTENCY_PURGE_BATCH = 1_000;
/** Upper bound on batches per run, so one run never holds the worker long. */
const MAX_BATCHES = 50;

/**
 * Deletes expired idempotency keys in batches as the pool's login
 * (app_worker) and returns how many were deleted.
 */
export async function purgeExpiredIdempotencyKeys(
  pool: Pick<pg.Pool, 'query'>,
  batchSize = IDEMPOTENCY_PURGE_BATCH,
): Promise<number> {
  let total = 0;
  for (let batch = 0; batch < MAX_BATCHES; batch += 1) {
    const { rows } = await pool.query<{ purged: number }>(
      'SELECT core.purge_expired_idempotency_keys($1::int) AS purged',
      [batchSize],
    );
    const purged = rows[0]?.purged ?? 0;
    total += purged;
    if (purged < batchSize) break;
  }
  return total;
}
