'use client';

import { Button } from '@/design-system';
import { PageHead } from '@/layouts/Screen';
import { useParams } from '@/lib/router';
import { FranchiseApplicationPanel } from './FranchiseApplicationPanel';

/**
 * One franchise application on its own page (`/hq/applications/[id]`, screen plan HQ-03), from the
 * real review route (FMS-05). It is the same panel as the list's, so an approved application opens
 * its franchise's agreement from here.
 */
export function FranchiseApplicationDetailPage() {
  const { id = '' } = useParams();
  return (
    <>
      <PageHead title="Franchise application" />
      <FranchiseApplicationPanel key={id} row={{ id }} />
      <div>
        <Button href="/hq/applications">Go back to all applications</Button>
      </div>
    </>
  );
}
