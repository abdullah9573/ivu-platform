import type pg from 'pg';
import type { AlertSink, ModuleJobSet } from '../../../platform/index.js';

// The HQ access sweep in the worker (Milestone 1 task 57; SRS TEN-05:
// "Emergency access expires and generates independent review alert";
// module-jobs.ts). Every 5 minutes, as app_worker, through definers owned by
// fn_core_identity (migration 20261223170000):
//
// - core.open_break_glass_reviews(): one review per break-glass grant that
//   was active and has ended, with one alert per security auditor who may
//   review it. The grant itself stopped working at its end in every
//   permission check; this only starts the review. A review nobody could be
//   told about raises the operational alert `identity-break-glass-unreviewed`
//   (IDs only), so it is never silent.
// - core.expire_data_exports(): exports nobody decided within 72 hours, or
//   approved and not produced within 24 hours, expire (audited).
// - core.purge_offboarding_packages(): the bytes of offboarding export
//   packages past the recipient's 7 days are purged; the hash and counts
//   stay as evidence (Milestone 1 task 52, data minimisation).

/** The tenant job queue of the HQ access jobs (no event jobs). */
export const HQ_ACCESS_QUEUE = 'identity-hq-access';
/** Rows per call; a run repeats until a batch comes back short. */
export const HQ_ACCESS_BATCH = 100;
/** Upper bound on batches per run. */
const MAX_BATCHES = 10;

/**
 * Opens the reviews of ended break-glass grants, alerts when a review has no
 * recipient, and returns how many opened.
 */
export async function openBreakGlassReviews(
  pool: Pick<pg.Pool, 'query'>,
  alert: AlertSink,
  batchSize = HQ_ACCESS_BATCH,
): Promise<number> {
  let total = 0;
  for (let batch = 0; batch < MAX_BATCHES; batch += 1) {
    const { rows } = await pool.query<{ review_id_out: string; alerts_out: number }>(
      'SELECT review_id_out::text, alerts_out FROM core.open_break_glass_reviews($1::int)',
      [batchSize],
    );
    for (const row of rows) {
      if (row.alerts_out === 0) {
        alert({
          source: 'identity',
          code: 'identity-break-glass-unreviewed',
          subject: row.review_id_out,
          message: 'a break-glass grant ended and no independent security auditor could be told',
        });
      }
    }
    total += rows.length;
    if (rows.length < batchSize) break;
  }
  return total;
}

/** Expires the exports past their end and returns how many. */
export async function expireDataExports(
  pool: Pick<pg.Pool, 'query'>,
  batchSize = HQ_ACCESS_BATCH,
): Promise<number> {
  let total = 0;
  for (let batch = 0; batch < MAX_BATCHES; batch += 1) {
    const { rows } = await pool.query<{ expired: number }>(
      'SELECT core.expire_data_exports($1::int) AS expired',
      [batchSize],
    );
    const expired = rows[0]?.expired ?? 0;
    total += expired;
    if (expired < batchSize) break;
  }
  return total;
}

/** Purges the offboarding export packages past their window and returns how many. */
export async function purgeOffboardingPackages(
  pool: Pick<pg.Pool, 'query'>,
  batchSize = HQ_ACCESS_BATCH,
): Promise<number> {
  let total = 0;
  for (let batch = 0; batch < MAX_BATCHES; batch += 1) {
    const { rows } = await pool.query<{ purged: number }>(
      'SELECT core.purge_offboarding_packages($1::int) AS purged',
      [batchSize],
    );
    const purged = rows[0]?.purged ?? 0;
    total += purged;
    if (purged < batchSize) break;
  }
  return total;
}

/** The identity module's HQ access sweep for WorkerModule.forRoot(). */
export function hqAccessJobSet(): ModuleJobSet {
  return {
    queueName: HQ_ACCESS_QUEUE,
    build: (context) => ({
      handlers: [],
      subscriptions: () => [],
      scheduledTasks: [
        {
          name: 'identity-hq-access-sweep',
          everyMs: 300_000,
          run: async () => {
            await openBreakGlassReviews(context.pool, context.alert);
            await expireDataExports(context.pool);
            await purgeOffboardingPackages(context.pool);
          },
        },
      ],
    }),
  };
}
