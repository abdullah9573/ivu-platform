import type {
  ConsumerQueue,
  EventSubscription,
  ModuleJobSet,
  OutboxEnvelope,
  TenantJobHandler,
  TenantSourceRow,
} from '../../platform/index.js';
import {
  OFFERING_OPENED_EVENT,
  ENROLLMENT_CHANGED_EVENT,
  ENROLLMENT_CREATED_EVENT,
} from '../sis/index.js';
import {
  OFFERING_SYNC_JOB,
  ROSTER_SYNC_JOB,
  offeringSyncHandler,
  rosterSyncHandler,
} from './rosters/application/roster-jobs.js';

// The classroom module's work in the worker (Milestone 2 task 16;
// module-jobs.ts): one tenant job queue `classroom` (tenant-fair, API-7).
// EnrollmentCreated and the enrollment change start the roster job of the
// course enrollment; the opening of an offering starts the offering job.
// Job ids are `<consumer>--<event id>`, so one delivery queues one job
// (OBX-4); the jobs themselves are idempotent through the state version.
// TODO(M2-24): consume CoursePublished once the curriculum release emits it.

/** The tenant job queue of the classroom module. */
export const CLASSROOM_QUEUE = 'classroom';

/** The events that start the classroom jobs, queued on `queue`. */
export function classroomSubscriptions(queue: ConsumerQueue): readonly EventSubscription[] {
  return [
    {
      consumer: ROSTER_SYNC_JOB,
      eventTypes: [ENROLLMENT_CREATED_EVENT, ENROLLMENT_CHANGED_EVENT],
      jobName: ROSTER_SYNC_JOB,
      sourceId: (event: OutboxEnvelope) => event.aggregateId,
      queue,
    },
    {
      consumer: OFFERING_SYNC_JOB,
      eventTypes: [OFFERING_OPENED_EVENT],
      jobName: OFFERING_SYNC_JOB,
      sourceId: (event: OutboxEnvelope) => event.aggregateId,
      queue,
    },
  ];
}

/** The classroom module's job set for WorkerModule.forRoot(). */
export function classroomJobSet(): ModuleJobSet {
  return {
    queueName: CLASSROOM_QUEUE,
    build: (context) => ({
      handlers: [
        rosterSyncHandler(context.db) as unknown as TenantJobHandler<TenantSourceRow>,
        offeringSyncHandler(context.db) as unknown as TenantJobHandler<TenantSourceRow>,
      ],
      subscriptions: (queue) => classroomSubscriptions(queue),
      exhaustedAlertCodes: {
        [ROSTER_SYNC_JOB]: 'classroom-roster-sync-failed',
        [OFFERING_SYNC_JOB]: 'classroom-offering-sync-failed',
      },
    }),
  };
}
