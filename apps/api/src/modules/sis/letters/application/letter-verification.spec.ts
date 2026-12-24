import { HttpException } from '@nestjs/common';
import type { CounterStore } from '../../../../platform/index.js';
import { LetterVerificationLimiter } from './letter-verification.js';

// The flood limits of the public letter check (Milestone 1 task 58;
// CMS-AWARD-03 "rate limits", "refuses floods").

async function statusOf(call: Promise<unknown>): Promise<number | 'ok'> {
  try {
    await call;
    return 'ok';
  } catch (error) {
    if (error instanceof HttpException) return error.getStatus();
    throw error;
  }
}

function memoryCounters(): CounterStore {
  const counts = new Map<string, number>();
  return {
    increment: (key) => {
      const count = (counts.get(key) ?? 0) + 1;
      counts.set(key, count);
      return Promise.resolve({ count });
    },
  } as CounterStore;
}

describe('public letter check limits (M1-58, CMS-AWARD-03)', () => {
  const now = () => new Date('2099-01-01T00:00:30Z');
  const work = () => Promise.resolve('done');

  it('refuses checks above the shared per-minute limit with 429', async () => {
    const limiter = new LetterVerificationLimiter({
      counters: memoryCounters(),
      perMinute: 3,
      now,
    });
    for (let index = 0; index < 3; index += 1) expect(await statusOf(limiter.run(work))).toBe('ok');
    expect(await statusOf(limiter.run(work))).toBe(429);
  });

  it('keeps refusing floods in one process when the shared counter is down', async () => {
    const broken = { increment: () => Promise.reject(new Error('down')) } as CounterStore;
    const limiter = new LetterVerificationLimiter({ counters: broken, perProcessMinute: 2, now });
    expect(await statusOf(limiter.run(work))).toBe('ok');
    expect(await statusOf(limiter.run(work))).toBe('ok');
    expect(await statusOf(limiter.run(work))).toBe(429);
  });

  it('caps the checks running at once', async () => {
    const limiter = new LetterVerificationLimiter({ maxInFlight: 1, now });
    let release: () => void = () => undefined;
    const slow = limiter.run(() => new Promise<void>((resolve) => (release = resolve)));
    expect(await statusOf(limiter.run(work))).toBe(503);
    release();
    await slow;
    expect(await statusOf(limiter.run(work))).toBe('ok');
  });
});
