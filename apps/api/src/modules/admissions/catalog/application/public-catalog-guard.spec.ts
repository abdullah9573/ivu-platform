import { ServiceUnavailableException } from '@nestjs/common';
import { PublicCatalogGuard } from './public-catalog-guard.js';

// The cost wall of the anonymous catalog (Milestone 1 task 22 review; until
// the edge rate limit of task 12 exists).

describe('public catalog guard (task 22)', () => {
  it('answers 503 when too many public requests are being computed', async () => {
    const guard = new PublicCatalogGuard({ cacheMs: 0, maxInFlight: 1 });
    let release: () => void = () => undefined;
    const first = guard.run(
      () =>
        new Promise<string>((resolve) => {
          release = () => resolve('first');
        }),
    );
    await expect(guard.run(() => Promise.resolve('second'))).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
    release();
    await expect(first).resolves.toBe('first');
    await expect(guard.run(() => Promise.resolve('third'))).resolves.toBe('third');
  });

  it('reuses a view only within the cache time', () => {
    const guard = new PublicCatalogGuard({ cacheMs: 60_000, maxInFlight: 1 });
    const at = new Date('2027-01-01T00:00:00Z');
    guard.keep('entry', at, undefined);
    const hit = guard.cached('entry', new Date('2027-01-01T00:00:59Z'));
    expect(hit).toBeDefined();
    expect(hit?.built).toBeUndefined();
    expect(guard.cached('entry', new Date('2027-01-01T00:01:00Z'))).toBeUndefined();
    const none = new PublicCatalogGuard({ cacheMs: 0, maxInFlight: 1 });
    none.keep('entry', at, undefined);
    expect(none.cached('entry', at)).toBeUndefined();
  });

  it('rebuilds the filters answer once for parallel callers and serves it within the cache time (task 22b)', async () => {
    const guard = new PublicCatalogGuard({ cacheMs: 60_000, maxInFlight: 1 });
    let clock = new Date('2027-01-01T00:00:00Z').getTime();
    const now = () => new Date(clock);
    let rebuilds = 0;
    let finish: (value: { countries: string[]; subjects: [] }) => void = () => undefined;
    const rebuild = () => {
      rebuilds += 1;
      return new Promise<{ countries: string[]; subjects: [] }>((resolve) => {
        finish = resolve;
      });
    };
    // Eight parallel callers share one rebuild and take one guard slot.
    const callers = Array.from({ length: 8 }, () => guard.filtersAnswer(now, rebuild));
    expect(rebuilds).toBe(1);
    clock += 90_000; // a slow rebuild: the cache time starts when it ends
    finish({ countries: ['XA'], subjects: [] });
    for (const answer of await Promise.all(callers)) expect(answer.countries).toEqual(['XA']);
    clock += 59_000;
    await expect(guard.filtersAnswer(now, rebuild)).resolves.toEqual({
      countries: ['XA'],
      subjects: [],
    });
    expect(rebuilds).toBe(1);
    // Stale: the old answer is served at once while one new rebuild runs.
    clock += 2_000;
    const stale = await guard.filtersAnswer(now, rebuild);
    await guard.filtersAnswer(now, rebuild);
    expect(stale.countries).toEqual(['XA']);
    expect(rebuilds).toBe(2);
    finish({ countries: ['XB'], subjects: [] });
    await new Promise((resolve) => setTimeout(resolve, 0));
    await expect(guard.filtersAnswer(now, rebuild)).resolves.toMatchObject({ countries: ['XB'] });
  });

  it('never keeps the filters answer without a cache time', async () => {
    const guard = new PublicCatalogGuard({ cacheMs: 0, maxInFlight: 1 });
    let rebuilds = 0;
    const rebuild = () => {
      rebuilds += 1;
      return Promise.resolve({ countries: [], subjects: [] });
    };
    await guard.filtersAnswer(() => new Date(), rebuild);
    await guard.filtersAnswer(() => new Date(), rebuild);
    expect(rebuilds).toBe(2);
  });

  describe('a failed filters refresh (task 22b, security review)', () => {
    const answer = (code: string) => ({ countries: [code], subjects: [] });
    let clock: number;
    const now = () => new Date(clock);
    const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);

    beforeEach(() => {
      clock = new Date('2027-01-01T00:00:00Z').getTime();
      unhandled.length = 0;
      process.on('unhandledRejection', onUnhandled);
    });
    afterEach(() => {
      process.off('unhandledRejection', onUnhandled);
    });

    async function staleGuard(): Promise<PublicCatalogGuard> {
      const guard = new PublicCatalogGuard({ cacheMs: 60_000, maxInFlight: 1 });
      await guard.filtersAnswer(now, () => Promise.resolve(answer('XA')));
      clock += 61_000;
      return guard;
    }

    it('serves the stale answer after a database error, backs off, then refreshes', async () => {
      const guard = await staleGuard();
      let rebuilds = 0;
      const failing = () => {
        rebuilds += 1;
        return Promise.reject(new Error('database down'));
      };
      await expect(guard.filtersAnswer(now, failing)).resolves.toEqual(answer('XA'));
      await settle();
      // Within the back-off no rebuild starts; the stale answer is served.
      clock += 5_000;
      await expect(guard.filtersAnswer(now, failing)).resolves.toEqual(answer('XA'));
      expect(rebuilds).toBe(1);
      clock += 6_000;
      await expect(guard.filtersAnswer(now, () => Promise.resolve(answer('XB')))).resolves.toEqual(
        answer('XA'),
      );
      await settle();
      await expect(guard.filtersAnswer(now, failing)).resolves.toEqual(answer('XB'));
      expect(unhandled).toEqual([]);
    });

    it('serves the stale answer when the guard is busy, without an unhandled rejection', async () => {
      const guard = await staleGuard();
      let release: () => void = () => undefined;
      const busy = guard.run(
        () =>
          new Promise<void>((resolve) => {
            release = resolve;
          }),
      );
      await expect(guard.filtersAnswer(now, () => Promise.resolve(answer('XB')))).resolves.toEqual(
        answer('XA'),
      );
      await settle();
      release();
      await busy;
      expect(unhandled).toEqual([]);
    });

    it('never serves an answer older than the maximum stale age, and errors reach the caller', async () => {
      const guard = await staleGuard();
      clock += 10 * 60_000;
      await expect(
        guard.filtersAnswer(now, () => Promise.reject(new Error('database down'))),
      ).rejects.toThrow('database down');
      // In the back-off with nothing to serve: 503, no new rebuild.
      await expect(
        guard.filtersAnswer(now, () => Promise.resolve(answer('XB'))),
      ).rejects.toBeInstanceOf(ServiceUnavailableException);
      await settle();
      expect(unhandled).toEqual([]);
    });
  });
});
