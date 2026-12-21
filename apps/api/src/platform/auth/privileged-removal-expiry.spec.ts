import type { OperationalAlert } from '../alerts/alerts.js';
import { expirePrivilegedRemovals } from './privileged-removal-expiry.js';

// The worker's expiry sweep of removal requests (Milestone 1 task 4, PR #41
// review round 2): it alerts once per unanswered suspected takeover and
// repeats until a batch comes back short. The database function itself is
// covered by privileged-removal.int.spec.ts.

const TAKEOVER = '019b2a00-0000-7000-8000-0000000000a1';
const LEAVER = '019b2a00-0000-7000-8000-0000000000a2';

describe('privileged removal expiry sweep (Milestone 1 task 4)', () => {
  it('alerts for an unanswered suspected takeover only, with its id', async () => {
    const alerts: OperationalAlert[] = [];
    const pool = {
      query: () =>
        Promise.resolve({
          rows: [
            { request_id_out: TAKEOVER, reason_code_out: 'suspected_takeover' },
            { request_id_out: LEAVER, reason_code_out: 'left_hq' },
          ],
        }),
    };

    const expired = await expirePrivilegedRemovals(pool as never, (alert) => alerts.push(alert));

    expect(expired).toBe(2);
    expect(alerts).toEqual([
      expect.objectContaining({
        source: 'identity',
        code: 'identity-privileged-removal-unanswered',
        subject: TAKEOVER,
      }),
    ]);
  });

  it('runs batches until one comes back short', async () => {
    const sizes = [2, 2, 1];
    const pool = {
      query: () =>
        Promise.resolve({
          rows: Array.from({ length: sizes.shift() ?? 0 }, () => ({
            request_id_out: LEAVER,
            reason_code_out: 'left_hq',
          })),
        }),
    };

    expect(await expirePrivilegedRemovals(pool as never, () => undefined, 2)).toBe(5);
  });
});
