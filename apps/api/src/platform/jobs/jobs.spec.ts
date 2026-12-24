import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { MaintenanceScheduler } from './maintenance-scheduler.js';
import { parseEnvelope } from './domain-event-consumer.js';
import { VALKEY_IMAGE } from './testing/valkey-container.js';
import { bullConnection } from './valkey-connection.js';

const connection = bullConnection({
  host: '127.0.0.1',
  port: 1,
  username: 'worker',
  password: 'test-only',
  tls: false,
});

describe('job layer rules (task 10)', () => {
  it('tests Valkey with the exact image the local and shared test stacks pin by digest', async () => {
    for (const file of ['docker/valkey/compose.yaml', 'docker/test-shared/compose.yaml']) {
      const compose = await readFile(
        fileURLToPath(new URL(`../../../../../${file}`, import.meta.url)),
        'utf8',
      );
      expect(compose).toContain(`image: ${VALKEY_IMAGE}`);
    }
  });

  it('connects BullMQ as a named ACL user, retrying forever and with TLS when asked', () => {
    expect(connection).toMatchObject({ username: 'worker', maxRetriesPerRequest: null });
    expect(connection).not.toHaveProperty('tls');
    expect(
      bullConnection({ host: 'h', port: 6379, username: 'worker', password: 'p', tls: true }),
    ).toMatchObject({ tls: {} });
  });

  it('refuses a scheduled task without exactly one schedule or with a bad name', () => {
    const run = async () => undefined;
    expect(() => new MaintenanceScheduler(connection, [{ name: 'x', run }])).toThrow(/exactly one/);
    expect(
      () =>
        new MaintenanceScheduler(connection, [{ name: 'x', everyMs: 1, cron: '* * * * * *', run }]),
    ).toThrow(/exactly one/);
    expect(
      () => new MaintenanceScheduler(connection, [{ name: 'Bad Name', everyMs: 1, run }]),
    ).toThrow(/lower-case/);
  });

  it('accepts only a complete envelope of a registered event (OBX-1)', () => {
    const event = {
      id: '019b2a00-0000-7000-8000-000000000001',
      tenantId: '019b2a00-0000-7000-8000-000000000002',
      eventType: 'core.tenant.created',
      schemaVersion: 1,
      aggregateType: 'core.tenant',
      aggregateId: '019b2a00-0000-7000-8000-000000000003',
      actorType: 'system',
      actorId: null,
      correlationId: null,
      payload: {
        tenant_id: '019b2a00-0000-7000-8000-000000000003',
        parent_tenant_id: '019b2a00-0000-7000-8000-000000000002',
        tenant_type: 'country',
      },
      occurredAt: '2026-12-19T00:00:00.000Z',
    };
    expect(parseEnvelope(JSON.stringify(event))).toEqual(event);
    expect(parseEnvelope('not json')).toBeNull();
    expect(parseEnvelope(JSON.stringify({ ...event, extra: 'x' }))).toBeNull();
    expect(
      parseEnvelope(JSON.stringify({ ...event, eventType: 'core.tenant.renamed' })),
    ).toBeNull();
    expect(
      parseEnvelope(JSON.stringify({ ...event, payload: { ...event.payload, name: 'Example' } })),
    ).toBeNull();
  });
});
