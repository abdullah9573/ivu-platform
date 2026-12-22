import type pg from 'pg';
import type { ModuleJobSet, PersonalDataKeyStore, ScheduledTask } from '../../platform/index.js';

// The admissions module's work in the worker (Milestone 1 task 24, commit
// security review; module-jobs.ts): no event jobs, one scheduled task.
// `admissions-applicant-links` closes every applicant person link whose
// application was withdrawn or is handled by another tenant now, through
// core.reconcile_applicant_links() (owner fn_core_person_links, the same
// per-application lock as core.link_applicant()), so a link a failed or
// interleaved call left behind never outlives its reason for long.
// `admissions-converted-lead-shred` completes the shred of converted leads
// whose consent was withdrawn while their person was under a legal hold,
// once the hold is released (SEC-08; commit security review of task 24),
// through admissions.shred_released_converted_leads(), then destroys each
// lead's key.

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

/** Leads shredded per call of the deferred shred. */
export const DEFERRED_SHRED_BATCH = 200;

/**
 * Shreds the converted leads whose hold has ended and destroys their keys
 * (after the commit; destroying a destroyed key succeeds, so a failure is
 * repaired by the next run); returns how many it shredded.
 */
export async function shredReleasedConvertedLeads(
  pool: Pick<pg.Pool, 'query'>,
  keyStore: PersonalDataKeyStore,
  batchSize = DEFERRED_SHRED_BATCH,
): Promise<number> {
  const { rows } = await pool.query<{ dek_id: string }>(
    'SELECT s.dek_id::text FROM admissions.shred_released_converted_leads($1::int) s',
    [batchSize],
  );
  for (const row of rows) await keyStore.destroyDataKey(row.dek_id);
  return rows.length;
}

/**
 * The admissions module's job set for WorkerModule.forRoot(): the link
 * repair and, with the process's key store, the deferred lead shred.
 */
export function admissionsJobSet(keyStore?: PersonalDataKeyStore): ModuleJobSet {
  return {
    queueName: ADMISSIONS_QUEUE,
    build: (context) => {
      const scheduledTasks: ScheduledTask[] = [
        {
          name: 'admissions-applicant-links',
          everyMs: 15 * 60 * 1000,
          run: async () => {
            await reconcileApplicantLinks(context.pool);
          },
        },
      ];
      if (keyStore !== undefined) {
        scheduledTasks.push({
          name: 'admissions-converted-lead-shred',
          everyMs: 60 * 60 * 1000,
          run: async () => {
            await shredReleasedConvertedLeads(context.pool, keyStore);
          },
        });
      }
      return { handlers: [], subscriptions: () => [], scheduledTasks };
    },
  };
}
