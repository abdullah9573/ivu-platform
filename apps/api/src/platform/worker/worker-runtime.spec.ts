import type pg from 'pg';
import { InMemoryEventPublisher } from '../outbox/testing/in-memory-event-publisher.js';
import { buildWorkerTasks } from './worker-runtime.js';

// Module job sets bring their own scheduled tasks (module-jobs.ts,
// Milestone 1 task 7): the runtime schedules them with the platform's own.

describe('buildWorkerTasks with module tasks (M1-7)', () => {
  it('adds the scheduled tasks a module brings', () => {
    const pool = {} as pg.Pool;
    const run = (): Promise<void> => Promise.resolve();
    const tasks = buildWorkerTasks({
      connection: {},
      workerPool: pool,
      relayPool: pool,
      publisher: new InMemoryEventPublisher(),
      moduleTasks: [{ name: 'notifications-delivery-key-purge', cron: '0 30 2 * * *', run }],
    });

    expect(tasks.map((task) => task.name)).toContain('notifications-delivery-key-purge');
    expect(tasks.find((task) => task.name === 'notifications-delivery-key-purge')?.run).toBe(run);
  });
});
