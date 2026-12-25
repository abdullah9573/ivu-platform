import {
  runRowKeySweep,
  type ModuleJobSet,
  type PersonalDataKeyStore,
  type ScheduledTask,
} from '../../platform/index.js';
import {
  expireWaitlistOffers,
  syncExternalCredits,
} from './course-registration/application/course-registration.js';
import { ACCOMMODATION_KEY_SWEEP } from './student-record/application/accommodation-privacy.js';
import { publishEnrollmentAlerts } from './students/application/enrollment-alerts.js';
import { publishLmsEvents } from './lms-events/application/lms-event-publisher.js';
import { completeDueTransfers } from './transfers/application/transfer-completions.js';
import { repairTransferLinks } from './transfers/application/transfer-links.js';
import { publishTransferNotices } from './transfers/application/transfer-notices.js';
import { publishEnrollmentWindowAlerts } from './students/application/enrollment-window-alerts.js';
import {
  reconcileStudentPersonLinks,
  runEnrollmentSweep,
} from './students/application/enrollment.js';

// The sis module's work in the worker (Milestone 1 task 28; module-jobs.ts):
// no event jobs, scheduled tasks only.
// `sis-enrollments` (hourly) enrolls every application accepted in the last
// 400 days whose enrollment a path missed (sis.pending_enrollments(): no
// enrollment yet, intake not ended), continuing where the last run stopped,
// through the same idempotent step as the acceptance, so
// a failure after the acceptance, a condition met later or a resolved
// duplicate-person review still ends in one student record. A refusal of
// the gate is audited each run (HEF-01); the intake's end bounds the runs.
// `sis-enrollment-alerts` (every minute) publishes each raised
// enrollment-on-hold alert as a core outbox event (D9), so the notification
// triggers tell the staff (owner decision 2026-12-24); since task 28c also
// each intake-closing alert of a held applicant to HQ admissions.
// `sis-student-person-links` (every 15 minutes) brings the student person
// links in line with the student links (core.reconcile_student_links()).
// `sis-waitlist-expiry` (every 5 minutes, task 29) expires waitlist offers
// past their 48-hour hold and places left after the add deadline, and
// offers the freed seats to the next in line (sis.expire_waitlist_offers()).
// `sis-external-credits` (every 15 minutes, task 29) copies approved
// transfer credit a path missed into sis.external_credits.
// `sis-transfer-notices` (every minute, task 30) publishes each completed
// transfer's notice to the student as a core outbox event (D9).
// `sis-transfer-completions` (every 5 minutes, task 30) runs the gate again
// and completes approved transfers whose effective day has come; `sis-transfer-links` (every 15
// minutes) closes a link of a franchise a transfer left once it serves no
// program of the student.
// `sis-lms-events` (every minute, Milestone 2 task 16) publishes each queued
// campus-to-learning event (SRS §19 EnrollmentCreated, the enrollment
// change and the offering opening) as a core outbox event on HQ (D9).
// `sis-accommodation-key-retention` (daily, task 67c; only with a key store)
// destroys the own key of each accommodation past the retention rule
// `accommodation` that no legal hold keeps (runRowKeySweep()).

/** The tenant job queue of the sis module (no event jobs yet). */
export const SIS_QUEUE = 'sis';

/** The student transfer tasks (task 30): notices, due completions and the link repair. */
function transferTasks(context: Parameters<ModuleJobSet['build']>[0]): ScheduledTask[] {
  return [
    {
      name: 'sis-transfer-notices',
      everyMs: 60 * 1000,
      run: async () => {
        await publishTransferNotices(context.db);
      },
    },
    {
      name: 'sis-transfer-completions',
      everyMs: 5 * 60 * 1000,
      run: async () => {
        await completeDueTransfers(context.db);
      },
    },
    {
      name: 'sis-transfer-links',
      everyMs: 15 * 60 * 1000,
      run: async () => {
        await repairTransferLinks(context.pool);
      },
    },
  ];
}

/** The every-minute publishers: enrollment alerts and the campus events (task M2-16). */
function publishTasks(context: Parameters<ModuleJobSet['build']>[0]): ScheduledTask[] {
  return [
    {
      name: 'sis-enrollment-alerts',
      everyMs: 60 * 1000,
      run: async () => {
        await publishEnrollmentAlerts(context.db);
        await publishEnrollmentWindowAlerts(context.db);
      },
    },
    {
      name: 'sis-lms-events',
      everyMs: 60 * 1000,
      run: async () => {
        await publishLmsEvents(context.db);
      },
    },
  ];
}

/** The sis module's scheduled repairs (the key retention only with a key store). */
export function sisJobSet(keyStore?: Pick<PersonalDataKeyStore, 'destroyDataKey'>): ModuleJobSet {
  return {
    queueName: SIS_QUEUE,
    build: (context) => {
      // Where the next sweep run continues (each run reads a bounded number
      // of pages); a restarted worker starts over, which is harmless.
      let cursor: string | null = null;
      let creditCursor: string | null = null;
      const scheduledTasks: ScheduledTask[] = [
        {
          name: 'sis-enrollments',
          everyMs: 60 * 60 * 1000,
          run: async () => {
            cursor = (await runEnrollmentSweep(context.db, { after: cursor })).nextCursor;
          },
        },
        ...publishTasks(context),
        ...transferTasks(context),
        {
          name: 'sis-waitlist-expiry',
          everyMs: 5 * 60 * 1000,
          run: async () => {
            await expireWaitlistOffers(context.pool);
          },
        },
        {
          name: 'sis-external-credits',
          everyMs: 15 * 60 * 1000,
          run: async () => {
            creditCursor = await syncExternalCredits(context.pool, creditCursor);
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
      if (keyStore !== undefined) {
        scheduledTasks.push({
          name: 'sis-accommodation-key-retention',
          everyMs: 24 * 60 * 60 * 1000,
          run: async () => {
            await runRowKeySweep(context.pool, keyStore, ACCOMMODATION_KEY_SWEEP, context.alert);
          },
        });
      }
      return { handlers: [], subscriptions: () => [], scheduledTasks };
    },
  };
}
