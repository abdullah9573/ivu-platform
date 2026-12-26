import type { Tenant, TenantPage } from '@ivu/contracts';
import { describe, expect, it, vi } from 'vitest';
import { loadTerritoryTree, MAX_NODES, MAX_REQUESTS, nodeOf } from './territory-tree';

const tenant = (id: string, type: Tenant['type'], parentId: string | null): Tenant => ({
  id,
  type,
  name: `Example ${id}`,
  legalName: null,
  countryCode: type === 'hq' ? null : 'XA',
  timezone: 'UTC',
  status: 'active',
  parentId,
  createdAt: '2026-01-05T09:00:00.000Z',
});

describe('territory tree (FMS-01)', () => {
  it('reads the tree level by level, every page of each level', async () => {
    const hq = tenant('hq', 'hq', null);
    const read = vi.fn(async (parentId: string, cursor?: string): Promise<TenantPage> => {
      if (parentId === 'hq')
        return cursor
          ? { items: [tenant('f2', 'franchise', 'hq')], nextCursor: null }
          : { items: [tenant('f1', 'franchise', 'hq')], nextCursor: 'next' };
      if (parentId === 'f1') return { items: [tenant('c1', 'centre', 'f1')], nextCursor: null };
      return { items: [], nextCursor: null };
    });
    const { tree, truncated } = await loadTerritoryTree(read, hq);
    expect(truncated).toBe(false);
    expect(tree[0]?.kind).toBe('Headquarters');
    expect(tree[0]?.children?.map((n) => n.name)).toEqual(['Example f1', 'Example f2']);
    expect(tree[0]?.children?.[0]?.children?.[0]).toEqual({
      id: 'c1',
      type: 'centre',
      name: 'Example c1',
      kind: 'Centre · XA',
      status: 'Active',
    });
  });

  it(`stops at ${MAX_NODES} tenants and says so`, async () => {
    const read = vi.fn(async (parentId: string): Promise<TenantPage> => ({
      items: Array.from({ length: 100 }, (_, i) => tenant(`${parentId}-${i}`, 'centre', parentId)),
      nextCursor: 'more',
    }));
    const { truncated } = await loadTerritoryTree(read, tenant('hq', 'hq', null));
    expect(truncated).toBe(true);
    expect(read.mock.calls.length).toBeLessThanOrEqual(6);
  });

  it('never asks a centre for children', async () => {
    const read = vi.fn(async (parentId: string): Promise<TenantPage> =>
      parentId === 'hq'
        ? { items: [tenant('c1', 'centre', 'hq')], nextCursor: null }
        : { items: [], nextCursor: null },
    );
    await loadTerritoryTree(read, tenant('hq', 'hq', null));
    expect(read.mock.calls.map(([id]) => id)).toEqual(['hq']);
  });

  it.each([
    ['an empty page with a cursor', () => ({ items: [], nextCursor: 'again' })],
    ['a repeating cursor', () => ({ items: [tenant('x', 'region', 'hq')], nextCursor: 'same' })],
  ])('stops on %s and says so', async (_name, page) => {
    const read = vi.fn(async (_p: string, cursor?: string) =>
      cursor === undefined ? { items: [], nextCursor: 'same' } : (page() as TenantPage),
    );
    const { truncated } = await loadTerritoryTree(read, tenant('hq', 'hq', null));
    expect(truncated).toBe(true);
    expect(read.mock.calls.length).toBeLessThanOrEqual(MAX_REQUESTS);
  });

  it(`sends at most ${MAX_REQUESTS} reads, then says the tree is cut short`, async () => {
    const read = vi.fn(async (parentId: string): Promise<TenantPage> =>
      parentId === 'hq'
        ? {
            items: Array.from({ length: 100 }, (_, i) => tenant(`r${i}`, 'region', 'hq')),
            nextCursor: null,
          }
        : { items: [], nextCursor: null },
    );
    const { truncated } = await loadTerritoryTree(read, tenant('hq', 'hq', null));
    expect(read).toHaveBeenCalledTimes(MAX_REQUESTS);
    expect(truncated).toBe(true);
  });

  it('names the status in words, never the raw code', () => {
    expect(nodeOf({ ...tenant('f', 'franchise', 'hq'), status: 'approved' }).status).toBe(
      'Approved, not live',
    );
  });
});
