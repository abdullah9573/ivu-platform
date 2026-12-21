import type pg from 'pg';
import type { AlertSink } from '../alerts/alerts.js';

// The expiry sweep of the two-person removal of HQ privileged holders
// (Milestone 1 task 4, PR #41 review round 2). A request nobody decided
// within 24 hours does nothing; the worker marks it expired through
// core.expire_privileged_removals() (definer, owner fn_core_identity, each
// row audited `core.privileged_removal.expired` with actor `system`) and
// raises an alert for an unanswered suspected takeover, because the
// person's access is back and nobody looked. IDs and codes only.

/** Requests expired per call; a run repeats until a batch comes back short. */
export const PRIVILEGED_REMOVAL_EXPIRY_BATCH = 100;
/** Upper bound on batches per run. */
const MAX_BATCHES = 10;

/**
 * Expires the removal requests past their end as the pool's login
 * (app_worker), alerts once per unanswered suspected takeover, and returns
 * how many were expired.
 */
export async function expirePrivilegedRemovals(
  pool: Pick<pg.Pool, 'query'>,
  alert: AlertSink,
  batchSize = PRIVILEGED_REMOVAL_EXPIRY_BATCH,
): Promise<number> {
  let total = 0;
  for (let batch = 0; batch < MAX_BATCHES; batch += 1) {
    const { rows } = await pool.query<{ request_id_out: string; reason_code_out: string }>(
      'SELECT request_id_out::text, reason_code_out FROM core.expire_privileged_removals($1::int)',
      [batchSize],
    );
    for (const row of rows) {
      if (row.reason_code_out === 'suspected_takeover') {
        alert({
          source: 'identity',
          code: 'identity-privileged-removal-unanswered',
          subject: row.request_id_out,
          message: 'a suspected-takeover removal request expired without a decision',
        });
      }
    }
    total += rows.length;
    if (rows.length < batchSize) break;
  }
  return total;
}
