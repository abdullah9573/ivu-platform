'use client';

import type { MenuCount, NavEntry } from '@/features/auth/portals';
import { useWaitingApplications } from '@/features/hq/network-data';
import { showLaterPhaseData } from '@/features/later-phase/laterPhase';
import {
  useEvents,
  useFranchiseLaterPhase,
  useLeads,
  useModerationQueue,
  useRows,
} from '@/lib/useApi';

/** The counts of the side menu, by key; a key with no answer is left out. */
export type MenuCounts = Partial<Record<MenuCount, number>>;

/**
 * The small counts next to menu items (07-franchise-and-hq pages 01 and 02, 04-teacher-portal
 * page 01). Each count reads the same list as the page the item opens (leads, applications, the
 * moderation queue, appeals, tickets, due items), and only when that item is in the person's
 * menu, so no count is fetched for a page the person cannot open. A
 * later-phase feature's count reads its data in mock mode only, as its page does (Decisions 23);
 * outside mock mode, and while a source has no answer, the item shows no number. A count is never
 * invented: an item with no data source has no `count` key.
 */
export function useMenuCounts(menu: readonly NavEntry[]): MenuCounts {
  const has = (key: MenuCount) => menu.some((n) => n.count === key);
  const sample = showLaterPhaseData();
  const events = useEvents(sample && has('student.assignments'));
  const moderation = useModerationQueue(sample && has('staff.reviews'));
  const appeals = useRows('appeals', sample && has('staff.appeals'));
  const tickets = useRows('support/tickets', sample && has('staff.tickets'));
  const leads = useLeads(has('franchise.leads'));
  const centre = useFranchiseLaterPhase(
    sample && (has('franchise.support') || has('franchise.compliance')),
  );
  // Pilot data, read only by a person whose menu holds Franchises, from the real applications
  // list filtered by status (`GET /v1/franchise-applications?status=`), shared with the HQ home.
  const applications = useWaitingApplications(has('hq.applications'));

  const counts: MenuCounts = {};
  const set = (key: MenuCount, value: number | undefined) => {
    if (has(key) && value !== undefined && value > 0) counts[key] = value;
  };
  set('student.assignments', events.data?.filter((e) => e.kind === 'Due').length);
  set('staff.reviews', moderation.data?.length);
  set('staff.appeals', appeals.data?.filter((r) => r.status !== 'Decided').length);
  set('staff.tickets', tickets.data?.filter((r) => r.status === 'Open').length);
  set('franchise.leads', leads.data?.items.filter((l) => l.status === 'new').length);
  set('franchise.support', centre.data?.dashboard.openTickets);
  const audit = centre.data?.compliance.audit;
  set('franchise.compliance', audit ? audit.total - audit.done : undefined);
  set('hq.applications', applications.data?.count);
  return counts;
}

/** What a count means, read after the item's name by screen readers ("Appeals, 2 waiting"). */
export const COUNT_WORDS: Record<MenuCount, string> = {
  'student.assignments': 'due',
  'staff.reviews': 'waiting',
  'staff.appeals': 'open',
  'staff.tickets': 'open',
  'franchise.leads': 'new',
  'franchise.support': 'open',
  'franchise.compliance': 'to do',
  'hq.applications': 'waiting for review',
};
