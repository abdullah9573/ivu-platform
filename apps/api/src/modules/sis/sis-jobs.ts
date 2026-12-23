import type { ModuleJobSet, ScheduledTask } from '../../platform/index.js';
import {
  reconcileStudentPersonLinks,
  runEnrollmentSweep,
} from './students/application/enrollment.js';

// The sis module's work in the worker (Milestone 1 task 28; module-jobs.ts):
// no event jobs, scheduled tasks only.
// `sis-enrollments` (hourly) enrolls every accepted application whose
// enrollment a path missed (sis.pending_enrollments(): no enrollment yet,
// intake not ended), through the same idempotent step as the acceptance, so
// a failure after the acceptance, a condition met later or a resolved
// duplicate-person review still ends in one student record. A refusal of
// the gate is audited each run (HEF-01); the intake's end bounds the runs.
// `sis-student-person-links` (every 15 minutes) brings the student person
// links in line with the student links (core.reconcile_student_links()).

/** The tenant job queue of the sis module (no event jobs yet). */
export const SIS_QUEUE = 'sis';

/** The sis module's scheduled repairs. */
export function sisJobSet(): ModuleJobSet {
  return {
    queueName: SIS_QUEUE,
    build: (context) => {
      const scheduledTasks: ScheduledTask[] = [
        {
          name: 'sis-enrollments',
          everyMs: 60 * 60 * 1000,
          run: async () => {
            await runEnrollmentSweep(context.db);
          },
        },
        {
          name: 'sis-student-person-links',
          everyMs: 15 * 60 * 1000,
          run: async () => {
            await reconcileStudentPersonLinks(context.pool);
          },
        },
      ];
      return { handlers: [], subscriptions: () => [], scheduledTasks };
    },
  };
}
