import type { ConsumerQueue, OutboxEnvelope } from '../../platform/index.js';
import { classroomSubscriptions } from './classroom-jobs.js';

// The classroom jobs' subscriptions (Milestone 2 task 16): EnrollmentCreated
// and the enrollment change start the roster job, the offering opening the
// offering job, each for the event's aggregate (the record re-read).

const queue = {} as ConsumerQueue;

describe('classroom subscriptions (M2-16)', () => {
  it('routes the campus events to the roster and offering jobs', () => {
    const subscriptions = classroomSubscriptions(queue);
    expect(subscriptions.map((s) => [s.jobName, s.eventTypes])).toEqual([
      ['classroom.sync-roster', ['sis.course_enrollment.created', 'sis.course_enrollment.changed']],
      ['classroom.sync-offering', ['sis.course_offering.opened']],
    ]);
    const event = { aggregateId: '019b2a01-0000-7000-8000-000000000999' } as OutboxEnvelope;
    expect(subscriptions.every((s) => s.sourceId(event) === event.aggregateId)).toBe(true);
  });
});
