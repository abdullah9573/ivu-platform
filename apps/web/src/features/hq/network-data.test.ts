import type { FranchiseApplicationStatus } from '@ivu/contracts';
import { describe, expect, it, vi } from 'vitest';
import { WAITING, waitingApplications, waitingLabel } from './network-data';

const page = (n: number, more = false) => ({
  items: Array.from({ length: n }, (_, i) => ({
    id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
    status: 'submitted' as const,
    legalEntityName: 'Example Applicant',
    countryCode: 'XA',
    franchiseModel: 'online' as const,
    submittedAt: null,
    createdAt: '2026-01-05T09:00:00.000Z',
  })),
  nextCursor: more ? 'next' : null,
});

describe('waiting franchise applications (FMS-05)', () => {
  it('counts submitted and due-diligence applications with the status filter', async () => {
    const read = vi.fn(async (s: FranchiseApplicationStatus) => page(s === 'submitted' ? 2 : 1));
    const waiting = await waitingApplications(read);
    expect(read.mock.calls.map(([s]) => s)).toEqual([...WAITING]);
    expect(waiting).toEqual({ count: 3, more: false });
    expect(waitingLabel(waiting)).toBe('3');
  });

  it('says "100+" when a status has more than one page', async () => {
    const waiting = await waitingApplications(async (s) =>
      page(s === 'submitted' ? 100 : 0, s === 'submitted'),
    );
    expect(waitingLabel(waiting)).toBe('100+');
  });
});
