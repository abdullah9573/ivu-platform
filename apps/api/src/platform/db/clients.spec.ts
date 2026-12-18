import { createDatabaseClients, DatabaseSettingsError, type PoolSettings } from './clients.js';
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
});
