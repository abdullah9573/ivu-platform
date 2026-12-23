import type { ModuleJobSet } from '../../platform/index.js';
import { runRetention } from './retention/application/retention.js';

// The privacy module's work in the worker (Milestone 1 task 46; SEC-08;
// module-jobs.ts): no event jobs, one scheduled task. `privacy-retention`
// runs every purge of RETENTION_PURGES once a day at 03:15 UTC as
// app_worker, through definers whose owners see only purgeable rows and
// skip every person and tenant under a legal hold.

/** The tenant job queue of the privacy module (no event jobs yet). */
export const PRIVACY_QUEUE = 'privacy';

/** The privacy module's job set for WorkerModule.forRoot(). */
export function privacyJobSet(): ModuleJobSet {
  return {
    queueName: PRIVACY_QUEUE,
    build: (context) => ({
      handlers: [],
      subscriptions: () => [],
      scheduledTasks: [
        {
          name: 'privacy-retention',
          cron: '0 15 3 * * *',
          run: async () => {
            await runRetention(context.pool, context.db, context.alert);
          },
        },
      ],
    }),
  };
}
