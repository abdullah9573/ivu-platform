import type pg from 'pg';

// Retention of the Keycloak session denylist (decision log 2026-12-17 and
// 2026-12-19; threat model IDN-4; Milestone 0 task 14, re-homed from task
// 12). core.record_idp_logout() keeps a revoked session id for 11 hours,
// past the realm's 10-hour session maximum; after that no token of the
// session can be valid, so the row only costs space. The worker deletes
// expired rows in batches through core.purge_expired_session_revocations(),
// a definer function owned by fn_core_identity; app_worker has no grant on
// the table itself.

/** Rows deleted per call; a run repeats until a batch comes back short. */
export const SESSION_DENYLIST_PURGE_BATCH = 1_000;
/** Upper bound on batches per run, so one run never holds the worker long. */
const MAX_BATCHES = 50;

/**
 * Deletes expired denylist rows in batches as the pool's login (app_worker)
 * and returns how many were deleted.
 */
export async function purgeExpiredSessionRevocations(
  pool: Pick<pg.Pool, 'query'>,
  batchSize = SESSION_DENYLIST_PURGE_BATCH,
): Promise<number> {
  let total = 0;
  for (let batch = 0; batch < MAX_BATCHES; batch += 1) {
    const { rows } = await pool.query<{ purged: number }>(
      'SELECT core.purge_expired_session_revocations($1::int) AS purged',
      [batchSize],
    );
    const purged = rows[0]?.purged ?? 0;
    total += purged;
    if (purged < batchSize) break;
  }
  return total;
}
