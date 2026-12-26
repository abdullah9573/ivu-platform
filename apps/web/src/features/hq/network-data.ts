import type { FranchiseApplicationPage, FranchiseApplicationStatus } from '@ivu/contracts';
import { api } from '@/lib/api';
import { useHqQuery } from './shared';

/** How many franchise applications wait for an HQ step, and whether there are more than read. */
export interface WaitingCount {
  count: number;
  /** True when either status has more than one page (100); the view shows "100+". */
  more: boolean;
}

/** The statuses that wait for an HQ step: submitted, and in due diligence (FMS-05). */
export const WAITING: readonly FranchiseApplicationStatus[] = ['submitted', 'due_diligence'];

/**
 * Counts the waiting applications with the list's own status filter
 * (`GET /v1/franchise-applications?status=`), one page of 100 per status, so the count never
 * depends on which end of a long history is read.
 */
export async function waitingApplications(
  read: (status: FranchiseApplicationStatus) => Promise<FranchiseApplicationPage>,
): Promise<WaitingCount> {
  const pages = await Promise.all(WAITING.map((s) => read(s)));
  return {
    count: pages.reduce((n, p) => n + p.items.length, 0),
    more: pages.some((p) => p.nextCursor !== null),
  };
}

/** The waiting count shared by the HQ home and the menu. */
export const useWaitingApplications = (enabled = true) =>
  useHqQuery(
    'franchise-applications-waiting',
    (viewer) => waitingApplications((s) => api.hqFranchiseApplications(viewer, undefined, s)),
    enabled,
  );

/** A waiting count in words: "100+" when more exist than were read. */
export const waitingLabel = ({ count, more }: WaitingCount) => `${count}${more ? '+' : ''}`;
