import { ServiceUnavailableException } from '@nestjs/common';
import { PublicCatalogGuard } from './public-catalog.js';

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

  it('reuses the filters answer only within the cache time (task 22b)', () => {
    const guard = new PublicCatalogGuard({ cacheMs: 60_000, maxInFlight: 1 });
    const at = new Date('2027-01-01T00:00:00Z');
    const filters = { countries: ['XA'], subjects: [] };
    guard.keepFilters(at, filters);
    expect(guard.cachedFilters(new Date('2027-01-01T00:00:59Z'))).toBe(filters);
    expect(guard.cachedFilters(new Date('2027-01-01T00:01:00Z'))).toBeUndefined();
    const none = new PublicCatalogGuard({ cacheMs: 0, maxInFlight: 1 });
    none.keepFilters(at, filters);
    expect(none.cachedFilters(at)).toBeUndefined();
  });
});
