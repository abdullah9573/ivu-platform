import pg from 'pg';
import { retryConnectionOpening, TEST_CONNECTION_ATTEMPTS } from './connection-retry.js';

// The pool's own connect is replaced by a scripted one, so these tests never
// reach a database.
function scriptedPool(outcomes: readonly (Error | 'ok')[]): {
  pool: pg.Pool;
  calls: () => number;
  client: pg.PoolClient;
} {
  const pool = new pg.Pool({ host: '127.0.0.1', database: 'ivu' });
  const client = { release: vi.fn() } as unknown as pg.PoolClient;
  let call = 0;
  pool.connect = (async () => {
    const outcome = outcomes[Math.min(call, outcomes.length - 1)];
    call += 1;
    if (outcome instanceof Error) throw outcome;
    return client;
  }) as typeof pool.connect;
  retryConnectionOpening(pool);
  return { pool, calls: () => call, client };
}

const didNotOpen = (): Error => new Error('Connection terminated due to connection timeout');

describe('retryConnectionOpening (test pools, decision log 2026-12-21)', () => {
  it('tries again a connection that did not open, then returns it', async () => {
    const { pool, calls, client } = scriptedPool([didNotOpen(), 'ok']);

    await expect(pool.connect()).resolves.toBe(client);
    expect(calls()).toBe(2);
  });

  it('gives up after the last attempt with the timeout error', async () => {
    const { pool, calls } = scriptedPool([didNotOpen()]);

    await expect(pool.connect()).rejects.toThrow('Connection terminated due to connection timeout');
    expect(calls()).toBe(TEST_CONNECTION_ATTEMPTS);
  });

  it.each([
    'timeout exceeded when trying to connect',
    'password authentication failed for user "app_api"',
  ])('never retries another error (%s): it fails at once', async (message) => {
    const { pool, calls } = scriptedPool([new Error(message), 'ok']);

    await expect(pool.connect()).rejects.toThrow(message);
    expect(calls()).toBe(1);
  });

  it('serves the callback form that pool.query uses', async () => {
    const { pool, client } = scriptedPool([didNotOpen(), 'ok']);

    const received = await new Promise<pg.PoolClient | undefined>((resolve, reject) => {
      pool.connect((error, connected, done) => {
        if (error) {
          reject(error);
          return;
        }
        done();
        resolve(connected);
      });
    });

    expect(received).toBe(client);
    expect(client.release).toHaveBeenCalledOnce();
  });
});
