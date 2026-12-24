import type pg from 'pg';
import type { OperationalAlert } from '../alerts/alerts.js';
import { runRowKeySweep, type RowKeySweep } from './row-key-sweep.js';

// The retention key sweep (Milestone 1 task 67c, D14): keyset pages, one
// transaction per row, the key destroyed before the commit, a failure
// rolled back and alerted without stopping the others.

const SWEEP: RowKeySweep = {
  source: 'test',
  failureCode: 'key-destruction-failed',
  list: 'LIST',
  destroy: 'DESTROY',
  keyWidth: 1,
};

function fakePool(keys: string[], deks: Record<string, string | null>, failOn?: string) {
  const log: string[] = [];
  const client = {
    query: (text: string, values?: unknown[]) => {
      log.push(text === 'DESTROY' ? `DESTROY ${String(values?.[0])}` : text);
      if (text === 'DESTROY') {
        const key = String(values?.[0]);
        if (key === failOn) return Promise.reject(new Error('refused'));
        return Promise.resolve({ rows: [{ dek_id: deks[key] ?? null }] });
      }
      return Promise.resolve({ rows: [] });
    },
    release: () => undefined,
  };
  const pool = {
    connect: () => Promise.resolve(client),
    query: (config: { values: unknown[] }) => {
      const [after, limit] = config.values as [string | null, number];
      const rows = keys.filter((key) => after === null || key > after).slice(0, limit);
      return Promise.resolve({ rows: rows.map((key) => [key]) });
    },
  };
  return { pool: pool as unknown as pg.Pool, log };
}

describe('runRowKeySweep (M1-67c, D14)', () => {
  it('pages through every due row and destroys each key before the commit', async () => {
    const { pool, log } = fakePool(['a', 'b', 'c'], { a: 'dek-a', b: null, c: 'dek-c' });
    const destroyed: string[] = [];
    const result = await runRowKeySweep(
      pool,
      { destroyDataKey: (id) => Promise.resolve(void destroyed.push(id)) },
      SWEEP,
      undefined,
      2,
    );
    expect(result).toEqual({ destroyed: 2, skipped: 1, failed: 0 });
    expect(destroyed).toEqual(['dek-a', 'dek-c']);
    expect(log.filter((line) => line === 'COMMIT')).toHaveLength(3);
  });

  it('rolls a failed row back, goes on with the others and raises one alert', async () => {
    const { pool, log } = fakePool(['a', 'b'], { a: 'dek-a', b: 'dek-b' }, 'a');
    const alerts: OperationalAlert[] = [];
    const result = await runRowKeySweep(
      pool,
      { destroyDataKey: () => Promise.resolve() },
      SWEEP,
      (alert) => alerts.push(alert),
    );
    expect(result).toEqual({ destroyed: 1, skipped: 0, failed: 1 });
    expect(log).toContain('ROLLBACK');
    expect(alerts).toEqual([
      expect.objectContaining({ code: 'key-destruction-failed', subject: '1' }),
    ]);
  });

  it('rolls back when the key store fails, so the row stays due', async () => {
    const { pool, log } = fakePool(['a'], { a: 'dek-a' });
    const result = await runRowKeySweep(
      pool,
      { destroyDataKey: () => Promise.reject(new Error('unavailable')) },
      SWEEP,
    );
    expect(result.failed).toBe(1);
    expect(log).not.toContain('COMMIT');
  });
});
