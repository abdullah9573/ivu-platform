import type pg from 'pg';
import type { AlertSink, ModuleJobSet } from '../../../platform/index.js';

// The helpdesk routing sweep in the worker (Milestone 1 task 55; SRS
// CMS-SVC-02 "Route sensitive case to authorized specialist";
// module-jobs.ts). Every 5 minutes, as app_worker, through the definer
// services.route_waiting_sensitive_cases() (owner fn_services_helpdesk,
// migration 20261226200200): an open sensitive case without a current
// specialist (nobody could take it when it was raised, or its specialist
// lost the role) goes to the current specialist with the fewest open cases.
// A case that still waits raises the operational alert
// `services.sensitive-case-unassigned` (a count only), so it is never silent.

/** The tenant job queue of the helpdesk jobs (no event jobs). */
export const HELPDESK_QUEUE = 'services-helpdesk';
/** Cases per call. */
export const HELPDESK_ROUTING_BATCH = 100;

/** Routes the waiting sensitive cases and alerts while any still waits; returns both counts. */
export async function routeWaitingSensitiveCases(
  pool: Pick<pg.Pool, 'query'>,
  alert: AlertSink,
  batchSize = HELPDESK_ROUTING_BATCH,
): Promise<{ readonly routed: number; readonly waiting: number }> {
  const { rows } = await pool.query<{ routed_out: number; waiting_out: number }>(
    'SELECT routed_out, waiting_out FROM services.route_waiting_sensitive_cases($1::int)',
    [batchSize],
  );
  const routed = Number(rows[0]?.routed_out ?? 0);
  const waiting = Number(rows[0]?.waiting_out ?? 0);
  if (waiting > 0) {
    alert({
      source: 'services',
      code: 'sensitive-case-unassigned',
      subject: String(waiting),
      message: 'sensitive helpdesk cases wait for a support specialist',
    });
  }
  return { routed, waiting };
}

/** The services module's helpdesk sweep for WorkerModule.forRoot(). */
export function helpdeskJobSet(): ModuleJobSet {
  return {
    queueName: HELPDESK_QUEUE,
    build: (context) => ({
      handlers: [],
      subscriptions: () => [],
      scheduledTasks: [
        {
          name: 'services-sensitive-routing',
          everyMs: 300_000,
          run: async () => {
            await routeWaitingSensitiveCases(context.pool, context.alert);
          },
        },
      ],
    }),
  };
}
