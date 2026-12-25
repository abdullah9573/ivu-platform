import { MemoryQuotaCounter } from '../../testing/memory-quota-counter.js';
import type { ModelCallError } from './model-call-error.js';
import { quotaKeys, TenantQuota } from './tenant-quota.js';

// Per-tenant quotas (Milestone 2 task 17 "a tenant over its quota gets the
// refusal code"): calls per minute, and day tokens reserved before the call
// and settled after it, so a burst cannot overrun the day's limit.

const A = '019b2a00-0000-7000-8000-00000000000a';
const B = '019b2a00-0000-7000-8000-00000000000b';
const NOW = new Date('2027-01-10T10:00:30.000Z');

async function code(promise: Promise<unknown>): Promise<string | undefined> {
  return promise.then(
    () => undefined,
    (error: unknown) => (error as ModelCallError).code,
  );
}

function quota(limits: { callsPerMinute?: number; tokensPerDay?: number } = {}, now = () => NOW) {
  const counter = new MemoryQuotaCounter();
  const subject = new TenantQuota(
    counter,
    { callsPerMinute: limits.callsPerMinute ?? 100, tokensPerDay: limits.tokensPerDay ?? 1000 },
    now,
  );
  return { counter, quota: subject };
}

describe('tenant quota (SRS §18, TEN-08)', () => {
  it('refuses the call over the per-minute limit, for that tenant only', async () => {
    const { quota: subject } = quota({ callsPerMinute: 2 });
    expect(await code(subject.admitCall(A))).toBeUndefined();
    expect(await code(subject.admitCall(A))).toBeUndefined();
    expect(await code(subject.admitCall(A))).toBe('quota_exceeded');
    expect(await code(subject.admitCall(B))).toBeUndefined();
  });

  it('starts a new window the next minute', async () => {
    let now = NOW;
    const { quota: subject } = quota({ callsPerMinute: 1 }, () => now);
    await subject.admitCall(A);
    expect(await code(subject.admitCall(A))).toBe('quota_exceeded');
    now = new Date(NOW.getTime() + 60_000);
    expect(await code(subject.admitCall(A))).toBeUndefined();
  });

  it('reserves tokens, so a burst cannot pass the day limit', async () => {
    const { quota: subject } = quota({ tokensPerDay: 1000 });
    const admitted = await Promise.all(
      [1, 2, 3].map(() =>
        subject.reserve(A, 400).then(
          () => 'ok',
          () => 'refused',
        ),
      ),
    );
    expect(admitted.sort()).toEqual(['ok', 'ok', 'refused']);
    expect(await code(subject.reserve(B, 400))).toBeUndefined();
  });

  it('gives a refused reservation back', async () => {
    const { quota: subject, counter } = quota({ tokensPerDay: 1000 });
    await subject.reserve(A, 900);
    expect(await code(subject.reserve(A, 200))).toBe('quota_exceeded');
    expect(counter.values.get(quotaKeys(A, NOW).tokens)).toBe(900);
  });

  it('settles a reservation to the real count, or to nothing', async () => {
    const { quota: subject, counter } = quota({ tokensPerDay: 1000 });
    const first = await subject.reserve(A, 500);
    await subject.settle(first, 120);
    expect(counter.values.get(first.key)).toBe(120);
    const second = await subject.reserve(A, 500);
    await subject.settle(second, 0);
    expect(counter.values.get(first.key)).toBe(120);
  });

  it('fails closed when the counter is down', async () => {
    const { quota: subject, counter } = quota();
    counter.failing = true;
    expect(await code(subject.admitCall(A))).toBe('quota_unavailable');
  });
});
