import { admissionsJobSet, reconcileCatalogListings } from './admissions-jobs.js';

// The catalog read-model repair loop (Milestone 1 task 22c): it repeats the
// database repair while a call changes a full batch, and stops at the first
// short call or after its batch cap.

function fakePool(answers: readonly number[]) {
  const calls: unknown[][] = [];
  return {
    calls,
    query: (text: string, values: unknown[]) => {
      calls.push([text, ...values]);
      return Promise.resolve({ rows: [{ changed: answers[calls.length - 1] ?? 0 }] });
    },
  };
}

describe('reconcileCatalogListings (task 22c)', () => {
  it('repeats while a call changes a full batch and stops at the first short call', async () => {
    const pool = fakePool([3, 3, 1, 3]);
    await expect(reconcileCatalogListings(pool as never, 3)).resolves.toBe(7);
    expect(pool.calls).toHaveLength(3);
    expect(pool.calls[0]).toEqual([
      'SELECT admissions.reconcile_public_catalog_listings($1::int) AS changed',
      3,
    ]);
  });

  it('stops after 100 calls however much is left', async () => {
    const pool = fakePool(Array.from({ length: 150 }, () => 2));
    await expect(reconcileCatalogListings(pool as never, 2)).resolves.toBe(200);
    expect(pool.calls).toHaveLength(100);
  });

  it('is a scheduled task of the admissions job set', () => {
    const jobs = admissionsJobSet().build({
      pool: fakePool([0]),
      alert: () => undefined,
    } as never);
    expect(jobs.scheduledTasks?.map((task) => task.name)).toContain('admissions-catalog-listings');
  });
});
