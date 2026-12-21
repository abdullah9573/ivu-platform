import {
  createDatabaseClients,
  DatabaseSettingsError,
  DEFAULT_CONNECTION_TIMEOUT_MS,
  type PoolSettings,
} from './clients.js';
import type { LoginRole } from './roles.js';

const FAKE_PASSWORD = 'test-only-not-a-secret';

function pool(user: string): PoolSettings {
  return {
    host: '127.0.0.1',
    port: 5432,
    database: 'ivu',
    user,
    password: FAKE_PASSWORD,
    ssl: false,
  };
}

describe('createDatabaseClients (D17, D21, threat model PG-2)', () => {
  it.each(['app_migrator', 'postgres'])('refuses to use %s at runtime', (user) => {
    expect(() =>
      createDatabaseClients({ role: 'app_api', writer: pool(user), reader: pool('app_api') }),
    ).toThrow(DatabaseSettingsError);
    expect(() =>
      createDatabaseClients({ role: 'app_api', writer: pool('app_api'), reader: pool(user) }),
    ).toThrow(/never be used at runtime/);
  });

  it('refuses a role that is not a D17 login role', () => {
    expect(() =>
      createDatabaseClients({ role: 'app_migrator' as LoginRole, writer: pool('app_migrator') }),
    ).toThrow(DatabaseSettingsError);
  });

  it('refuses a pool that logs in as another role than the one it serves', () => {
    expect(() =>
      createDatabaseClients({
        role: 'app_api',
        writer: pool('app_api'),
        reader: pool('app_api_hq'),
      }),
    ).toThrow(/one login role per pool/);
  });

  it('names the invalid field but never the password', () => {
    const bad = { ...pool('app_api'), port: 0, password: '' };

    expect(() => createDatabaseClients({ role: 'app_api', writer: bad })).toThrow(
      expect.objectContaining({ message: expect.stringMatching(/port.*password|password.*port/) }),
    );
    expect(() =>
      createDatabaseClients({ role: 'app_api', writer: { ...pool('app_api'), port: 0 } }),
    ).toThrow(expect.objectContaining({ message: expect.not.stringContaining(FAKE_PASSWORD) }));
  });

  it('creates a writer and a read-only reader pool for the role, without connecting', async () => {
    const clients = createDatabaseClients({ role: 'app_api', writer: pool('app_api') });

    expect(clients.role).toBe('app_api');
    expect(clients.writerPool).not.toBe(clients.readerPool);
    expect(clients.readerPool.options).toMatchObject({
      user: 'app_api',
      options: '-c default_transaction_read_only=on',
      application_name: 'ivu-app_api-reader',
    });
    await clients.close();
  });

  it('waits 5 s for a new connection by default', async () => {
    const clients = createDatabaseClients({ role: 'app_api', writer: pool('app_api') });

    expect(DEFAULT_CONNECTION_TIMEOUT_MS).toBe(5_000);
    expect(clients.writerPool.options.connectionTimeoutMillis).toBe(5_000);
    expect(clients.readerPool.options.connectionTimeoutMillis).toBe(5_000);
    await clients.close();
  });

  it.each([1_000, 30_000, 60_000])('accepts a connection timeout of %i ms', async (timeout) => {
    const writer = { ...pool('app_api'), connectionTimeoutMillis: timeout };
    const clients = createDatabaseClients({ role: 'app_api', writer });

    expect(clients.writerPool.options.connectionTimeoutMillis).toBe(timeout);
    expect(clients.readerPool.options.connectionTimeoutMillis).toBe(timeout);
    await clients.close();
  });

  // 0 would mean "wait forever" in pg; the bounds keep a typo from that.
  it.each([0, 999, 60_001, 1_500.5, Number.NaN])(
    'refuses a connection timeout of %s ms and names the field',
    (timeout) => {
      const writer = { ...pool('app_api'), connectionTimeoutMillis: timeout };

      expect(() => createDatabaseClients({ role: 'app_api', writer })).toThrow(
        expect.objectContaining({
          name: 'DatabaseSettingsError',
          message: expect.stringContaining('connectionTimeoutMillis'),
        }),
      );
    },
  );
});
