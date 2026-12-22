import type pg from 'pg';
import type { ModuleJobSet } from '../../platform/index.js';

// The admissions module's work in the worker (Milestone 1 task 24, commit
// security review; module-jobs.ts): no event jobs, one scheduled task.
// `admissions-applicant-links` closes every applicant person link whose
// application was withdrawn or is handled by another tenant now, through
// core.reconcile_applicant_links() (owner fn_core_person_links, the same
// per-application lock as core.link_applicant()), so a link a failed or
// interleaved call left behind never outlives its reason for long.

/** The tenant job queue of the admissions module (no event jobs yet). */
export const ADMISSIONS_QUEUE = 'admissions';

/** Links closed per call; the task repeats until a call closes fewer. */
export const APPLICANT_LINK_BATCH = 500;

/** At most this many batches per run, so one run stays short. */
const MAX_BATCHES = 20;

/** Closes stale applicant links in batches; returns how many it closed. */
export async function reconcileApplicantLinks(
  pool: Pick<pg.Pool, 'query'>,
  batchSize = APPLICANT_LINK_BATCH,
): Promise<number> {
  let total = 0;
  for (let batch = 0; batch < MAX_BATCHES; batch += 1) {
    const { rows } = await pool.query<{ closed: number }>(
      'SELECT core.reconcile_applicant_links($1::int) AS closed',
      [batchSize],
    );
    const closed = rows[0]?.closed ?? 0;
    total += closed;
    if (closed < batchSize) break;
  }
  return total;
}

/** The admissions module's job set for WorkerModule.forRoot(): one scheduled repair. */
export function admissionsJobSet(): ModuleJobSet {
  return {
    queueName: ADMISSIONS_QUEUE,
    build: (context) => ({
      handlers: [],
      subscriptions: () => [],
      scheduledTasks: [
        {
          name: 'admissions-applicant-links',
          everyMs: 15 * 60 * 1000,
          run: async () => {
            await reconcileApplicantLinks(context.pool);
          },
        },
      ],
    }),
  };
}
