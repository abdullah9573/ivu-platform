import type pg from 'pg';
import type { AlertSink, ModuleJobSet } from '../../../../platform/index.js';
import { countCurrentEnrollments, listTermStarts } from '../../../sis/index.js';
import { alertOnOverdueSuspensionReviews } from '../../../tenancy/index.js';
import {
  escalateOverdueRemediation,
  publishRenewalNotices,
  runRenewalReminders,
} from '../../renewal/application/renewal-jobs.js';
import { rechecksDue, type RecheckCandidate } from '../domain/onboarding-rules.js';

// The franchise module's scheduled checks (Milestone 1 task 21):
//
// - The teach-out funding re-check (milestone Decisions 44): at the start
//   of every term and when enrolment has risen more than 20% since the last
//   sufficient check, one re-check per trigger is opened for each funded
//   franchise and HQ is alerted; HQ then submits and checks new evidence,
//   and a shortfall blocks new enrolment through the gate.
// - The suspension review alert (owner decision on PR #47 (e)): a
//   suspension whose second-person review is still pending after 3 days
//   raises an alert.
//
// - The renewal work (Milestone 1 task 50, FMS-10; renewal-jobs.ts): the
//   daily reminders and remediation escalation, and the notice publisher.
//
// All run as app_worker through definers that answer ids, dates and counts
// only; alerts carry ids only (TOP-8). Each statement is its own
// transaction (D9): term starts come from the sis module, the suspension
// read from the tenancy module.

/** The queue name of the franchise job set (no tenant jobs yet). */
export const FRANCHISE_QUEUE = 'franchise';

/** How far back term starts are read: a term that started while the job was down still counts. */
const TERM_LOOKBACK_DAYS = 400;

/** Options of the re-check run. */
export interface RecheckRunOptions {
  readonly alert: AlertSink;
  /** The clock (UTC); defaults to the system clock. */
  readonly now?: () => Date;
  /**
   * The franchise's current enrolment (the active program enrollments it
   * serves now, sis.current_serving_enrollment_count(), task 30), or null
   * while no count exists.
   */
  readonly enrolledCount?: (tenantId: string) => Promise<number | null>;
}

/**
 * Opens the funding re-checks that are due and alerts HQ once for each new
 * one. Returns how many were opened. Safe to rerun: the database opens each
 * trigger once.
 */
export async function openDueTeachOutRechecks(
  pool: Pick<pg.Pool, 'query'>,
  options: RecheckRunOptions,
): Promise<number> {
  const now = (options.now ?? (() => new Date()))();
  const today = now.toISOString().slice(0, 10);
  const from = new Date(now.getTime() - TERM_LOOKBACK_DAYS * 86_400_000).toISOString().slice(0, 10);
  const termStarts = await listTermStarts(pool, from, today);
  const candidates = await pool.query<{
    tenant_id: string;
    check_id: string;
    submitted_at: Date;
    enrolled_count: number;
  }>(
    `SELECT c.tenant_id::text, c.check_id::text, c.submitted_at, c.enrolled_count
       FROM franchise.teach_out_recheck_candidates() c`,
  );
  let opened = 0;
  for (const row of candidates.rows) {
    const candidate: RecheckCandidate = {
      tenantId: row.tenant_id,
      checkId: row.check_id,
      submittedAt: new Date(row.submitted_at),
      enrolledCount: row.enrolled_count,
    };
    const enrolledNow =
      options.enrolledCount === undefined ? null : await options.enrolledCount(candidate.tenantId);
    for (const due of rechecksDue(candidate, termStarts, today, enrolledNow)) {
      const result = await pool.query<{ opened: boolean }>(
        'SELECT franchise.open_teach_out_recheck($1::uuid, $2, $3::uuid, $4::int) AS opened',
        [due.tenantId, due.trigger, due.triggerRef, due.enrolledCount],
      );
      if (result.rows[0]?.opened === true) {
        opened += 1;
        options.alert({
          source: 'franchise',
          code: 'teach-out-recheck-due',
          subject: due.tenantId,
          message: `teach-out funding re-check opened (${due.trigger})`,
        });
      }
    }
  }
  return opened;
}

/** The franchise module's job set for WorkerModule.forRoot(): scheduled checks only. */
export function franchiseJobSet(): ModuleJobSet {
  return {
    queueName: FRANCHISE_QUEUE,
    build: (context) => ({
      handlers: [],
      subscriptions: () => [],
      scheduledTasks: [
        {
          name: 'franchise-teach-out-recheck',
          cron: '0 15 3 * * *',
          run: async () => {
            await openDueTeachOutRechecks(context.pool, {
              alert: context.alert,
              enrolledCount: (tenantId) => countCurrentEnrollments(context.pool, tenantId),
            });
          },
        },
        {
          name: 'franchise-renewal-reminders',
          cron: '0 30 3 * * *',
          run: async () => {
            await runRenewalReminders(context.pool, { alert: context.alert });
          },
        },
        {
          name: 'franchise-remediation-escalation',
          cron: '0 45 3 * * *',
          run: async () => {
            await escalateOverdueRemediation(context.pool, { alert: context.alert });
          },
        },
        {
          name: 'franchise-renewal-notices',
          everyMs: 60 * 1000,
          run: async () => {
            await publishRenewalNotices(context.db, context.alert);
          },
        },
        {
          name: 'franchise-suspension-review-check',
          everyMs: 6 * 60 * 60 * 1000,
          run: async () => {
            await alertOnOverdueSuspensionReviews(context.pool, context.alert);
          },
        },
      ],
    }),
  };
}
