import { validateOutboxPayload } from '../../../../platform/index.js';
import {
  COURSE_PUBLISHED_EVENT,
  ENROLLMENT_CHANGED_EVENT,
  ENROLLMENT_CREATED_EVENT,
  lmsOutboxEvent,
} from './lms-event-publisher.js';

// The outbox events of the queued campus changes (Milestone 2 task 16, SRS
// §19): each maps to a registered, thin event (IDs only, OBX-2).

const ID = '019b2a01-0000-7000-8000-000000000999';

describe('campus-to-learning outbox events (M2-16)', () => {
  it.each([
    ['enrollment_created', ENROLLMENT_CREATED_EVENT, 'sis.course_enrollment'],
    ['enrollment_changed', ENROLLMENT_CHANGED_EVENT, 'sis.course_enrollment'],
    ['course_published', COURSE_PUBLISHED_EVENT, 'sis.course_offering'],
  ] as const)('maps %s to a registered event', (queued, eventType, aggregateType) => {
    const event = lmsOutboxEvent({ event: queued, aggregate_id: ID });
    expect(event.eventType).toBe(eventType);
    expect(event.aggregateType).toBe(aggregateType);
    expect(() =>
      validateOutboxPayload(event.eventType, 1, event.aggregateType, event.payload),
    ).not.toThrow();
  });
});
