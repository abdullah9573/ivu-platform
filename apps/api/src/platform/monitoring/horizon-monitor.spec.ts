import type { OperationalAlert } from '../alerts/alerts.js';
import { HorizonMonitor } from './horizon-monitor.js';

// The long-transaction rule with a scripted database (threat model PG-11).
// The integration test (worker-runtime.int.spec.ts) proves it on PostgreSQL.

function scripted(states: { xmin: string; running: boolean }[]) {
  let index = 0;
  let current = states[0]!;
  return {
    query: async (text: string) => {
      if (text.includes('pg_current_snapshot')) {
        current = states[Math.min(index, states.length - 1)]!;
        index += 1;
        return { rows: [{ xmin: current.xmin }] };
      }
      if (!current.running) throw Object.assign(new Error('in the future'), { code: '22023' });
      return { rows: [{ status: 'in progress' }] };
    },
  } as never;
}

describe('HorizonMonitor (PG-11)', () => {
  it('alerts once the same running transaction has held the horizon for 5 minutes, then every 15 minutes', async () => {
    const alerts: OperationalAlert[] = [];
    let now = 0;
    const monitor = new HorizonMonitor(scripted([{ xmin: '100', running: true }]), {
      alert: (alert) => alerts.push(alert),
      now: () => new Date(now),
    });

    await monitor.check();
    now = 299_999;
    expect((await monitor.check()).alerted).toBe(false);
    now = 300_000;
    expect((await monitor.check()).alerted).toBe(true);
    now = 300_000 + 899_999;
    expect((await monitor.check()).alerted).toBe(false);
    now = 300_000 + 900_000;
    expect((await monitor.check()).alerted).toBe(true);
    expect(alerts.map((alert) => [alert.code, alert.subject])).toEqual([
      ['long-transaction', 'xid 100'],
      ['long-transaction', 'xid 100'],
    ]);
  });

  it('starts counting again when the oldest transaction changes, and never alerts when none runs', async () => {
    const alerts: OperationalAlert[] = [];
    let now = 0;
    const monitor = new HorizonMonitor(
      scripted([
        { xmin: '100', running: true },
        { xmin: '101', running: true },
        { xmin: '102', running: false },
        { xmin: '102', running: false },
      ]),
      { alert: (alert) => alerts.push(alert), now: () => new Date(now) },
    );

    await monitor.check();
    now = 400_000;
    expect(await monitor.check()).toEqual({ oldestXid: '101', heldMs: 0, alerted: false });
    now = 800_000;
    expect(await monitor.check()).toEqual({ oldestXid: null, heldMs: 0, alerted: false });
    now = 2_000_000;
    await monitor.check();
    expect(alerts).toEqual([]);
  });
});
