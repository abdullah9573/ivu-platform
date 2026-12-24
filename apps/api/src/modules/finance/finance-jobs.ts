import type { ModuleJobSet } from '../../platform/index.js';
import { publishRefundNotices } from './refunds/application/refund-notices.js';

// The finance module's work in the worker (Milestone 2 task 6;
// module-jobs.ts): no event jobs, scheduled tasks only.
// `finance-refund-notices` (every minute) publishes each queued refund
// notice as a core outbox event (D9), so the notification trigger tells the
// student their refund is complete.

/** The tenant job queue of the finance module (no event jobs yet). */
export const FINANCE_QUEUE = 'finance';

/** The finance module's scheduled tasks for WorkerModule.forRoot(). */
export function financeJobSet(): ModuleJobSet {
  return {
    queueName: FINANCE_QUEUE,
    build: (context) => ({
      handlers: [],
      subscriptions: () => [],
      scheduledTasks: [
        {
          name: 'finance-refund-notices',
          everyMs: 60 * 1000,
          run: async () => {
            await publishRefundNotices(context.db);
          },
        },
      ],
    }),
  };
}
