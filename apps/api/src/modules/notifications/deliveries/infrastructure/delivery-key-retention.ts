import type pg from 'pg';

// Retention of notifications.delivery_keys (data model 2.15: purged after 30
// days). The worker deletes keys past 30 days in batches through
// notifications.purge_expired_delivery_keys(), a definer function whose
// owner (fn_notifications_retention) sees expired keys only; app_worker
// itself never reads keys across tenants. A key is needed only while its
// event can still be delivered again (SQS keeps messages 4 days, BullMQ
// remembers job ids 8 days).

/** Keys deleted per call; a run repeats until a batch comes back short. */
export const DELIVERY_KEY_PURGE_BATCH = 1_000;
/** Upper bound on batches per run, so one run never holds the worker long. */
const MAX_BATCHES = 50;

/** Deletes expired delivery keys as the pool's login (app_worker); returns how many. */
export async function purgeExpiredDeliveryKeys(
  pool: Pick<pg.Pool, 'query'>,
  batchSize = DELIVERY_KEY_PURGE_BATCH,
): Promise<number> {
  let total = 0;
  for (let batch = 0; batch < MAX_BATCHES; batch += 1) {
    const { rows } = await pool.query<{ purged: number }>(
      'SELECT notifications.purge_expired_delivery_keys($1::int) AS purged',
      [batchSize],
    );
    const purged = rows[0]?.purged ?? 0;
    total += purged;
    if (purged < batchSize) break;
  }
  return total;
}
