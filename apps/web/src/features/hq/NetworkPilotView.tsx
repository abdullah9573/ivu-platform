'use client';

import { Banner, StatTile } from '@/design-system';
import { PageHead, StatRow } from '@/layouts/Screen';
import { useWaitingApplications, waitingLabel } from './network-data';
import { HqQueryState, useMayOpen } from './shared';

/**
 * The HQ home outside mock mode (07-franchise-and-hq page 02). The network summary (centres,
 * learners, royalties; screen plan HQ-01, M2-57) has no route yet, so the home shows only what the
 * pilot's real routes answer, the franchise applications waiting (FMS-05), and says plainly that the
 * network figures come later. Each figure and link shows only to a person who may open its page.
 */
export function NetworkPilotView() {
  const mayOpen = useMayOpen();
  const canReadApplications = mayOpen('/hq/applications');
  const q = useWaitingApplications(canReadApplications);
  const links = [
    { href: '/hq/applications', label: 'Franchise applications' },
    { href: '/hq/contracts', label: 'Contracts' },
    { href: '/hq/contracts/renewals', label: 'Renewals and exits' },
    { href: '/hq/territories', label: 'Territories' },
  ].filter((l) => mayOpen(l.href));
  return (
    <>
      <PageHead title="Network overview" meta="All regions" />
      <Banner tone="info" title="Network figures are coming.">
        Centres, learners and royalties across the network appear here once the network summary is
        built.
      </Banner>
      {canReadApplications ? (
        <HqQueryState q={q}>
          {(waiting) => (
            <StatRow label="Network figures">
              <StatTile
                label="Applications waiting"
                value={waitingLabel(waiting)}
                note="Submitted or in due diligence"
              />
            </StatRow>
          )}
        </HqQueryState>
      ) : null}
      {links.length ? (
        <nav aria-label="Related pages" className="row related-links">
          {links.map((l) => (
            <a key={l.href} href={l.href}>
              {l.label}
            </a>
          ))}
        </nav>
      ) : null}
    </>
  );
}
